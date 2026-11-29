#!/usr/bin/env python3
"""One systemd timer tick for a single-account local NapCat Shell deployment."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.request
import uuid
from contextlib import contextmanager


LOCAL_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def post(port, path, token=None, body=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(f"http://127.0.0.1:{port}/{path}",
                                     data=json.dumps(body or {}).encode(), headers=headers)
    with LOCAL_HTTP.open(request, timeout=6) as response:
        return json.load(response)


def account_status(root, account):
    try:
        token = (root / "private/query-token").read_text().strip()
        identity = post(16199, "get_login_info", token)
        if identity["retcode"] != 0:
            return "unknown"
        if str(identity["data"]["user_id"]) != account:
            return "other-account"
        status = post(16199, "get_status", token)
        if status["retcode"] == 0:
            online = status["data"]["online"]
            if online is True:
                return "online"
            if online is False:
                return "offline"
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return "unknown"


@contextmanager
def webui(root):
    secret = json.loads((root / "config/webui.json").read_text())["token"]
    digest = hashlib.sha256((secret + ".napcat").encode()).hexdigest()
    login = post(16099, "api/auth/login", body={"hash": digest})
    token = login["data"]["Credential"]
    try:
        yield token
    finally:
        post(16099, "api/auth/logout", token)


def login_phase(token):
    status = post(16099, "api/QQLogin/CheckLoginStatus", token)
    if status.get("code") != 0:
        return "unknown"
    data = status["data"]
    if data["isLogin"] or data.get("qrLoginAccepted"):
        return "logged-in"
    return data["loginPhase"]


def service_instance(unit, account):
    fields = ("ActiveState", "InvocationID", "ExecMainStartTimestampMonotonic", "ExecStart")
    command = ["systemctl", "show", unit, "--property=" + ",".join(fields)]
    out = subprocess.check_output(command, text=True, timeout=6)
    values = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if values["ActiveState"] != "active" or not values["InvocationID"]:
        return None
    if not re.search(r"\s-q\s+" + re.escape(account) + r"(?=\s|;|$)", values["ExecStart"]):
        raise RuntimeError("Configured account does not match the service quick-login account")
    started = time.time() - time.monotonic() + int(values["ExecMainStartTimestampMonotonic"]) / 1e6
    return values["InvocationID"], started


def needs_scan(message):
    return any(reason in message for reason in (
        "身份已失效", "登录已失效", "需要扫码登录", "请扫码登录", "请使用手机QQ扫码登录",
    ))


def update_login_evidence(state, path, account, started, now):
    # QQ emits local timestamps without a year. Read only new complete lines after enrollment.
    ansi = re.compile(rb"\x1b\[[0-9;]*m")
    record = re.compile(r"^(\d\d-\d\d \d\d:\d\d:\d\d) \[(info|warn|error)\] (.*)$")
    keywords = ("快速".encode(), "二维码".encode())
    with path.open("rb") as log:
        stat = os.fstat(log.fileno())
        cursor = state.get("cursor", {})
        offset = cursor.get("offset", 0)
        if cursor.get("inode") != stat.st_ino or offset > stat.st_size:
            offset = 0
        if offset:
            log.seek(max(0, offset - 48))
            if hashlib.sha256(log.read(min(48, offset))).hexdigest() != cursor.get("tail"):
                offset = 0  # copytruncate followed by rapid regrowth
        # A rotated log within the same invocation can start halfway through login.
        log.seek(offset)
        for line in log:
            if not line.endswith(b"\n"):
                break
            offset += len(line)
            if not any(marker in line for marker in keywords):
                continue
            match = record.match(ansi.sub(b"", line).decode("utf-8", errors="replace"))
            if not match:
                continue
            stamp, level, message = match.groups()
            year = datetime.datetime.fromtimestamp(now).year
            for candidate in (year, year - 1):
                try:
                    dt = datetime.datetime.strptime(f"{candidate}-{stamp}", "%Y-%m-%d %H:%M:%S")
                except ValueError:
                    continue
                if int(started) <= dt.timestamp() <= now + 1:
                    break
            else:
                continue
            login = re.fullmatch(r"正在快速登录\s+(\d+)\s*", message)
            if login and level == "info":
                state["quickAccount"] = login[1]
            elif level == "error" and message.startswith("快速登录失败，未找到该 QQ 历史登录记录"):
                state["authRefused"] = True  # service_instance verifies -q ACCOUNT
            elif level == "error" and state.get("quickAccount") == account and message.startswith("快速登录错误："):
                state["authRefused"] = needs_scan(message)
            elif level == "warn" and message.startswith("二维码已保存到 "):
                state["qrIssued"] = dt.timestamp()
        log.seek(max(0, offset - 48))
        state["cursor"] = {"inode": stat.st_ino, "offset": offset,
                           "tail": hashlib.sha256(log.read(min(48, offset))).hexdigest()}


def fresh_qr(path, issued, started, now):
    try:
        modified = path.stat().st_mtime
        if issued < int(started) or modified < int(started) or not 0 <= now - modified < 90:
            return False
        with path.open("rb") as image:
            if abs(modified - issued) > 5 or os.fstat(image.fileno()).st_size < 67:
                return False
            if image.read(16) != b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR":
                return False
            image.seek(-12, os.SEEK_END)
            return image.read() == b"\0\0\0\0IEND\xaeB\x60\x82"
    except FileNotFoundError:
        return False


def action_for(state, identity, phase, fresh, now):
    if identity in ("online", "other-account") or phase in ("logged-in", "qrcode_scanned", "initializing"):
        return None
    if phase == "waiting_qrcode" and state.get("authRefused"):
        return "notify" if fresh and not state.get("notified") else None
    first_seen = state.setdefault("offlineSince", now)
    if now - first_seen < 45 or now < state.get("retryAfter", 0):
        return None
    if identity == "offline" and phase == "offline":
        return "restart"
    if phase == "waiting_qrcode" and state.get("quickAccount") and not state.get("authRefused"):
        return "quick-login"
    return None


def save(path, state):
    temporary = path.with_suffix(".new")
    temporary.write_text(json.dumps(state))
    temporary.replace(path)


def tick(args):
    instance = service_instance(args.unit, args.account)
    if not instance:
        return "service inactive"
    invocation, started = instance
    path = args.state_dir / "session.json"
    state = json.loads(path.read_text()) if path.exists() else {}
    if state.get("invocation") != invocation:
        # Keep the same incident across a restart so notifications and retries stay bounded.
        for key in ("cursor", "authRefused", "quickAccount", "qrIssued"):
            state.pop(key, None)
        state["invocation"] = invocation
    now = time.time()
    update_login_evidence(state, args.data_dir / "private/service.log", args.account, started, now)
    identity = account_status(args.data_dir, args.account)
    if identity == "online":
        for key in ("incident", "offlineSince", "retryAfter", "attempts", "notified",
                    "authRefused", "quickAccount", "qrIssued"):
            state.pop(key, None)
    save(path, state)
    if identity in ("online", "other-account"):
        return identity
    with webui(args.data_dir) as token:
        phase = login_phase(token)
        fresh = fresh_qr(args.data_dir / "cache/qrcode.png", state.get("qrIssued", 0), started, now)
        if state.get("quickAccount") not in (None, args.account):
            return "other login in progress"
        action = action_for(state, identity, phase, fresh, now)
        save(path, state)
        if not action:
            return f"{identity}, {phase}"
        current = service_instance(args.unit, args.account)
        if not current or current[0] != invocation:
            return "service changed"
        if account_status(args.data_dir, args.account) != identity or login_phase(token) != phase:
            return "login changed"
        if action == "notify":
            state.setdefault("incident", str(uuid.uuid4()))
            save(path, state)
            subprocess.run([args.notifier, args.account, state["incident"]], check=True, timeout=30)
            state["notified"] = True
        else:
            attempts = min(state.get("attempts", 0) + 1, 5)
            state.update(attempts=attempts, retryAfter=now + min(3600, 120 * 3 ** (attempts - 1)))
            save(path, state)
            if action == "quick-login":
                reply = post(16099, "api/QQLogin/SetQuickLogin", token, {"uin": args.account})
                if reply.get("code") != 0 and needs_scan(str(reply.get("message", ""))):
                    state["authRefused"] = True
        save(path, state)
    if action == "restart":
        subprocess.run(["systemctl", "try-restart", args.unit], check=True, timeout=45)
    return action


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--account", required=True, type=str)
    parser.add_argument("--unit", required=True)
    parser.add_argument("--notifier", required=True, type=Path)
    parser.add_argument("--data-dir", type=Path, default=Path("/var/lib/xagent-napcat"))
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/xagent-napcat-recovery"))
    options = parser.parse_args()
    if not options.account.isdecimal() or not options.notifier.is_absolute():
        parser.error("expected a numeric account and absolute notifier path")
    os.umask(0o077)
    options.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    print(tick(options))
