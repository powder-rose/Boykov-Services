from dataclasses import asdict
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from threading import Lock
from zoneinfo import ZoneInfo

from fastapi import HTTPException, Query, UploadFile, File, Form
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .archive import ReportArchive
from .model import MONTHS, counts, normalize_city, read_registry
from .word import render_word_report
from .history_word import render_comparison
from .xlsx import read_xlsx

MOSCOW = ZoneInfo('Europe/Moscow')
TEMPLATE = Path(__file__).parent / 'assets' / 'report_template.docx'
DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
DOCX_LAYOUT = 'a4-v2'


class CaptureRequest(BaseModel):
    month: int = Field(ge=1, le=12)
    year: int = Field(ge=2000, le=2100)
    capturedAt: datetime
    rows: list[list[str]] = Field(max_length=25000)
    fills: list[list[str]] = Field(max_length=25000)


def total_payload(total):
    return {**asdict(total), 'completed': total.completed, 'completion': round(total.completion, 1)}


def snapshot_payload(info):
    data = asdict(info)
    data['completed'] = info.completed
    data['monthNumber'] = MONTHS.index(info.month)+1
    return data


def register_visit_routes(app, data_dir, spreadsheet_id=''):
    source_key = sha256(spreadsheet_id.strip().encode()).hexdigest()[:16]
    archive = ReportArchive(Path(data_dir) / 'technical-visits' / f'registry-{source_key}')
    lock = Lock()

    def report_data(snapshot_id):
        try:
            info = archive.info(snapshot_id)
            report = archive.load(snapshot_id)
        except KeyError:
            raise HTTPException(404, 'Снимок не найден.')
        return {'snapshot': snapshot_payload(info), 'totals': total_payload(report.totals),
                'cities': [{'name': name, **total_payload(counts(sites)),
                            'related': sorted({s.electrician for s in sites}, key=str.casefold)}
                           for name, sites in report.by_city()],
                'electricians': [{'name': name, **total_payload(counts(sites)),
                                  'related': sorted({normalize_city(s.city) for s in sites}, key=str.casefold)}
                                 for name, sites in report.by_electrician()],
                'warnings': list(report.warnings), 'duplicates': list(report.duplicates)}

    @app.post('/visits/capture')
    def capture(data: CaptureRequest):
        if data.capturedAt.tzinfo is None:
            raise HTTPException(400, 'Время реестра указано без часового пояса.')
        captured = data.capturedAt.astimezone(MOSCOW)
        if captured.year != data.year:
            raise HTTPException(409, 'Для этого года используйте архив: текущий реестр нельзя выдавать за прошлый год.')
        try:
            report = read_registry(data.rows, data.fills, MONTHS[data.month-1], data.year, captured.isoformat())
            with lock:
                info = archive.capture(report, source_kind='google', captured_at=captured.isoformat(timespec='seconds'))
            return {**report_data(info.id), 'sourceAt': captured.isoformat(timespec='seconds')}
        except ValueError as error:
            raise HTTPException(422, str(error))

    @app.post('/visits/upload')
    def upload(month: int = Form(ge=1, le=12), year: int = Form(ge=2000, le=2100), file: UploadFile = File(...)):
        if not file.filename or not file.filename.lower().endswith('.xlsx') or file.size is None or file.size > 20_000_000:
            raise HTTPException(422, 'Выберите файл XLSX до 20 МБ.')
        captured = datetime.now(MOSCOW).isoformat(timespec='seconds')
        try:
            report = read_xlsx(file.file, file.filename, MONTHS[month-1], year, captured)
            with lock:
                info = archive.capture(report, source_kind='manual-xlsx', captured_at=captured)
            return report_data(info.id)
        except ValueError as error:
            raise HTTPException(422, str(error))

    @app.get('/visits/history')
    def history(month: int = Query(ge=1, le=12), year: int = Query(ge=2000, le=2100)):
        return {'items': [snapshot_payload(info) for info in archive.snapshots(MONTHS[month-1], year, 100)]}

    @app.get('/visits/snapshots/{snapshot_id}')
    def details(snapshot_id: int):
        return report_data(snapshot_id)

    @app.get('/visits/snapshots/{snapshot_id}/docx')
    def docx(snapshot_id: int):
        try:
            with lock:
                info = archive.info(snapshot_id)
                kind = f'daily-{DOCX_LAYOUT}'
                path = archive.existing_report(snapshot_id, kind)
                if path is None:
                    previous_path = archive.report_path(snapshot_id)
                    path = previous_path.parent / DOCX_LAYOUT / previous_path.name
                    render_word_report(archive.load(snapshot_id), path, TEMPLATE, as_of=info.captured_at)
                    archive.register_report(snapshot_id, path, kind)
            return FileResponse(path, media_type=DOCX_TYPE, filename=path.name)
        except KeyError:
            raise HTTPException(404, 'Снимок не найден.')

    @app.get('/visits/compare')
    def comparison(first: int = Query(ge=1), last: int = Query(ge=1)):
        try:
            result = archive.compare(first, last)
            return {**asdict(result), 'text': result.text}
        except KeyError:
            raise HTTPException(404, 'Снимок не найден.')
        except ValueError as error:
            raise HTTPException(422, str(error))

    @app.get('/visits/compare/docx')
    def comparison_docx(first: int = Query(ge=1), last: int = Query(ge=1)):
        try:
            result = archive.compare(first, last)
            a, b = result.earlier.id, result.later.id
            path = archive.root / 'comparisons' / DOCX_LAYOUT / f'ТО — динамика {a}-{b}.docx'
            with lock:
                if not path.exists():
                    render_comparison(archive, a, b, path, TEMPLATE)
            return FileResponse(path, media_type=DOCX_TYPE, filename=path.name)
        except KeyError:
            raise HTTPException(404, 'Снимок не найден.')
        except ValueError as error:
            raise HTTPException(422, str(error))
