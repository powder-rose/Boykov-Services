import json
from types import SimpleNamespace
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import reader

AGENT = Path(__file__).resolve().parents[1] / "photo-agent"
sys.path.insert(0, str(AGENT))
from test_agent import email_bytes


class IMAP:
    def __init__(self, mail, folder="AI-Photo"):
        self.folder = folder
        self.mail = mail
        self.queries = []
        self.selected = []

    def list(self, directory, pattern):
        assert directory == '""' and pattern == '"*"'
        sep = "." if "." in self.folder else "/"
        return "OK", [b'() "/" INBOX', f'() "{sep}" "{self.folder}"'.encode()]

    def select(self, name, readonly=False):
        assert readonly
        assert name == f'"{self.folder}"'.encode()
        self.selected.append(name)
        return "OK", [str(len(self.mail)).encode()]

    def response(self, key):
        assert key == "UIDVALIDITY"
        return key, [b"321"]

    def uid(self, command, *args):
        self.queries.append((command, args))
        if command == "SEARCH":
            return "OK", [b" ".join(str(x).encode() for x in self.mail)]
        assert command == "FETCH"
        uid = int(args[0])
        body = self.mail[uid]
        header = b"1 (UID %d " % uid
        if args[1] == "(UID RFC822.SIZE)":
            return "OK", [header + b"RFC822.SIZE %d)" % len(body)]
        assert args[1] == f"(UID BODY.PEEK[]<0.{len(body)}>)"
        return "OK", [(header + b"BODY[]<0> {%d}" % len(body), body), b")"]


class MailTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cursor = self.root / "cursor.json"

    def test_strict_folder_and_read_only(self):
        imap = IMAP({1: b"never read"}, "INBOX")
        with self.assertRaises(reader.Stop):
            reader.scan(imap, self.cursor, self.fail)
        self.assertNotIn("INBOX", imap.selected)
        self.assertEqual(imap.queries, [])
        self.assertFalse(self.cursor.exists())

    def test_server_paths_preserve_case_and_use_declared_separator(self):
        for folder, row in [
            ("AI-Photo", b'(\\HasNoChildren) "." "AI-Photo"'),
            ("AI-Photo", b'()  "/"   "AI-Photo"'),
            ("ai-photo", b'() NIL ai-photo'),
            ("Inbox:AI-PHOTO", b'() ":" "Inbox:AI-PHOTO"'),
            ("INBOX/AI-Photo", (b'() "/" {14}', b"INBOX/AI-Photo")),
            ("INBOX.AI-Photo", b'() "." INBOX.AI-Photo'),
        ]:
            with self.subTest(folder=folder):
                client = IMAP({}, folder)
                client.list = lambda *_: ("OK", [None, b'() "/" INBOX', row])
                self.assertEqual(reader.open_folder(client), (folder, 321))
                self.assertEqual(client.queries, [])

    def test_mismatch_and_ambiguity_never_open_other_folders(self):
        for code, rows in [
            ("MAIL_LIST_FAILED", [None]),
            ("MAIL_LIST_PARTIAL", [b'() "/" INBOX', b'unsupported folder format']),
            ("MAIL_NAME", [b'() "/" "Al-Photo"']),
            ("MAIL_NAME", [b'() "/" "AI&IBE-Photo"']),
            ("MAIL_NAME", [b'() "/" "AI-Photo "']),
            ("MAIL_NAME", ['() "/" "АI-Photo"'.encode()]),
            ("MAIL_NESTED", [b'() "/" "Trash/AI-Photo"']),
            ("MAIL_NOT_SELECTABLE", [b'(\\NoSelect) "." AI-Photo']),
            ("MAIL_AMBIGUOUS", [b'() "." "AI-Photo"', b'() "." "INBOX.AI-Photo"']),
            ("MAIL_FOLDER_MISSING", [b'() "." INBOX', b'() "." "Other"']),
        ]:
            with self.subTest(code=code, rows=rows):
                client = IMAP({1: b"do not read"})
                client.list = lambda *_: ("OK", rows)
                with self.assertRaisesRegex(reader.Stop, code):
                    reader.scan(client, self.cursor, self.fail)
                self.assertEqual(client.selected, [])
                self.assertEqual(client.queries, [])
                self.assertFalse(self.cursor.exists())

    def test_diagnose_never_fetches_updates_cursor_or_delivers(self):
        client = IMAP({1: b"no access"})
        client.login = lambda *_: ("OK", [])
        with patch.object(reader.imaplib, "IMAP4_SSL") as connect:
            connect.return_value.__enter__.return_value = client
            reader.check("fake", SimpleNamespace(diagnose=True, cursor=self.cursor))
        self.assertEqual(client.selected, [b'"AI-Photo"'])
        self.assertEqual(client.queries, [])
        self.assertFalse(self.cursor.exists())

    def test_missing_folder_counts_only_real_list_rows_without_leaking_names(self):
        client = IMAP({})
        client.list = lambda *_: ("OK", [None, b'() "/" INBOX', (b'() "/" {7}', b'private'), b''])
        with self.assertRaisesRegex(reader.Stop, r"MAIL_FOLDER_MISSING.*\b2\b") as failure:
            reader.open_folder(client)
        self.assertNotIn("private", str(failure.exception))
        self.assertEqual(client.queries, [])
        self.assertEqual(client.selected, [])

    def test_open_denied_does_not_expose_server_reply(self):
        client = IMAP({})
        client.select = lambda *a, **k: ("NO", [b"private information"])
        with self.assertRaisesRegex(reader.Stop, "MAIL_OPEN_FAILED") as failure:
            reader.open_folder(client)
        self.assertNotIn("private", str(failure.exception))

    def test_one_latest_and_next_only_even_when_search_returns_old_uid(self):
        imap = IMAP({1: b"old", 9: b"selected"}, "INBOX.AI-Photo")
        received = []
        submit = lambda raw: received.append(raw) or "ready"
        reader.scan(imap, self.cursor, submit)
        reader.scan(imap, self.cursor, submit, True)
        imap.mail[10] = b"next"
        reader.scan(imap, self.cursor, submit, True)
        self.assertEqual(received, [b"selected", b"next"])
        self.assertEqual(json.loads(self.cursor.read_text()),
                         {"folder": "INBOX.AI-Photo", "validity": 321, "last": 10})

    def test_last_two_uses_folder_order_and_watch_continues_after_both(self):
        client = IMAP({21: b"second", 3: b"ignore", 12: b"first"})
        received = []
        submit = lambda raw: received.append(raw) or "ready"
        reader.scan(client, self.cursor, submit, latest=2)
        self.assertEqual(received, [b"first", b"second"])
        self.assertEqual(json.loads(self.cursor.read_text())["last"], 21)
        client.mail[33] = b"next"
        reader.scan(client, self.cursor, submit, True)
        self.assertEqual(received, [b"first", b"second", b"next"])

    def test_last_two_stops_at_full_queue_and_retries_second(self):
        client = IMAP({3: b"first", 12: b"second"})
        reader.scan(client, self.cursor, lambda raw: "known" if raw == b"first" else "waiting", latest=2)
        self.assertEqual(json.loads(self.cursor.read_text())["last"], 3)
        received = []
        reader.scan(client, self.cursor, lambda raw: received.append(raw) or "ready", True)
        self.assertEqual(received, [b"second"])

    def test_bad_limit_never_reads_mail(self):
        client = IMAP({1: b"never read"})
        for latest in [0, -1, 11]:
            with self.assertRaises(reader.Stop):
                reader.scan(client, self.cursor, self.fail, latest=latest)
        self.assertFalse(client.selected)

    def test_backpressure_and_invalidated_cursor(self):
        imap = IMAP({})
        reader.scan(imap, self.cursor, self.fail)
        imap.mail[7] = b"retry"
        reader.scan(imap, self.cursor, lambda data: "waiting", True)
        self.assertEqual(json.loads(self.cursor.read_text())["last"], 0)
        imap.response = lambda key: (key, [b"999"])
        with self.assertRaises(reader.Stop):
            reader.scan(imap, self.cursor, self.fail, True)

    def test_skip_large_and_incomplete_without_forwarding(self):
        imap = IMAP({1: b"oversize"})
        with patch.object(reader, "LIMIT", 4):
            reader.scan(imap, self.cursor, self.fail)
        self.assertEqual(len(imap.queries), 2)
        replies = [("OK", [b"1 (UID 1 RFC822.SIZE 25)"]), ("OK", [(b"1 (UID 1", b"cut")])]
        with patch.object(imap, "uid", side_effect=replies), self.assertRaises(reader.Stop):
            reader.fetch_one(imap, 1)

    def test_actual_worker_in_temp_directory_with_fake_server(self):
        raw = email_bytes()
        client = IMAP({5: raw})
        real_run = subprocess.run
        def local_worker(command, **kwargs):
            self.assertEqual(command[:4], ["docker", "exec", "-i", "test-agent"])
            self.assertNotIn("private-", str(command))
            code = command[-2].replace("'/state'", "'state'").replace("'/queue'", "'queue'")
            code = "import sys; sys.path.insert(0, " + repr(str(AGENT)) + ")\n" + code
            return real_run([sys.executable, "-B", "-c", code, command[-1]], cwd=self.root, **kwargs)
        with patch.object(reader.subprocess, "run", side_effect=local_worker):
            reader.scan(client, self.cursor, lambda data: reader.deliver(data, "docker", "test-agent"))
            self.assertEqual(reader.deliver(raw, "docker", "test-agent"), "known")
            self.assertEqual(reader.deliver(raw, "docker", "test-agent", history=True), "known")
            self.assertEqual(reader.deliver(b"unknown", "docker", "test-agent", history=True), "skipped")
        manifest, = (self.root / "queue").glob("*.match")
        self.assertRegex(manifest.read_text(), r'^\["[a-f0-9]{64}"\]$')
        packet, = (self.root / "queue").glob("*.json")
        payload = packet.read_text()
        self.assertNotIn("private-", payload)
        record = json.loads(payload)
        self.assertFalse(record["demo"])
        self.assertTrue(record["mailbox"])
        self.assertEqual(len(record["photos"]), 1)
        self.assertEqual(record["photos"][0]["alt"], "")
        self.assertFalse(list(self.root.rglob("*.eml")))


if __name__ == "__main__":
    unittest.main()
