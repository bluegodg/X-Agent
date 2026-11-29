import base64
import datetime
import importlib.util
import json
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import UUID


here = Path(__file__).resolve()
spec = importlib.util.spec_from_file_location("recovery", here.parents[2] / "deploy/napcat-session-recovery.py")
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "private").mkdir()
        (self.root / "cache").mkdir()
        self.log = self.root / "private/service.log"
        self.log.touch()
        self.state_file = self.root / "session.json"
        self.account = "00001"
        self.options = SimpleNamespace(account=self.account, unit="xagent-napcat-fixture.service",
                                       notifier="/opt/test-notifier", data_dir=self.root, state_dir=self.root)
        self.now = int(recovery.time.time())
        self.clock = self.mock(recovery.time, "time", return_value=self.now)
        self.instance = self.mock(recovery, "service_instance", return_value=("initial", self.now - 20))
        self.owner = self.mock(recovery, "account_status", return_value="unknown")
        self.mock(recovery, "webui", side_effect=lambda _: nullcontext("test"))
        self.phase = self.mock(recovery, "login_phase", return_value="waiting_qrcode")
        self.run = self.mock(recovery.subprocess, "run")

    def mock(self, target, attr, **kwargs):
        patcher = patch.object(target, attr, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def advance(self, seconds):
        self.now += seconds
        self.clock.return_value = self.now

    def emit(self, message, level="info", at=None):
        timestamp = datetime.datetime.fromtimestamp(self.now if at is None else at)
        with self.log.open("a", encoding="utf-8", newline="\n") as log:
            log.write(f"{timestamp:%m-%d %H:%M:%S} [\x1b[31m{level}\x1b[39m] {message}\n")

    def rejected(self, account=None):
        self.emit("正在快速登录  " + (account or self.account))
        self.emit("快速登录错误： 你的用户身份已失效，为保证账号安全，请你重新登录。", "error")

    def qr(self, at=None):
        stamp = self.now if at is None else at
        self.emit("二维码已保存到 /var/lib/xagent-napcat/cache/qrcode.png", "warn", stamp)
        image = self.root / "cache/qrcode.png"
        image.write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
            "/x8AAwMCAO+/aXkAAAAASUVORK5CYII="))
        recovery.os.utime(image, (stamp, stamp))

    def tick(self):
        return recovery.tick(self.options)

    def test_historical_kick_does_not_disrupt_online_session_or_brief_disconnect(self):
        self.rejected()
        self.qr()
        self.owner.return_value = "online"
        self.assertEqual(self.tick(), "online")
        self.owner.return_value = "offline"
        self.phase.return_value = "offline"
        self.tick()
        self.advance(30)
        self.owner.return_value = "online"
        self.tick()
        self.run.assert_not_called()

    def test_restarts_persistently_offline_once_then_recovers_silently(self):
        self.owner.return_value = "offline"
        self.phase.return_value = "offline"
        self.tick()
        self.advance(60)
        self.assertEqual(self.tick(), "restart")
        self.run.assert_called_once_with(["systemctl", "try-restart", self.options.unit],
                                         check=True, timeout=45)
        self.tick()
        self.instance.return_value = ("new", self.now)
        self.owner.return_value = "online"
        self.assertEqual(self.tick(), "online")
        self.assertEqual(self.run.call_count, 1)

    def test_cold_start_rejected_quick_login_notifies_once_while_onebot_unavailable(self):
        self.rejected()
        self.qr()
        self.assertEqual(self.tick(), "notify")
        self.advance(5)
        self.qr()
        self.tick()
        self.run.assert_called_once()
        executable, account, incident = self.run.call_args.args[0]
        self.assertEqual((executable, account), (self.options.notifier, self.account))
        self.assertEqual(UUID(incident).version, 4)

    def test_start_without_saved_account_needs_genuine_current_qr_and_scan_phase(self):
        self.emit("快速登录失败，未找到该 QQ 历史登录记录，将尝试密码回退登录", "error")
        self.tick()
        self.run.assert_not_called()
        self.qr()
        for phase in ("qrcode_scanned", "initializing", "logged-in"):
            self.phase.return_value = phase
            self.tick()
        self.run.assert_not_called()
        self.phase.return_value = "waiting_qrcode"
        self.assertEqual(self.tick(), "notify")

    def test_qr_from_earlier_invocation_or_expired_qr_never_triggers_alert(self):
        self.emit("快速登录失败，未找到该 QQ 历史登录记录", "error", self.now - 100)
        self.qr()
        self.tick()
        self.rejected()
        self.advance(100)
        self.tick()
        self.run.assert_not_called()
        previous = self.now
        self.instance.return_value = ("new", previous)
        self.qr()
        self.tick()
        self.run.assert_not_called()

    def test_partially_written_qr_is_not_reported(self):
        self.rejected()
        self.qr()
        image = self.root / "cache/qrcode.png"
        image.write_bytes(image.read_bytes()[:-12])
        self.tick()
        self.run.assert_not_called()

    def test_other_account_does_not_get_restarted_or_trigger_notification(self):
        self.rejected("00002")
        self.qr()
        self.tick()
        self.owner.return_value = "other-account"
        self.phase.return_value = "offline"
        self.advance(180)
        self.tick()
        self.run.assert_not_called()

    def test_notification_timeout_reuses_incident_after_reader_restart(self):
        self.rejected()
        self.qr()
        self.run.side_effect = [recovery.subprocess.TimeoutExpired("notifier", 30), Mock()]
        with self.assertRaises(recovery.subprocess.TimeoutExpired):
            self.tick()
        pending_id = json.loads(self.state_file.read_text())["incident"]
        self.assertEqual(self.tick(), "notify")
        self.assertEqual(self.run.call_args.args[0][-1], pending_id)

    def test_transient_quick_login_failure_retries_at_backoff_without_restarting(self):
        self.emit("正在快速登录  " + self.account)
        self.emit("快速登录错误： 网络连接失败", "error")
        self.qr()
        quick = self.mock(recovery, "post", return_value={"code": -1, "message": "网络连接失败"})
        self.tick()
        self.advance(60)
        self.assertEqual(self.tick(), "quick-login")
        self.advance(30)
        self.tick()
        quick.assert_called_once_with(16099, "api/QQLogin/SetQuickLogin", "test", {"uin": self.account})
        self.run.assert_not_called()

    def test_rotated_or_truncated_log_does_not_lose_current_login_rejection(self):
        self.emit("正在快速登录  " + self.account)
        self.tick()
        self.log.rename(self.root / "private/service.log.1")
        self.log.touch()
        self.emit("快速登录错误： 你的用户身份已失效，为保证账号安全，请你重新登录。", "error")
        self.tick()
        self.log.write_bytes(b"")  # same inode, regrows past the previous size
        self.qr()
        self.emit("x" * 300)
        self.assertEqual(self.tick(), "notify")

    def test_rechecks_online_status_before_restart(self):
        self.owner.return_value = "offline"
        self.phase.return_value = "offline"
        self.tick()
        self.advance(60)
        self.owner.side_effect = ["offline", "online"]
        self.assertEqual(self.tick(), "login changed")
        self.run.assert_not_called()

    def test_probe_failure_without_login_evidence_reports_no_scan(self):
        self.phase.return_value = "offline"
        self.tick()
        self.advance(500)
        self.tick()
        self.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
