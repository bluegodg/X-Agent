import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[2] / "deploy/napcat-notify-feishu.py"
spec = importlib.util.spec_from_file_location("notify_feishu", script)
notifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notifier)


class OwnerNoticeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.database = Path(temp.name) / "state.sqlite"
        env = Path(temp.name) / "feishu.env"
        env.write_text("X_AGENT_FEISHU_APP_ID=example X_AGENT_FEISHU_APP_SECRET=test")
        self.enter_env = patch.dict(notifier.os.environ,
                                    FEISHU_ENV_FILE=str(env), XAGENT_STATE_DB=str(self.database))
        self.enter_env.start()
        self.addCleanup(self.enter_env.stop)
        with sqlite3.connect(self.database) as db:
            db.execute("CREATE TABLE comm_direct_im(payload TEXT)")
        self.insert("trusted-contact", "example", "ou_friend")
        self.insert("owner-account", "other", "ou_other_app")

    def insert(self, kind, app, contact):
        with sqlite3.connect(self.database) as db:
            db.execute("INSERT INTO comm_direct_im VALUES (?)", (json.dumps(dict(
                kind=kind, provider="feishu", accountId=app, contactId=contact)),))

    def test_no_owner_or_ambiguous_owner_prevents_delivery(self):
        with self.assertRaises(ValueError):
            notifier.owner_recipient(self.database, "example")
        self.insert("owner-account", "example", "ou_first")
        self.insert("owner-account", "example", "ou_second")
        with self.assertRaises(ValueError):
            notifier.owner_recipient(self.database, "example")

    def test_message_is_private_and_reuses_incident_id(self):
        self.insert("owner-account", "example", "ou_owner")
        with patch.object(notifier, "api", side_effect=[
                {"tenant_access_token": "test"}, {"data": {"message_id": "om_test"}}]) as api:
            notifier.notify("1234", "incident")
        url, payload, token = api.call_args.args
        self.assertEqual(url, "im/v1/messages?receive_id_type=open_id")
        self.assertEqual((payload["receive_id"], payload["uuid"], token), ("ou_owner", "incident", "test"))
        self.assertIn("1234", json.loads(payload["content"])["text"])

    def test_check_only_does_not_send(self):
        self.insert("owner-account", "example", "ou_owner")
        with patch.object(notifier, "api", return_value={"tenant_access_token": "test"}) as api:
            notifier.notify("1234", "incident", check_only=True)
        self.assertEqual(api.call_count, 1)
