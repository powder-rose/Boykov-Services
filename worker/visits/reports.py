from hashlib import sha256
from pathlib import Path
from zoneinfo import ZoneInfo

from .archive import ReportArchive
from .model import MONTHS, read_registry
from .word import render_word_report

MOSCOW = ZoneInfo('Europe/Moscow')
TEMPLATE = Path(__file__).parent / 'assets' / 'report_template.docx'
DOCX_LAYOUT = 'a4-v3'
DAILY_DOCX_LAYOUT = 'a4-v4'


def visit_archive(data_dir, spreadsheet_id):
    source_key = sha256(spreadsheet_id.strip().encode()).hexdigest()[:16]
    return ReportArchive(Path(data_dir) / 'technical-visits' / f'registry-{source_key}')


def capture_google(archive, rows, fills, month, captured):
    captured_at = captured.isoformat(timespec='seconds')
    report = read_registry(rows, fills, MONTHS[month - 1], captured.year, captured_at,
                           require_service_status=True)
    return archive.capture(report, source_kind='google', captured_at=captured_at)


def snapshot_docx(archive, snapshot_id):
    kind = f'daily-{DAILY_DOCX_LAYOUT}'
    path = archive.existing_report(snapshot_id, kind)
    if path is not None:
        return path
    info = archive.info(snapshot_id)
    original_path = archive.report_path(snapshot_id)
    path = original_path.parent / DAILY_DOCX_LAYOUT / original_path.name
    render_word_report(archive.load(snapshot_id), path, TEMPLATE, as_of=info.captured_at)
    return archive.register_report(snapshot_id, path, kind)
