"""Manual-only persistent archive and genuine registry-history comparisons.

No background scheduling, no SMTP, no Outlook sending.  Different EXE versions
under the same Windows user share this SQLite database and report directory.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
from contextlib import contextmanager

from .model import ACTIVE_STATUSES, COMPLETED_STATUSES, MonthlyReport, Site, counts, normalize_city, MONTHS


def default_archive_root() -> Path:
    return Path.home() / 'Documents' / 'ТО Навигатор' / 'Отчёты'


def identity(site: Site) -> tuple[str, str, str]:
    """Codes are NOT sufficient: the registry has distinct objects with same code."""
    return (site.code.strip().casefold(), ' '.join(site.title.split()).casefold(),
            ' '.join(site.address.split()).casefold())


@dataclass(frozen=True)
class SnapshotInfo:
    id: int
    captured_at: str
    month: str
    year: int
    planned: int
    pending: int
    sent: int
    paused: int
    closed: int
    unknown: int
    fingerprint: str
    source_kind: str
    without_report: int = 0

    @property
    def completed(self):
        return self.sent + self.without_report


@dataclass(frozen=True)
class Comparison:
    earlier: SnapshotInfo
    later: SnapshotInfo
    started_pending: int
    ended_pending: int
    started_sent: int
    ended_sent: int
    new_scheduled: int
    no_longer_scheduled: int
    became_sent: int
    became_pending: int
    became_paused: int
    resumed: int
    changed_electrician: int
    changed_city: int
    became_completed: int
    reports_finished: int

    @property
    def text(self) -> str:
        a = datetime.fromisoformat(self.earlier.captured_at).strftime('%d.%m.%Y %H:%M')
        b = datetime.fromisoformat(self.later.captured_at).strftime('%d.%m.%Y %H:%M')
        return (f'ТО: {self.later.month} {self.later.year}\n'
                f'Снимок 1: {a}; снимок 2: {b}\n'
                f'Не объехали: {self.started_pending} → {self.ended_pending} '
                f'({self.ended_pending - self.started_pending:+d})\n'
                f'Объехали: {self.earlier.completed} → {self.later.completed} '
                f'({self.later.completed - self.earlier.completed:+d})\n'
                f'Из них без отчёта: {self.earlier.without_report} → {self.later.without_report}\n'
                f'Объехали из ожидавших выезда: {self.became_completed}; '
                f'вернулись к ожиданию выезда: {self.became_pending}\n'
                f'Отчётов по ранее выполненным выездам: {self.reports_finished}\n'
                f'Новых в плане: {self.new_scheduled}; выбыли из плана: {self.no_longer_scheduled}\n'
                f'Перешли на паузу: {self.became_paused}; вернулись с паузы: {self.resumed}\n'
                f'Изменено закрепление электрика: {self.changed_electrician}; '
                f'территория: {self.changed_city}\n'
                'Изменения обнаружены между снимками, фактические даты объездов не установлены.')


class ReportArchive:
    def __init__(self, root: str | Path | None = None):
        self.root = Path(root) if root else default_archive_root()
        self.root.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / 'history.sqlite3'
        with self._connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    captured_at TEXT NOT NULL,
                    capture_day TEXT NOT NULL,
                    month TEXT NOT NULL,
                    year INTEGER NOT NULL,
                    fingerprint TEXT NOT NULL,
                    source_kind TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    UNIQUE(capture_day,month,year,fingerprint)
                );
                CREATE INDEX IF NOT EXISTS snapshots_period ON snapshots(year,month,captured_at);
                CREATE TABLE IF NOT EXISTS reports (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    snapshot_id INTEGER NOT NULL REFERENCES snapshots(id),
                    kind TEXT NOT NULL,
                    path TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(snapshot_id,kind)
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_time TEXT NOT NULL,
                    level TEXT NOT NULL,
                    action TEXT NOT NULL,
                    details TEXT NOT NULL
                );
            ''')

    @contextmanager
    def _connect(self):
        db = sqlite3.connect(str(self.db_path), timeout=20)
        try:
            db.execute('PRAGMA busy_timeout=20000')
            db.execute('PRAGMA foreign_keys=ON')
            with db:
                yield db
        finally:
            db.close()

    def log(self, action: str, details: str = '', level: str = 'INFO') -> None:
        with self._connect() as db:
            db.execute('INSERT INTO events (event_time,level,action,details) VALUES (?,?,?,?)',
                       (datetime.now().astimezone().isoformat(timespec='seconds'),
                        level, action, str(details)[:5000]))

    @staticmethod
    def _payload(report: MonthlyReport) -> dict:
        return {'month': report.month, 'year': report.year, 'sheet': report.sheet,
                'source': report.source, 'modified': report.modified,
                'duplicates': list(report.duplicates), 'warnings': list(report.warnings),
                'sites': [asdict(s) for s in report.sites]}

    @staticmethod
    def _fingerprint(report: MonthlyReport) -> str:
        # Hash semantic fields, not file path, row order, or download timestamp.
        records = sorted((identity(s) + (s.status, normalize_city(s.city),
                          s.electrician.strip().casefold(), s.comment.strip().casefold()))
                         for s in report.sites)
        encoded = json.dumps([report.month, report.year, records], ensure_ascii=False,
                             separators=(',', ':')).encode('utf-8')
        return sha256(encoded).hexdigest()

    def capture(self, report: MonthlyReport, *, source_kind: str = 'automatic', captured_at: str | None = None) -> SnapshotInfo:
        now = captured_at or datetime.now().astimezone().isoformat(timespec='seconds')
        day = now[:10]
        digest = self._fingerprint(report)
        payload = json.dumps(self._payload(report), ensure_ascii=False, separators=(',', ':'))
        with self._connect() as db:
            db.execute('INSERT OR IGNORE INTO snapshots '
                       '(captured_at,capture_day,month,year,fingerprint,source_kind,payload) '
                       'VALUES (?,?,?,?,?,?,?)',
                       (now, day, report.month, report.year, digest, source_kind, payload))
            row = db.execute('SELECT id FROM snapshots WHERE '
                             'capture_day=? AND month=? AND year=? AND fingerprint=?',
                             (day, report.month, report.year, digest)).fetchone()
        info = self.info(row[0])
        self.log('СНИМОК', f'{info.month} {info.year}, id={info.id}, {source_kind}, '
                 f'план {info.planned}, необъезженных {info.pending}')
        return info

    def info(self, snapshot_id: int) -> SnapshotInfo:
        with self._connect() as db:
            row = db.execute('SELECT id,captured_at,month,year,fingerprint,source_kind,payload '
                             'FROM snapshots WHERE id=?', (snapshot_id,)).fetchone()
        if row is None: raise KeyError('Снимок не найден.')
        data = json.loads(row[6])
        totals = counts(Site(**s) for s in data['sites'])
        return SnapshotInfo(row[0],row[1],row[2],row[3],totals.planned,totals.pending,
                            totals.sent,totals.paused,totals.closed,totals.unknown,row[4],row[5],totals.without_report)

    def load(self, snapshot_id: int) -> MonthlyReport:
        with self._connect() as db:
            row = db.execute('SELECT payload FROM snapshots WHERE id=?', (snapshot_id,)).fetchone()
        if row is None:raise KeyError('Снимок не найден.')
        obj = json.loads(row[0])
        return MonthlyReport(obj['month'], obj['year'], obj['sheet'], obj['source'], obj['modified'],
                             tuple(Site(**s) for s in obj['sites']), tuple(obj['duplicates']),tuple(obj['warnings']))

    def snapshots(self, month: str | None = None, year: int | None = None,
                  limit: int = 500) -> list[SnapshotInfo]:
        query = 'SELECT id FROM snapshots WHERE 1=1'
        args = []
        if month is not None:query += ' AND month=?'; args.append(month)
        if year is not None:query += ' AND year=?'; args.append(year)
        query += ' ORDER BY captured_at DESC,id DESC LIMIT ?'; args.append(limit)
        with self._connect() as db:
            ids = [r[0] for r in db.execute(query,args)]
        return [self.info(i) for i in ids]

    def nearest_pair(self, month: str, year: int, days: int):
        if days < 1:raise ValueError('Период должен быть положительным.')
        rows = list(reversed(self.snapshots(month,year,10000)))
        if len(rows) < 2:raise ValueError('Для сравнения нужны минимум два разных снимка.')
        latest = rows[-1]
        boundary = datetime.fromisoformat(latest.captured_at) - timedelta(days=days)
        # No fabricated baseline: only pick an actual snapshot on or before window start.
        earlier = [s for s in rows[:-1] if datetime.fromisoformat(s.captured_at) <= boundary]
        if not earlier:
            raise ValueError(f'Для сравнения за {days} дней нет снимка на начало периода. '
                             'Сохраняйте данные при обновлении, и история накопится.')
        return earlier[-1], latest

    def compare(self, first: int, second: int) -> Comparison:
        a,b = self.info(first), self.info(second)
        if (a.year,a.month)!=(b.year,b.month):
            raise ValueError('Для сравнения выберите один месяц и год ТО.')
        if (a.captured_at,a.id) > (b.captured_at,b.id):a,b=b,a
        if a.id==b.id:raise ValueError('Выберите два разных снимка.')
        sa={identity(s):s for s in self.load(a.id).sites}
        sb={identity(s):s for s in self.load(b.id).sites}
        matched=set(sa)&set(sb)
        return Comparison(a,b,a.pending,b.pending,a.sent,b.sent,
                          len(set(sb)-set(sa)),len(set(sa)-set(sb)),
                          sum(sa[k].status=='pending' and sb[k].status=='sent' for k in matched),
                          sum(sa[k].status in COMPLETED_STATUSES and sb[k].status=='pending' for k in matched),
                          sum(sa[k].status!='paused' and sb[k].status=='paused' for k in matched),
                          sum(sa[k].status=='paused' and sb[k].status in ACTIVE_STATUSES for k in matched),
                          sum(sa[k].electrician!=sb[k].electrician for k in matched),
                          sum(normalize_city(sa[k].city)!=normalize_city(sb[k].city) for k in matched),
                          sum(sa[k].status=='pending' and sb[k].status in COMPLETED_STATUSES for k in matched),
                          sum(sa[k].status=='without_report' and sb[k].status=='sent' for k in matched))

    def report_path(self, snapshot_id: int, kind: str = 'daily') -> Path:
        s = self.info(snapshot_id)
        date = datetime.fromisoformat(s.captured_at)
        folder = self.root / str(s.year) / f'{MONTHS.index(s.month)+1:02d}-{s.month.lower()}'
        folder.mkdir(parents=True, exist_ok=True)
        return folder / f'ТО {s.month.lower()} {s.year} — на {date:%d.%m.%Y_%H-%M-%S} — {s.fingerprint[:8]}.docx'

    def existing_report(self, snapshot_id: int, kind: str = 'daily') -> Path | None:
        with self._connect() as db:
            row = db.execute('SELECT path FROM reports WHERE snapshot_id=? AND kind=?',
                             (snapshot_id,kind)).fetchone()
        return Path(row[0]) if row and Path(row[0]).is_file() else None

    def register_report(self, snapshot_id: int, path: str | Path, kind: str = 'daily') -> Path:
        output = Path(path).resolve()
        with self._connect() as db:
            db.execute('INSERT OR REPLACE INTO reports '
                       '(snapshot_id,kind,path,created_at) VALUES (?,?,?,?)',
                       (snapshot_id,kind,str(output),datetime.now().astimezone().isoformat(timespec='seconds')))
        self.log('WORD', f'Снимок {snapshot_id}: {output}')
        return output

    def reports(self, limit=300) -> list[tuple]:
        with self._connect() as db:
            return db.execute('SELECT reports.id,reports.path,reports.created_at, '
                              'snapshots.month,snapshots.year,snapshots.id FROM reports '
                              'JOIN snapshots ON snapshots.id=reports.snapshot_id '
                              'ORDER BY reports.created_at DESC LIMIT ?', (limit,)).fetchall()

    def events(self, limit=300) -> list[tuple]:
        with self._connect() as db:
            return db.execute('SELECT event_time,level,action,details FROM events '
                              'ORDER BY id DESC LIMIT ?', (limit,)).fetchall()
