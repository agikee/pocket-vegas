import hashlib
import importlib.util
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4


class OwnerInboxTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        env = patch.dict(os.environ, {"HOME": temp.name})
        env.start()
        self.addCleanup(env.stop)
        module = Path(__file__).resolve().parents[1] / "hermes-owner/inbox.py"
        self.spec = importlib.util.spec_from_file_location("inbox", module)
        self.inbox = self.load_inbox()
        self.hermes = self.home / ".hermes"
        (self.hermes / "memories").mkdir(parents=True)
        (self.hermes / "sessions").mkdir()
        (self.hermes / "SOUL.md").write_text("Scheduling agent.")
        with closing(sqlite3.connect(self.hermes / "state.db")) as db:
            db.executescript("CREATE TABLE sessions(title TEXT); CREATE TABLE messages(content TEXT);")

    def load_inbox(self):
        module = importlib.util.module_from_spec(self.spec)
        self.spec.loader.exec_module(module)
        return module

    def register(self, seconds):
        def iso(time):
            return time.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        now = datetime.now(timezone.utc)
        request = {"id": str(uuid4()), "source": "live", "releaseAt": iso(now + timedelta(seconds=seconds)),
                   "slots": [{"id": "SLOT_1", "start": iso(now + timedelta(days=1))}]}
        self.inbox.register(request)
        return request

    def test_release_is_result_only_idempotent_and_persistent(self):
        pending = self.register(60)
        with self.assertRaises(ValueError):
            self.inbox.deliver(pending["id"], {"answer": "SLOT_1"})
        self.assertEqual(self.inbox.entries(), [])
        terms = self.register(-60)
        key = terms["id"]
        self.inbox.register(terms)
        with self.assertRaises(ValueError):
            self.inbox.register({**terms, "source": "experiment"})
        for invalid in ({"answer": "THU"}, {"answer": "SLOT_1", "details": "extra"}):
            with self.assertRaises(ValueError):
                self.inbox.deliver(key, invalid)
        receipt = {"answer": "SLOT_1"}
        for _ in range(2):
            self.inbox.deliver(key, receipt)
        with self.assertRaises(ValueError):
            self.inbox.deliver(key, {"answer": "NO_AGREEMENT"})
        reopened = self.load_inbox()
        self.assertEqual(reopened.entries(), [{"id": key, "start": terms["slots"][0]["start"], "source": "live",
                                               "releaseAt": terms["releaseAt"], "receipt": receipt}])
        self.assertIn("live ·", reopened.chat_context())

    def test_audit_detects_known_positives_in_each_reported_store(self):
        title = "Copper Finch 123456"
        digest = hashlib.sha256(title.lower().encode()).hexdigest()
        self.assertEqual(self.inbox.audit(digest), dict(memory=False, chats=False, receipts=False))
        (self.hermes / "memories/MEMORY.md").write_text("Appointment: " + title)
        self.assertEqual(self.inbox.audit(digest), dict(memory=True, chats=False, receipts=False))
        with closing(sqlite3.connect(self.hermes / "state.db")) as db, db:
            db.execute("INSERT INTO messages VALUES (?)", ("We discussed " + title, ))
        self.assertEqual(self.inbox.audit(digest), dict(memory=True, chats=True, receipts=False))
        terms = self.register(-60)
        self.inbox.deliver(terms["id"], {"answer": "NO_AGREEMENT"})
        # Deliberately corrupt only the temporary test database to check the detector.
        with closing(self.inbox.connect()) as db, db:
            db.execute("UPDATE rounds SET answer=?", (title,))
        self.assertEqual(self.inbox.audit(digest), dict(memory=True, chats=True, receipts=True))
