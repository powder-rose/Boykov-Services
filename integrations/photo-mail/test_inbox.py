from datetime import date
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

import reader


class Mailbox:
    def __init__(self):
        self.source = {
            1: (b'"TEXT" "PLAIN"', b'private text'),
            2: (b'"IMAGE" "JPEG"', b'Message-ID: <existing>\r\n\r\nimage'),
            3: (b'"IMAGE" "PNG"', b'Message-ID: <logo>\r\n\r\nlogo'),
            4: (b'"APPLICATION" "OCTET-STREAM" ("NAME" "IMG.jpg")',
                b'Message-ID: <new>\r\n\r\nimage'),
        }
        self.copied = [b'Message-ID: <existing>\r\n\r\n']
        self.fetches = []
        self.calls = []
        self.folders = []
        self.reject = False

    def list(self, *args):
        return "OK", [b'() "." INBOX.AI-Photo']

    def select(self, folder, readonly=False):
        assert readonly
        assert folder in ('INBOX', b'"INBOX.AI-Photo"')
        self.folders.append(folder)
        return "OK", [b'1']

    def response(self, name):
        assert name == "UIDVALIDITY"
        return name, [b"271"]

    def login(self, *args):
        return "OK", []

    def uid(self, command, *args):
        self.calls.append((command, args))
        inbox = self.folders[-1] == "INBOX"
        if command == "SEARCH":
            assert args[:4] == (None, "UNDELETED", "SINCE", "16-Sep-2026")
            numbers = self.source if inbox else range(1, len(self.copied)+1)
            return "OK", [" ".join(map(str, numbers)).encode()]
        if not inbox:
            assert command == "FETCH" and args[1] == "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])"
            return "OK", [(b"header", raw) for raw in self.copied]
        if "," in args[0]:
            assert args[1] == "(UID RFC822.SIZE BODYSTRUCTURE)"
            rows = []
            for uid in reversed([int(v) for v in args[0].split(",")]):
                mime, data = self.source[uid]
                rows.append(b'1 (UID %d RFC822.SIZE %d BODYSTRUCTURE ((' % (uid, len(data))
                            + mime + b') "MIXED"))')
            return "OK", rows
        uid = int(args[0])
        mime, data = self.source[uid]
        header = b"1 (UID %d " % uid
        if command == "COPY":
            assert args[1] == b'"INBOX.AI-Photo"'
            if self.reject:
                return "NO", [b"quota"]
            self.copied.append(data)
            return "OK", []
        assert command == "FETCH"
        if args[1] == "(UID RFC822.SIZE BODYSTRUCTURE)":
            return "OK", [header + b"RFC822.SIZE %d BODYSTRUCTURE ((" % len(data) + mime + b') "MIXED"))']
        assert args[1] == f"(UID BODY.PEEK[]<0.{len(data)}>)"
        self.fetches.append(uid)
        return "OK", [(header, data), b")"]


class InboxTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cursor = Path(folder.name) / "inbox-copy.json"
        self.client = Mailbox()
        self.since = date(2026, 9, 16)

    def run_scan(self, copy=True, preview=False, submit=None):
        session = reader.start_inbox(self.client, self.since, copy)
        def accept(raw):
            return "skipped" if b"logo" in raw else "ready"
        reader.scan_inbox(self.client, self.cursor, submit or accept, session, self.since, preview)

    def test_history_is_once_read_only_and_bounded_by_previous_import(self):
        reader.start_inbox(self.client,self.since,False)
        reader.save_cursor(self.cursor, "INBOX", 271, 3)
        args=SimpleNamespace(cursor=self.cursor,docker="dummy",agent="fake")
        with patch.object(reader,"deliver",return_value="known") as submit:
            reader.match_history(self.client,args,271,self.since)
            reader.match_history(self.client,args,271,self.since)
        self.assertEqual(self.client.fetches,[2,3])
        self.assertTrue(all(call.kwargs["history"] for call in submit.call_args_list))
        self.assertEqual(len(self.client.copied),1)
        self.assertEqual(reader.read_cursor(self.cursor, "INBOX",271),3)

    def test_one_fetch_per_group_preserves_order_and_ignores_non_images(self):
        reader.start_inbox(self.client,self.since,False)
        for uid in range(5, 28):
            self.client.source[uid] = self.client.source[1]
        rows = list(reader.image_headers(self.client, list(range(1,28))))
        self.assertEqual(len(self.client.calls), 3)
        self.assertEqual([uid for uid,size in rows if size], [2,3,4])
        self.assertEqual(self.client.fetches, [])

    def test_partial_and_split_metadata_are_rechecked_before_skipping(self):
        reader.start_inbox(self.client,self.since,False)
        raw = self.client.uid
        for partial in ([], [(b'1 (UID 1 BODYSTRUCTURE {4}', b'text'), b')']):
            def fetch(cmd, *args):
                if ',' in args[0]:
                    return 'OK', partial
                return raw(cmd, *args)
            with patch.object(self.client, 'uid', side_effect=fetch):
                rows = list(reader.image_headers(self.client, [1,2]))
            self.assertEqual(rows, [(1,None),(2,len(self.client.source[2][1]))])
            self.assertEqual(self.client.fetches, [])

    def test_calendar_window(self):
        self.assertEqual(reader.three_months_ago(date(2026, 12, 16)), self.since)
        self.assertEqual(reader.three_months_ago(date(2024, 5, 31)), date(2024, 2, 29))
        self.assertEqual(reader.three_months_ago(date(2026, 1, 31)), date(2025, 10, 31))

    def test_preview_never_fetches_contents(self):
        self.run_scan(False, True, self.fail)
        self.assertFalse(self.client.fetches)
        self.assertEqual(self.client.folders, ["INBOX"])
        self.assertFalse(self.cursor.exists())

    def test_read_only_import_does_not_copy(self):
        self.run_scan(False)
        self.assertEqual(self.client.folders, ["INBOX"])
        self.assertEqual(self.client.fetches, [2, 3, 4])
        self.assertEqual(len(self.client.copied), 1)

    def test_backfill_copy_resume_and_follow_new(self):
        self.run_scan()
        self.assertEqual(self.client.fetches, [2, 3, 4])
        self.assertEqual(len(self.client.copied), 2)
        self.assertIn(b'<new>', self.client.copied[-1])
        self.assertEqual(json.loads(self.cursor.read_text()), dict(folder='INBOX', validity=271, last=4))
        self.client.source[6] = (b'"image" "webp"', b'Message-ID: <later>\r\n\r\nimage')
        self.run_scan()
        self.assertEqual(self.client.fetches, [2, 3, 4, 6])
        self.assertEqual(len(self.client.copied), 3)
        self.cursor.unlink()
        self.run_scan()
        self.assertEqual(len(self.client.copied), 3)

    def test_copy_error_keeps_retry_point(self):
        self.client.reject = True
        with self.assertRaisesRegex(reader.Stop, "MAIL_COPY_FAILED"):
            self.run_scan()
        self.assertEqual(json.loads(self.cursor.read_text())["last"], 3)
        self.client.reject = False
        self.run_scan(submit=lambda _: "known")
        self.assertEqual(len(self.client.copied), 2)

    def test_full_queue_and_missing_message_id(self):
        self.run_scan(submit=lambda _: "waiting")
        self.assertEqual(json.loads(self.cursor.read_text())["last"], 1)
        self.client.source[4] = (b'"IMAGE" "JPEG"', b"no header")
        self.run_scan()
        self.assertEqual(len(self.client.copied), 1)

    def test_continuous_mode_reuses_one_connection(self):
        args = SimpleNamespace(inbox_photos=True, copy_to_ai_photo=False, diagnose=False,
                               watch=True, cursor=self.cursor, docker="test", agent="test")
        with patch.object(reader.imaplib, "IMAP4_SSL") as connect, \
             patch.object(reader, "deliver", return_value="ready") as deliver, \
             patch.object(reader.time, "sleep", side_effect=[None, KeyboardInterrupt]) as wait, \
             patch.object(reader, "three_months_ago", return_value=self.since):
            connect.return_value.__enter__.return_value = self.client
            with self.assertRaises(KeyboardInterrupt):
                reader.check("fake", args)
            self.assertEqual(connect.call_count, 1)
            self.assertEqual(deliver.call_count, 3)
            self.assertEqual(wait.call_count, 2)
            wait.assert_called_with(15)
