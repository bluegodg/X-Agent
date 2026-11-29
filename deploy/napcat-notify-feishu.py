#!/usr/bin/python3 -I
"""Send a QQ login notice to the current owner's Feishu DM."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import sys
import urllib.error
import urllib.request
import uuid


def owner_recipient(database, app_id):
    # Follow the Host's current binding, including revocation. Never target a group.
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as db:
        rows = db.execute("""
            SELECT json_extract(payload, '$.contactId') FROM comm_direct_im
            WHERE json_extract(payload, '$.kind') = 'owner-account'
              AND json_extract(payload, '$.provider') = 'feishu'
              AND json_extract(payload, '$.accountId') = ?
            LIMIT 2
        """, (app_id,)).fetchall()
    if len(rows) != 1 or not re.fullmatch(r"ou_[A-Za-z0-9_-]+", rows[0][0] or ""):
        raise ValueError("Expected one bound Feishu owner for this app")
    return rows[0][0]


def api(path, data, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request("https://open.feishu.cn/open-apis/" + path,
                                     json.dumps(data).encode(), headers=headers)
    with urllib.request.urlopen(request, timeout=10) as response:
        result = json.load(response)
    if result.get("code") != 0:
        raise ValueError("Feishu rejected request: " + str(result.get("code")))
    return result


def notify(account, incident, check_only=False):
    settings = dict(item.split("=", 1) for item in
                    shlex.split(Path(os.environ["FEISHU_ENV_FILE"]).read_text()) if "=" in item)
    app_id = settings["X_AGENT_FEISHU_APP_ID"]
    token = api("auth/v3/tenant_access_token/internal",
                {"app_id": app_id, "app_secret": settings["X_AGENT_FEISHU_APP_SECRET"]})["tenant_access_token"]
    recipient = owner_recipient(Path(os.environ["XAGENT_STATE_DB"]), app_id)
    if check_only:
        print("Verified Feishu application credentials and single owner binding; no message sent")
        return
    text = (f"助手 QQ（{account}）需要你扫码。云端已尝试使用保存的登录身份，QQ 仍要求重新登录。"
            "请在 Codex 里让我调出云端最新的登录二维码，用助手 QQ 扫码并在手机上确认。")
    receipt = api("im/v1/messages?receive_id_type=open_id",
                  {"receive_id": recipient, "msg_type": "text",
                   "content": json.dumps({"text": text}, ensure_ascii=False), "uuid": incident}, token)
    if not receipt.get("data", {}).get("message_id"):
        raise ValueError("No Feishu message receipt")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("account", type=str)
    parser.add_argument("incident", type=uuid.UUID)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]+", args.account):
        parser.error("Invalid QQ account number")
    try:
        notify(args.account, str(args.incident), args.check)
    except (RuntimeError, OSError, ValueError, KeyError, sqlite3.Error) as error:
        # Do not log reply bodies, app secrets, private identifiers or authentication tokens.
        print("Feishu notification unavailable (" + type(error).__name__ + ")", file=sys.stderr)
        sys.exit(1)
