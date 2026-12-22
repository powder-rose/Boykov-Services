"""Operator-started IMAP reader. No mailbox secrets or raw messages on disk."""
import argparse
import base64
import calendar
from datetime import date
import hashlib
import getpass
import imaplib
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
import unicodedata
import warnings
import threading

HOST = "imap.beget.com"
ACCOUNT = os.environ.get("PHOTO_MAIL_ACCOUNT", "").strip()
TARGET = "AI-Photo"
LIMIT = 40 * 1024 * 1024
POLL_SECONDS = 15
shutdown = threading.Event()


def acquire_watch_lock(cursor):
    if sys.platform != "win32":
        return None
    import msvcrt
    lock = cursor.with_name("mail-watch.lock").open("a+b")
    lock.seek(0)
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        lock.close()
        raise Stop("MAIL_BUSY — уже запущено наблюдение за почтой.") from None
    return lock


def listen_for_stop():
    # The panel closes the anonymous pipe to request a graceful stop.
    try:
        os.read(0, 1)
    finally:
        shutdown.set()


def wait_for_poll(args, seconds):
    if getattr(args, "panel", False):
        if shutdown.wait(seconds):
            raise KeyboardInterrupt
    else:
        time.sleep(seconds)

# This code runs inside the existing networkless photo-agent container.
# Input travels via stdin only. A partial input must never be acknowledged.
WORKER = """
import sys
from pathlib import Path
from agent import Agent
from photos import MAX_MAIL
data = sys.stdin.buffer.read(MAX_MAIL + 1)
if not 0 < len(data) == int(sys.argv[1]) <= MAX_MAIL:
    raise SystemExit(2)
worker = Agent(Path('/state'), Path('/queue'))
try:
    result = worker.process(data, mailbox=True)
    if result == 'known':
        import hashlib
        row = worker.db.execute("SELECT status FROM reports WHERE id=?",
                                (hashlib.sha256(data).hexdigest(),)).fetchone()
        if not row or row[0] != 'ready':
            result = 'skipped'
    print('MAIL_RESULT', result, flush=True)
finally:
    worker.db.close()
"""


class Stop(Exception):
    pass


def deliver(raw, docker, agent, *, history=False):
    program = WORKER.replace("worker.process(data, mailbox=True)", "worker.confirm_history(data)") if history else WORKER
    result = subprocess.run(
        [docker, "exec", "-i", agent, "python", "-B", "-c", program, str(len(raw))],
        input=raw, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=180,
    )
    if result.returncode:
        raise Stop("Не удалось передать письмо агенту. Проверьте Docker и перезапустите Start-Mail.ps1.")
    match = re.search(rb"MAIL_RESULT (known|ready|skipped|waiting)\s*\Z", result.stdout)
    if not match:
        raise Stop("Нет подтверждения от локального агента. Письмо не отмечено обработанным.")
    return match[1].decode("ascii")


def decode_name(raw):
    # IMAP4rev1 modified UTF-7. Keep the original bytes for EXAMINE.
    def decode_run(match):
        run = match[1].encode("ascii")
        if not run:
            return "&"
        data = base64.b64decode(run + b"=" * (-len(run) % 4), altchars=b"+,", validate=True)
        return data.decode("utf-16-be")
    text = raw.decode("utf-8")
    return re.sub(r"&([a-zA-Z0-9+,]*)-", decode_run, text)


def parse_entry(entry):
    header = entry[0] if isinstance(entry, tuple) else entry
    if not isinstance(header, bytes):
        return None
    match = re.fullmatch(rb'\(([^)]*)\)[ \t]+(NIL|"(?:\\.|[^"\\])")[ \t]+(.+)', header, re.I)
    if not match:
        return None
    flags, separator, raw = match.groups()
    if isinstance(entry, tuple):
        raw = entry[1]
    elif raw.startswith(b'"'):
        quoted = re.match(rb'^"((?:\\.|[^"\\])*)"(?: |$)', raw)
        if not quoted:
            return None
        raw = re.sub(rb'\\(["\\])', rb'\1', quoted[1])
    else:
        raw = raw.split(b" ", 1)[0]
    if not raw or any(c < 32 or c == 127 for c in raw):
        return None
    sep = separator[-2:-1] if separator.startswith(b'"') else None
    path = raw.split(sep) if sep else [raw]
    try:
        name = decode_name(path[-1])
    except (ValueError, UnicodeError):
        return None
    in_scope = len(path) == 1 or (len(path) == 2 and path[0].upper() == b"INBOX")
    blocked = bool({b"\\noselect", b"\\nonexistent"} & set(flags.lower().split()))
    return raw, name, in_scope, blocked


def similar_name(name):
    # Suggestions only. Never open a lookalike or a mailbox in another tree.
    value = unicodedata.normalize("NFKC", name).casefold()
    value = value.translate(str.maketrans("аіро", "aipo"))
    return "".join(c for c in value if c.isalnum()) in ("aiphoto", "alphoto", "a1photo")


def discover_folder(client):
    status, entries = client.list('""', '"*"')
    if status != "OK":
        raise Stop("MAIL_LIST_FAILED — сервер не вернул список папок.")
    matches = {}
    similar = nested = False
    parsed = unparsed = 0
    for entry in entries:
        # imaplib also returns a trailing empty line after a literal.
        if entry is None or entry == b"":
            continue
        item = parse_entry(entry)
        if item is None:
            unparsed += 1
            continue
        parsed += 1
        raw, name, in_scope, blocked = item
        if name.casefold() == TARGET.casefold():
            if in_scope:
                matches[raw] = blocked
            else:
                nested = True
        elif in_scope and similar_name(name):
            similar = True
    if len(matches) > 1:
        raise Stop("MAIL_AMBIGUOUS — найдено несколько папок AI-Photo. Оставьте это имя только у нужной папки.")
    if not matches:
        if not parsed:
            raise Stop("MAIL_LIST_FAILED — не удалось распознать список папок сервера.")
        if similar:
            raise Stop("MAIL_NAME — есть похожее имя. Скопируйте точное название AI-Photo при переименовании в Outlook.")
        if nested:
            raise Stop("MAIL_NESTED — AI-Photo внутри другой папки. Нужна папка в корне ящика или под Inbox.")
        if unparsed:
            raise Stop(f"MAIL_LIST_PARTIAL — распознано папок — {parsed}, не разобрано строк — {unparsed}. Наличие AI-Photo не подтверждено.")
        raise Stop(f"MAIL_FOLDER_MISSING — IMAP вернул папок — {parsed}. Среди них нет AI-Photo. Проверьте папку в веб-почте этого ящика.")
    raw, blocked = next(iter(matches.items()))
    if blocked:
        raise Stop("MAIL_NOT_SELECTABLE — сервер показывает AI-Photo как папку без доступа к письмам.")
    return raw


def quoted_folder(raw):
    return b'"' + raw.replace(b'\\', b'\\\\').replace(b'"', b'\\"') + b'"'


def open_folder(client):
    raw = discover_folder(client)
    status, counts = client.select(quoted_folder(raw), readonly=True)
    if status != "OK":
        raise Stop("MAIL_OPEN_FAILED — папка AI-Photo найдена, но сервер отклонил открытие для чтения.")
    _, validity = client.response("UIDVALIDITY")
    if not validity or not validity[0] or not validity[0].isdigit():
        raise Stop("Сервер не подтвердил идентификатор папки.")
    count = int(counts[0]) if counts and counts[0] and counts[0].isdigit() else "?"
    print(f"MAIL_FOLDER_OK — AI-Photo доступна только для чтения в этом сеансе. Писем в папке — {count}.", flush=True)
    return raw.decode("utf-8"), int(validity[0])


def mail_size(client, uid, images_only=False):
    request = "(UID RFC822.SIZE BODYSTRUCTURE)" if images_only else "(UID RFC822.SIZE)"
    status, meta = client.uid("FETCH", str(uid), request)
    return parse_size(status, meta, uid, images_only)


def parse_size(status, meta, uid, images_only):
    if images_only:
        meta = [piece for item in meta for piece in (item if isinstance(item, tuple) else (item,))]
    fields = b" ".join(d for d in meta if isinstance(d, bytes))
    size = re.search(rb"\bRFC822\.SIZE (\d+)\b", fields, re.I)
    if status != "OK" or not size or not re.search(rb"\bUID %d\b" % uid, fields, re.I):
        raise Stop("Не удалось проверить размер письма. Повторите запуск.")
    if images_only:
        if not re.search(rb'\bBODYSTRUCTURE\s+\(', fields, re.I):
            raise Stop("MAIL_STRUCTURE — сервер не вернул структуру вложений.")
        if not re.search(rb'\(\s*"IMAGE"\s+"(?:P?JPEG|JPG|PNG|WEBP|BMP|X-MS-BMP)"', fields, re.I):
            if not (re.search(rb'\(\s*"APPLICATION"\s+"OCTET-STREAM"', fields, re.I)
                    and re.search(rb'\.(?:jpe?g|png|webp|bmp)(?:"|\s|\))', fields, re.I)):
                return None
    return int(size[1])


def image_headers(client, uids):
    """Fetch metadata in bounded groups, keeping cursor order and PEEK downloads."""
    for start in range(0, len(uids), 12):
        if shutdown.is_set():
            raise KeyboardInterrupt
        group = uids[start:start + 12]
        if len(group) == 1:
            yield group[0], mail_size(client, group[0], images_only=True)
            continue
        found = {}
        try:
            status, rows = client.uid("FETCH", ",".join(map(str, group)),
                                      "(UID RFC822.SIZE BODYSTRUCTURE)")
        except imaplib.IMAP4.abort:
            raise
        except imaplib.IMAP4.error:
            status, rows = "BAD", []
        if status == "OK":
            for row in rows:
                # A literal may split one message across several rows. Fall back
                # to individual metadata reads rather than mixing their parts.
                if not isinstance(row, bytes):
                    found.clear()
                    break
                match = re.search(rb"\bUID (\d+)\b", row, re.I)
                if not match:
                    continue
                uid = int(match[1])
                if uid in group:
                    try:
                        found[uid] = parse_size(status, [row], uid, True)
                    except Stop:
                        found.pop(uid, None)
        for uid in group:
            yield uid, found[uid] if uid in found else mail_size(client, uid, images_only=True)


def fetch_one(client, uid, length=None):
    if length is None:
        length = mail_size(client, uid)
    if not 0 < length <= LIMIT:
        return None
    status, data = client.uid("FETCH", str(uid), f"(UID BODY.PEEK[]<0.{length}>)")
    literals = [item for item in data if isinstance(item, tuple)]
    if status != "OK" or len(literals) != 1 or len(literals[0][1]) != length:
        raise Stop("Письмо пришло не полностью. Курсор не сдвинут.")
    headers = b" ".join(item[0] if isinstance(item, tuple) else item for item in data if item)
    if not re.search(rb"\bUID %d\b" % uid, headers, re.I):
        raise Stop("Сервер вернул другой идентификатор. Письмо пропущено без обработки.")
    return literals[0][1]


def read_cursor(path, folder, validity):
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text(encoding="ascii"))
        if state["folder"] == folder and state["validity"] == validity:
            value = state["last"]
            if type(value) is int and value >= 0:
                return value
    except (ValueError, KeyError, TypeError):
        pass
    raise Stop("MAIL_CURSOR — изменилась папка или отметка импорта. Проверьте состояние перед повторной загрузкой.")


def save_cursor(path, folder, validity, uid):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(dict(folder=folder, validity=validity, last=uid)), encoding="ascii")
    os.replace(temp, path)


def three_months_ago(today):
    year, month = divmod(today.year * 12 + today.month - 4, 12)
    month += 1
    return date(year, month, min(today.day, calendar.monthrange(year, month)[1]))


def imap_day(day):
    month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()[day.month - 1]
    return f"{day.day:02d}-{month}-{day.year}"


def search_since(client, since, last=0):
    criteria = ["UNDELETED", "SINCE", imap_day(since)]
    if last:
        criteria.extend(["UID", f"{last + 1}:*"])
    status, response = client.uid("SEARCH", None, *criteria)
    if status != "OK" or not response or not isinstance(response[0], bytes):
        raise Stop("MAIL_SEARCH — сервер не вернул список писем за три месяца.")
    return sorted({int(x) for x in response[0].split() if x.isdigit() and int(x) > last})


def fingerprint(raw):
    # Keep only a temporary hash. Never print headers or put them in the cursor.
    headers = raw.split(b"\r\n\r\n", 1)[0].split(b"\n\n", 1)[0]
    match = re.search(rb"(?im)^message-id:[ \t]*([^\r\n]+)", re.sub(rb"\r?\n[ \t]+", b" ", headers))
    if match and match[1].strip():
        return hashlib.sha256(match[1].strip()).digest()
    return None


def target_ids(client, since):
    uids = search_since(client, since)
    keys = set()
    for i in range(0, len(uids), 25):
        batch = uids[i:i+25]
        status, rows = client.uid("FETCH", ",".join(map(str, batch)),
                                  "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])")
        blobs = [row[1] for row in rows if isinstance(row, tuple)]
        if status != "OK" or len(blobs) != len(batch):
            raise Stop("MAIL_INDEX — не удалось проверить копии в AI-Photo.")
        keys.update(key for key in map(fingerprint, blobs) if key)
    return keys


def start_inbox(client, since, copy):
    destination, keys = None, set()
    if copy:
        folder, _ = open_folder(client)
        destination = quoted_folder(folder.encode("utf-8"))
        keys = target_ids(client, since)
    status, _ = client.select("INBOX", readonly=True)
    if status != "OK":
        raise Stop("MAIL_INBOX_DENIED — не удалось открыть Входящие для чтения.")
    _, validity = client.response("UIDVALIDITY")
    if not validity or not validity[0] or not validity[0].isdigit():
        raise Stop("MAIL_INBOX_ID — сервер не подтвердил идентификатор Входящих.")
    return int(validity[0]), destination, keys


def scan_inbox(client, cursor, submit, session, since, preview=False):
    validity, destination, keys = session
    last = 0 if preview else read_cursor(cursor, "INBOX", validity) or 0
    pending = search_since(client, since, last)
    if not pending:
        if preview or not last:
            print("MAIL_IDLE — за выбранный период новых писем нет.")
        return
    print(f"MAIL_SCAN — с {since:%d.%m.%Y}, писем для проверки — {len(pending)}.", flush=True)
    total = photos = copied = large = 0
    for index, (uid, length) in enumerate(image_headers(client, pending), 1):
        if shutdown.is_set():
            raise KeyboardInterrupt
        if length is not None:
            total += 1
            if not 0 < length <= LIMIT:
                large += 1
            elif not preview:
                print(f"[{index}/{len(pending)}] Загрузка письма с изображениями — {length / 1048576:.1f} МиБ.", flush=True)
                started = time.monotonic()
                raw = fetch_one(client, uid, length)
                loaded = time.monotonic()
                key = fingerprint(raw) if destination else None
                result = submit(raw)
                del raw
                if result == "waiting":
                    print("MAIL_WAIT — очередь заполнена. Продолжение с этого письма при следующей проверке.")
                    return
                if result not in ("ready", "known", "skipped"):
                    raise Stop("MAIL_AGENT — нет подтверждения обработки.")
                print(f"MAIL_{result.upper()} — загрузка {loaded-started:.1f} с, обработка {time.monotonic()-loaded:.1f} с.", flush=True)
                if result != "skipped":
                    photos += 1
                    if destination and key is None:
                        print("MAIL_NO_ID — нет Message-ID. Снимки обработаны локально, копирование пропущено.")
                    elif destination and key not in keys:
                        status, _ = client.uid("COPY", str(uid), destination)
                        if status != "OK":
                            raise Stop("MAIL_COPY_FAILED — сервер отклонил копирование. Проверьте место в ящике и права.")
                        keys.add(key)
                        copied += 1
        if not preview:
            save_cursor(cursor, "INBOX", validity, uid)
            if not sys.stdout.isatty():
                print(f"MAIL_PROGRESS {index} {len(pending)} {photos} {copied}", flush=True)
    print(f"MAIL_SUMMARY — с изображениями по структуре {total}, более 40 МиБ {large}.", flush=True)
    if not preview:
        print(f"Писем с подходящими фото {photos}, новых копий в AI-Photo {copied}.", flush=True)


def scan(client, cursor, submit, watch=False, *, latest=1):
    if not 1 <= latest <= 10 or (watch and latest != 1):
        raise Stop("Для разового импорта выберите от 1 до 10 писем.")
    folder, validity = open_folder(client)
    last = read_cursor(cursor, folder, validity) if watch else None
    query = ("ALL",) if last is None else ("UID", f"{last + 1}:*")
    status, response = client.uid("SEARCH", None, *query)
    if status != "OK" or not response or not isinstance(response[0], bytes):
        raise Stop("Не удалось получить список писем в AI-Photo.")
    uids = sorted({int(x) for x in response[0].split() if x.isdigit() and int(x) > (last or 0)})
    pending = uids[-latest:] if last is None else uids[:10]

    if not pending:
        if last is None:
            save_cursor(cursor, folder, validity, 0)
            print("MAIL_EMPTY — подключение работает. Скопируйте письмо с фото в AI-Photo.")
        else:
            print("MAIL_IDLE — новых писем нет.")
        return
    for index, uid in enumerate(pending, 1):
        if len(pending) > 1 or latest > 1:
            print(f"Письмо {index} из {len(pending)}", flush=True)
        raw = fetch_one(client, uid)
        result = "oversize" if raw is None else submit(raw)
        del raw
        if result == "waiting":
            print("MAIL_WAIT — очередь заполнена. Освободите место в фотобанке и повторите проверку.")
            return
        messages = {
            "ready": "MAIL_READY — фотографии переданы в очередь фотобанка.",
            "known": "MAIL_KNOWN — это письмо уже обработано.",
            "skipped": "MAIL_SKIPPED — подходящих вложений нет. Проверьте формат и размер фотографий.",
            "oversize": "MAIL_TOO_LARGE — письмо превышает лимит 40 МиБ.",
        }
        if result not in messages:
            raise Stop("Нет подтверждения обработки.")
        save_cursor(cursor, folder, validity, uid)
        print(messages[result], flush=True)


def match_history(client, args, validity, since):
    checkpoint = args.cursor.with_name("history-v1.json")
    previous = read_cursor(checkpoint, "INBOX", validity)
    if previous == 0:
        return
    boundary = max(read_cursor(args.cursor.with_name(name), "INBOX", validity) or 0
                   for name in ("inbox-copy.json", "inbox-read.json"))
    if boundary:
        pending = [uid for uid in search_since(client, since, previous or 0) if uid <= boundary]
        for index, uid in enumerate(pending, 1):
            if shutdown.is_set():
                raise KeyboardInterrupt
            print(f"MAIL_HISTORY — сверка старых писем {index} из {len(pending)}.", flush=True)
            size = mail_size(client, uid, images_only=True)
            if size and size <= LIMIT:
                data = fetch_one(client, uid, size)
                deliver(data, args.docker, args.agent, history=True)
                del data
            save_cursor(checkpoint, "INBOX", validity, uid)
    save_cursor(checkpoint, "INBOX", validity, 0)
    print("MAIL_HISTORY_OK — сверка завершена.", flush=True)


def check(password, args):
    context = ssl.create_default_context()
    with imaplib.IMAP4_SSL(HOST, 993, ssl_context=context, timeout=35) as client:
        try:
            client.login(ACCOUNT, password)
        except imaplib.IMAP4.abort:
            raise
        except imaplib.IMAP4.error:
            raise Stop("MAIL_AUTH — вход отклонён. Проверьте пароль ящика и доступ IMAP.") from None
        def submit(raw):
            if getattr(args, "submit", None):
                return args.submit(raw)
            return deliver(raw, args.docker, args.agent)

        if getattr(args, "inbox_photos", False):
            since = three_months_ago(date.today())
            session = start_inbox(client, since, args.copy_to_ai_photo)
            if getattr(args, "history", False):
                match_history(client, args, session[0], since)
            cursor = None if args.diagnose else args.cursor.with_name(
                "inbox-copy.json" if args.copy_to_ai_photo else "inbox-read.json")
            while True:
                scan_inbox(client, cursor, submit, session, since, args.diagnose)
                if not args.watch:
                    return
                if getattr(args, "panel", False):
                    print("MAIL_POLL", flush=True)
                wait_for_poll(args, getattr(args, "inbox_poll_seconds", POLL_SECONDS))
                since = three_months_ago(date.today())
        if args.diagnose:
            open_folder(client)
            return
        while True:
            scan(client, args.cursor, submit, args.watch, latest=args.last)
            if not args.watch:
                return
            time.sleep(POLL_SECONDS)


def main():
    if not ACCOUNT:
        raise SystemExit("Set PHOTO_MAIL_ACCOUNT")
    parser = argparse.ArgumentParser()
    parser.add_argument("--agent")
    parser.add_argument("--panel", action="store_true")
    parser.add_argument("--history", action="store_true")
    parser.add_argument("--docker")
    parser.add_argument("--cursor", type=Path)
    parser.add_argument("--inbox-photos", action="store_true")
    parser.add_argument("--copy-to-ai-photo", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--watch", action="store_true")
    modes.add_argument("--diagnose", action="store_true")
    modes.add_argument("--last", type=int, choices=range(1, 11))
    args = parser.parse_args()
    if args.copy_to_ai_photo and (args.diagnose or not args.inbox_photos):
        raise Stop("Копирование доступно только с -InboxPhotos без -Diagnose.")
    if args.inbox_photos and args.last is not None:
        raise Stop("Параметр -Last применяется только для AI-Photo.")
    args.last = args.last or 1
    if not args.diagnose and not (args.docker and args.agent and args.cursor):
        raise Stop("Запустите импорт через Start-Mail.ps1.")
    if args.history and not args.panel:
        raise Stop("MAIL_HISTORY — сверка доступна только в панели.")
    if args.panel and (not args.inbox_photos or not args.watch or sys.stdin.isatty()):
        raise Stop("MAIL_PANEL — требуется запуск из панели.")
    if not args.panel and (not sys.stdin.isatty() or not sys.stderr.isatty()):
        raise Stop("Откройте обычное окно PowerShell. Нужен скрытый ввод пароля.")
    watch_lock = acquire_watch_lock(args.cursor) if args.watch else None
    print(f"{ACCOUNT} · {HOST}:993 · TLS · " + ("Входящие" if args.inbox_photos else "AI-Photo"))
    if args.inbox_photos:
        print(f"Все отправители с {three_months_ago(date.today()):%d.%m.%Y}. Только папка Входящие.")
    if args.copy_to_ai_photo:
        print("Письма с подходящими фото будут целиком скопированы в AI-Photo. Оригиналы останутся во Входящих.")
    else:
        print("Почта открывается только для чтения.")
    print("Вложения обрабатываются локально. Ctrl+C для остановки.")
    if args.diagnose:
        print("Проверка структуры писем без загрузки содержимого." if args.inbox_photos else "Проверка папки без загрузки писем.")
    elif args.watch:
        print(f"Проверка каждые {POLL_SECONDS} секунд после завершения обработки.")
    elif args.inbox_photos:
        print("Разовый импорт подходящих писем с продолжением от сохранённой отметки.")
    else:
        print(f"Разовый импорт из AI-Photo. Лимит последних писем — {args.last}.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    if args.panel:
        password = sys.stdin.buffer.readline(8192).decode("utf-8").rstrip("\r\n")
        threading.Thread(target=listen_for_stop, daemon=True).start()
    else:
        password = getpass.getpass("Пароль почтового ящика (ввод скрыт): ")
    if not password or "\r" in password or "\n" in password:
        raise Stop("Пароль не введён или содержит перенос строки.")
    while True:
        try:
            check(password, args)
        except ssl.SSLCertVerificationError:
            raise Stop("Ошибка проверки сертификата IMAP. Подключение остановлено.") from None
        except (imaplib.IMAP4.abort, ConnectionError, TimeoutError):
            if not args.watch:
                raise Stop("MAIL_NETWORK — прервано соединение с сервером.") from None
            print("MAIL_NETWORK — соединение прервано. Повтор через минуту.")
            wait_for_poll(args, 60)
        else:
            break


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nMAIL_STOPPED")
    except Stop as exc:
        print(str(exc))
        sys.exit(1)
    except Exception:
        print("MAIL_ERROR — проверьте доступность IMAP, Docker и локальной папки проекта.")
        sys.exit(1)
