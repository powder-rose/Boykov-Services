import io
import json
from pathlib import Path
import smtplib
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stderr, redirect_stdout
from datetime import datetime
from unittest.mock import patch

from docx import Document

from worker.visits.mail import MailError, MailSettings, load_settings, send_daily


class VisitMailTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.data = Path(directory.name)
        self.at_nine = datetime.fromisoformat('2026-12-16T06:00:00+00:00')
        self.settings = MailSettings('office@example.org',
                                     ('a@example.org', 'b@example.org', 'c@example.org'),
                                     'test-password')
        self.source = 'test-spreadsheet'
        self.registry = self.data / 'platform.sqlite'
        with closing(sqlite3.connect(self.registry)) as db, db:
            db.execute('CREATE TABLE technical_visit_registry (spreadsheet_id TEXT, sheet_id INTEGER, '
                       'captured_at TEXT, rows_json TEXT, fills_json TEXT)')
        self.enterContext(redirect_stdout(io.StringIO()))
        self.enterContext(redirect_stderr(io.StringIO()))

    def store_registry(self, captured, color):
        rows = [['КОД', 'Город', 'Электрики', 'КОММЕНТАРИЙ', 'Объект', 'Адрес', 'Декабрь', 'Статус обслуживания'],
                ['D1', 'Москва', 'Электрик', '', 'Объект', 'Адрес', '1', 'В работе'],
                ['D2', 'Москва', 'Электрик', '', 'Архивный объект', 'Адрес', '1', 'Архив'],
                ['D3', 'Москва', 'Электрик', 'На паузе', 'Объект на паузе', 'Адрес', '1', 'Пауза']]
        fills = [['#ffffff'] * 8, ['#ffffff'] * 6 + [color, '#ffffff'],
                 ['#ffffff'] * 6 + ['#ffff00', '#ffffff'], ['#ffffff'] * 8]
        with closing(sqlite3.connect(self.registry)) as db, db:
            db.execute('DELETE FROM technical_visit_registry')
            db.execute('INSERT INTO technical_visit_registry VALUES (?, ?, ?, ?, ?)',
                       (self.source, 723255987, captured, json.dumps(rows), json.dumps(fills)))

    def test_outbox_retries_only_rejected_recipient_with_same_a4_snapshot(self):
        self.store_registry('2026-12-16T05:42:00Z', '#4a86e8')
        with patch('worker.visits.mail.smtplib.SMTP_SSL') as connect:
            smtp = connect.return_value
            smtp.send_message.side_effect = [
                {}, smtplib.SMTPRecipientsRefused({}), {}, {},
            ]
            with self.assertRaises(MailError):
                send_daily(self.data, self.source, self.settings, self.at_nine)
            self.store_registry('2026-12-16T06:02:00Z', '#ffff00')
            send_daily(self.data, self.source, self.settings,
                       datetime.fromisoformat('2026-12-16T06:05:00+00:00'))
            send_daily(self.data, self.source, self.settings, self.at_nine)

            calls = smtp.send_message.call_args_list
            self.assertEqual([call.kwargs['to_addrs'] for call in calls],
                             [['a@example.org'], ['b@example.org'], ['c@example.org'], ['b@example.org']])
            self.assertEqual(connect.call_args.args, ('smtp.beget.com', 465))
            smtp.login.assert_called_with(self.settings.sender, self.settings.password)
            messages = [call.args[0] for call in calls]
            self.assertEqual([str(message['To']) for message in messages],
                             [call.kwargs['to_addrs'][0] for call in calls])
            attachments = [next(message.iter_attachments()) for message in messages]
            self.assertEqual(len({attachment.get_payload(decode=True) for attachment in attachments}), 1)
            document = Document(io.BytesIO(attachments[0].get_payload(decode=True)))
            self.assertAlmostEqual(document.sections[0].page_width.mm, 210, places=1)
            self.assertAlmostEqual(document.sections[0].page_height.mm, 297, places=1)
            self.assertEqual(document.tables[0].cell(1, 1).text, '2')
            self.assertEqual(document.tables[0].cell(5, 1).text, '1')
            self.assertIn('D3 · Объект на паузе · Адрес', [p.text for p in document.paragraphs])

    def test_waits_until_nine_and_for_todays_registry(self):
        self.store_registry('2026-12-15T20:55:00Z', '#ffff00')
        with patch('worker.visits.mail.smtplib.SMTP_SSL') as connect:
            send_daily(self.data, self.source, self.settings,
                       datetime.fromisoformat('2026-12-16T05:59:00+00:00'))
            with self.assertRaisesRegex(MailError, 'за сегодня'):
                send_daily(self.data, self.source, self.settings, self.at_nine)
            connect.assert_not_called()

    def test_settings_read_literal_smtp_password(self):
        password = r'8#s${abc}\q"'
        settings = load_settings(io.StringIO(
            'VISITS_MAIL_FROM=office@example.org\nVISITS_MAIL_TO=a@example.org,b@example.org\n'
            f'VISITS_MAIL_PASSWORD={json.dumps(password)}\n'
        ))
        self.assertEqual(settings.password, password)
        self.assertEqual(settings.recipients, ('a@example.org', 'b@example.org'))
