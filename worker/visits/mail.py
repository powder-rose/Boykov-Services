"""Send the daily visit report from the documents container."""

import argparse
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid
import json
import os
from pathlib import Path
import smtplib
import sqlite3
import ssl
import sys

from dotenv import dotenv_values

from .reports import MOSCOW, capture_google, snapshot_docx, visit_archive

SMTP_HOST = 'smtp.beget.com'
SMTP_PORT = 465
VISIT_SHEET_ID = 723255987


class MailError(Exception):
    pass


class ConfigurationError(MailError):
    pass


@dataclass(frozen=True)
class MailSettings:
    sender: str
    recipients: tuple[str, ...]
    password: str = field(repr=False)


def load_settings(stream):
    values = dotenv_values(stream=stream, interpolate=False)
    try:
        sender = Address(addr_spec=values['VISITS_MAIL_FROM']).addr_spec
        recipients = tuple(dict.fromkeys(
            Address(addr_spec=item.strip()).addr_spec
            for item in values['VISITS_MAIL_TO'].split(',')
        ))
        password = values['VISITS_MAIL_PASSWORD']
    except (AttributeError, KeyError, TypeError, ValueError):
        raise ConfigurationError('Проверьте адреса и пароль в настройках рассылки.') from None
    if not password or not recipients:
        raise ConfigurationError('Укажите получателей и пароль почты Beget.')
    return MailSettings(sender, recipients, password)


def registry_snapshot(data_dir, spreadsheet_id):
    database = (data_dir / 'platform.sqlite').resolve().as_uri() + '?mode=ro'
    with closing(sqlite3.connect(database, uri=True, timeout=10)) as db:
        row = db.execute(
            'SELECT captured_at, rows_json, fills_json FROM technical_visit_registry '
            'WHERE spreadsheet_id = ? AND sheet_id = ?',
            (spreadsheet_id, VISIT_SHEET_ID),
        ).fetchone()
    if row is None:
        raise MailError('Ожидается первая синхронизация реестра объездов.')
    captured = datetime.fromisoformat(row[0])
    if captured.tzinfo is None:
        raise MailError('В копии реестра отсутствует часовой пояс.')
    return captured.astimezone(MOSCOW), json.loads(row[1]), json.loads(row[2])


@contextmanager
def locked(db):
    db.execute('BEGIN IMMEDIATE')
    with db:
        yield


@contextmanager
def smtp_session(settings):
    context = ssl.create_default_context()
    with closing(smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=15, context=context)) as smtp:
        smtp.login(settings.sender, settings.password)
        yield smtp


def send_report(settings, recipient, path, attachment, scheduled, captured):
    message = EmailMessage()
    message['From'] = settings.sender
    message['To'] = recipient
    message['Subject'] = f'ТО — отчёт по объездам на {scheduled:%d.%m.%Y}'
    message['Date'] = format_datetime(datetime.now(MOSCOW))
    message['Message-ID'] = make_msgid(domain=settings.sender.rsplit('@', 1)[-1])
    message.set_content(
        'Доброе утро!\n\nВо вложении отчёт по объездам за текущий месяц.\n'
        f'Данные реестра на {captured:%d.%m.%Y в %H:%M} МСК.\n'
    )
    message.add_attachment(attachment, maintype='application',
                           subtype='vnd.openxmlformats-officedocument.wordprocessingml.document',
                           filename=path.name)
    with smtp_session(settings) as smtp:
        smtp.send_message(message, from_addr=settings.sender, to_addrs=[recipient])


def send_daily(data_dir, spreadsheet_id, settings, now):
    now = now.astimezone(MOSCOW)
    if now.hour < 9:
        print('VISITS_MAIL_WAITING_FOR_09_MSK')
        return
    spreadsheet_id = spreadsheet_id.strip()
    if not spreadsheet_id:
        raise ConfigurationError('Укажите TECH_VISITS_SOURCE_SPREADSHEET_ID.')
    archive = visit_archive(data_dir, spreadsheet_id)
    day = now.date().isoformat()
    with closing(sqlite3.connect(archive.root / 'mail.sqlite3', timeout=60)) as db:
        db.executescript('''
            CREATE TABLE IF NOT EXISTS daily_report (
                day TEXT PRIMARY KEY, snapshot_id INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS delivery (
                day TEXT NOT NULL, recipient TEXT NOT NULL, PRIMARY KEY (day, recipient)
            );
        ''')
        with locked(db):
            daily = db.execute('SELECT snapshot_id FROM daily_report WHERE day = ?', (day,)).fetchone()
            if daily:
                snapshot_id = daily[0]
            else:
                captured, rows, fills = registry_snapshot(data_dir, spreadsheet_id)
                if captured.date() != now.date() or captured > now:
                    raise MailError('Ожидается копия Google Таблицы за сегодня по Москве.')
                snapshot_id = capture_google(archive, rows, fills, now.month, captured).id
                db.execute('INSERT INTO daily_report VALUES (?, ?)', (day, snapshot_id))

        path = snapshot_docx(archive, snapshot_id)
        attachment = path.read_bytes()
        captured = datetime.fromisoformat(archive.info(snapshot_id).captured_at)
        failed = 0
        sent = 0
        for recipient in settings.recipients:
            try:
                with locked(db):
                    key = (day, recipient)
                    if db.execute('SELECT 1 FROM delivery WHERE day = ? AND recipient = ?', key).fetchone():
                        continue
                    send_report(settings, recipient, path, attachment, now, captured)
                    db.execute('INSERT INTO delivery VALUES (?, ?)', key)
                sent += 1
            except smtplib.SMTPAuthenticationError:
                raise
            except (OSError, smtplib.SMTPException) as error:
                failed += 1
                print(f'VISITS_MAIL_SMTP_ERROR={type(error).__name__}', file=sys.stderr)
        print(f'VISITS_MAIL_DATE={day} SNAPSHOT={snapshot_id} SENT={sent} FAILED={failed}')
        if failed:
            raise MailError('Часть писем ожидает повторной отправки.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Проверить авторизацию SMTP.')
    args = parser.parse_args()
    try:
        settings = load_settings(sys.stdin)
        if args.check:
            with smtp_session(settings):
                print('VISITS_MAIL_SMTP_AUTH=OK')
        else:
            send_daily(Path(os.getenv('DATA_DIR', 'data')),
                       os.getenv('TECH_VISITS_SOURCE_SPREADSHEET_ID', ''),
                       settings, datetime.now(MOSCOW))
    except smtplib.SMTPAuthenticationError as error:
        print(f'VISITS_MAIL_AUTH_ERROR={error.smtp_code}', file=sys.stderr)
        return 78 if error.smtp_code >= 500 else 1
    except ConfigurationError as error:
        print(str(error), file=sys.stderr)
        return 78
    except MailError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, smtplib.SMTPException, sqlite3.Error, ValueError) as error:
        print(f'VISITS_MAIL_ERROR={type(error).__name__}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
