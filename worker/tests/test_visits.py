import io
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from fastapi import FastAPI
from fastapi.testclient import TestClient

from worker.visits.model import read_registry, normalize_city, status_from_comment
from worker.visits.reports import visit_archive
from worker.visits.routes import register_visit_routes


def grid():
    header = ['КОД','город','электрики','КОММЕНТАРИЙ','Объект','Адрес','Ноябрь']
    rows = [header,
            ['D1','Москва','Электрик 1','','Объект 1','Адрес 1','1'],
            ['D2','М. О. ПОДОЛЬСК','Электрик 2','','Объект 2','Адрес 2','1'],
            ['D3','Москва','Электрик 1','НА ПАУЗЕ','Объект 3','Адрес 3','1'],
            ['D4','Москва','Электрик 2','Не работаем','Объект 4','Адрес 4','1'],
            ['D5','Москва','Электрик 1','','Объект 5','Адрес 5','1'],
            ['D6','Москва','Электрик 1','','Объект 6','Адрес 6',''],
            ['D1','Москва','Электрик 1','','Объект 1','Адрес 1','1'],
            ['D1','Москва','Электрик 1','','Другой объект','Другой адрес','1']]
    colors = ['#ffffff','#92d050','#ffff00','#92d050','#92d050','#ffffff','#92d050','#92d050','#92d050']
    header.insert(-1, 'Статус обслуживания')
    for row in rows[1:]:
        row.insert(-1, 'В работе')
    fills = [['#ffffff']*7+[c] for c in colors]
    return rows, fills


def fixture_xlsx(rows=None, fills=None):
    if rows is None:
        rows, fills = grid()
    colors = {'#ffffff':0, '#92d050':1, '#ffff00':2}
    out = io.BytesIO()
    ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    with ZipFile(out,'w') as z:
        z.writestr('xl/workbook.xml', f'<workbook xmlns="{ns}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="СЭР ТО МСК РЕГИОНЫ" r:id="r1"/></sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>')
        z.writestr('xl/styles.xml',f'<styleSheet xmlns="{ns}"><fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF92D050"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills><cellXfs><xf fillId="0"/><xf fillId="1"/><xf fillId="2"/></cellXfs></styleSheet>')
        content = []
        for n, (row, fill) in enumerate(zip(rows,fills),1):
            cells = ''.join(f'<c r="{chr(65+i)}{n}" t="inlineStr" s="{colors[fill[i]]}"><is><t>{v}</t></is></c>' for i,v in enumerate(row))
            content.append(f'<row r="{n}" hidden="1">{cells}</row>')
        z.writestr('xl/worksheets/sheet1.xml',f'<worksheet xmlns="{ns}"><sheetData>{"".join(content)}</sheetData></worksheet>')
    return out.getvalue()


class VisitTests(unittest.TestCase):
    def assert_a4_tables(self, document):
        self.assertEqual(len(document.tables), 3)
        for section in document.sections:
            self.assertAlmostEqual(section.page_width.mm, 210, places=1)
            self.assertAlmostEqual(section.page_height.mm, 297, places=1)
            available = section.page_width - section.left_margin - section.right_margin
            for table in document.tables:
                self.assertFalse(table.autofit)
                self.assertLessEqual(sum(column.width for column in table.columns), available)
                for row in table.rows:
                    self.assertLessEqual(sum(cell.width for cell in row.cells), available)

    def test_exact_classification_and_grouping(self):
        rows, fills = grid()
        report = read_registry(rows,fills,'Ноябрь',2026,'2026-11-23T09:26:00+03:00')
        t = report.totals
        self.assertEqual((t.planned,t.active,t.pending,t.sent,t.paused,t.closed,t.unknown),(6,4,2,1,1,1,1))
        self.assertEqual(t.completion,25)
        self.assertEqual(normalize_city('М. О. ПОДОЛЬСК'),'Московская область')
        self.assertIsNone(status_from_comment('НЕ НА ПАУЗЕ'))
        self.assertIsNone(status_from_comment('Закрытый город'))
        self.assertTrue(any('повторяется' in x for x in report.duplicates))
        with self.assertRaises(ValueError):
            read_registry(rows,fills,'Январь',2026,'2026-11-23T09:26:00+03:00')

    def test_linked_sheet_headers_and_comment_priority(self):
        rows = [
            ['Комментарии Ирины', 'КОММЕНТАРИИ', 'КОММЕНТАРИЙ ТЕХОТДЕЛ', 'КОД', 'Объект', 'Адрес', 'Город', 'Электрики', 'Сент.'],
            ['', 'Не работаем', 'НА ПАУЗЕ', 'D1', 'Объект 1', 'Адрес 1', 'Москва', 'Иванов', '1'],
            ['', 'Объект закрыт', '', 'D2', 'Объект 2', 'Адрес 2', 'Москва', 'Иванов', '1'],
            ['', '', '', 'D3', 'Объект 3', 'Адрес 3', 'Москва', 'Иванов', '1'],
        ]
        fills = [['#ffffff'] * 8 + [color] for color in ('#ffffff', '#4a86e8', '#92d050', '#ffff00')]
        report = read_registry(rows, fills, 'Сентябрь', 2026, '2026-09-10T09:00:00+03:00')
        self.assertEqual([site.status for site in report.sites], ['paused', 'closed', 'sent'])

    def test_shared_archive_and_docx(self):
        with tempfile.TemporaryDirectory() as directory:
            app = FastAPI()
            register_visit_routes(app,Path(directory))
            client = TestClient(app)
            rows,fills = grid()
            payload = dict(month=11,year=2026,rows=rows,fills=fills,capturedAt='2026-11-23T06:26:00Z')
            first = client.post('/visits/capture',json=payload)
            self.assertEqual(first.status_code,200,first.text)
            first = first.json()
            self.assertEqual(first['totals']['planned'],6)
            self.assertEqual(first['snapshot']['captured_at'],'2026-11-23T09:26:00+03:00')
            sid = first['snapshot']['id']
            new_app = FastAPI()
            register_visit_routes(new_app, Path(directory), 'another-spreadsheet')
            self.assertEqual(TestClient(new_app).get('/visits/history?month=11&year=2026').json(), {'items': []})
            self.assertEqual(client.post('/visits/capture',json=payload).json()['snapshot']['id'],sid)
            self.assertEqual(client.post('/visits/capture',json={**payload,'year':2025}).status_code,409)
            document = client.get(f'/visits/snapshots/{sid}/docx')
            self.assertEqual(document.status_code,200,document.text[:100] if document.status_code!=200 else '')
            content = Document(io.BytesIO(document.content))
            self.assert_a4_tables(content)
            self.assertEqual([row.cells[1].text for row in content.tables[0].rows[1:]],
                             ['6','2','1','1','0','1','1','1','4','25,0%'])
            self.assertEqual(client.get(f'/visits/snapshots/{sid}/docx').content,document.content)
            fills[1][-1] = fills[7][-1] = '#ffff00'
            second = client.post('/visits/capture',json={**payload,'capturedAt':'2026-11-24T06:26:00Z'}).json()['snapshot']['id']
            comparison = client.get(f'/visits/compare?first={sid}&last={second}').json()
            self.assertEqual(comparison['became_sent'],1)
            self.assertEqual(len(client.get('/visits/history?month=11&year=2026').json()['items']),2)
            comparison_doc = client.get(f'/visits/compare/docx?first={sid}&last={second}')
            self.assertEqual(comparison_doc.status_code,200)
            self.assert_a4_tables(Document(io.BytesIO(comparison_doc.content)))
            uploaded = client.post('/visits/upload',data={'month':'11','year':'2026'},files={'file':('registry.xlsx',fixture_xlsx())})
            self.assertEqual(uploaded.status_code,200,uploaded.text)
            self.assertEqual(uploaded.json()['totals']['planned'],6)
            self.assertEqual(uploaded.json()['snapshot']['source_kind'],'manual-xlsx')

    def test_priority_order_is_shared_by_site_and_word_reports(self):
        header = grid()[0][0]
        rows, fills = [header], [['#ffffff'] * len(header)]
        groups = [
            ('Тверь', 'Иванов', '#92d050', 7),
            ('Казань', 'Криминский Алексей', '#92d050', 4),
            ('Подольск', 'Криминский Никита', '#ffff00', 3),
            ('Химки', 'Петренко П. П.', '#ffff00', 2),
            ('Г. Королёв', 'Максим Мухлынин', '#92d050', 1),
            ('г.москва', 'Чудин', '#ffff00', 1),
            ('М. О. ПОДОЛЬСК', 'Жук', '#92d050', 1),
        ]
        for city, electrician, color, size in groups:
            for _ in range(size):
                number = len(rows)
                rows.append([f'D{number}', city, electrician, '', f'Объект {number}', '', 'В работе', '1'])
                fills.append(['#ffffff'] * (len(header) - 1) + [color])
        cities = ['Москва', 'Московская область', 'Подольск', 'Химки', 'Г. Королёв', 'Тверь', 'Казань']
        electricians = ['Жук', 'Максим Мухлынин', 'Криминский Никита', 'Петренко П. П.', 'Чудин',
                        'Иванов', 'Криминский Алексей']

        with tempfile.TemporaryDirectory() as directory:
            archive = visit_archive(directory, '')
            app = FastAPI()
            register_visit_routes(app, directory)
            client = TestClient(app)
            payload = dict(month=11, year=2026, rows=rows, fills=fills, capturedAt='2026-11-23T06:26:00Z')
            response = client.post('/visits/capture', json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            report = response.json()
            first = report['snapshot']['id']
            self.assertEqual([group['name'] for group in report['cities']], cities)
            self.assertEqual([group['name'] for group in report['electricians']], electricians)

            old_word = archive.report_path(first).with_name('legacy.docx')
            old_word.write_bytes(b'old daily export')
            archive.register_report(first, old_word, 'daily-a4-v3')
            document = client.get(f'/visits/snapshots/{first}/docx')

            second = client.post('/visits/capture', json={**payload, 'capturedAt': '2026-11-24T06:26:00Z'}).json()['snapshot']['id']
            old_comparison = archive.root / 'comparisons' / 'a4-v2' / f'ТО — динамика {first}-{second}.docx'
            old_comparison.parent.mkdir(parents=True)
            old_comparison.write_bytes(b'old comparison export')
            comparison = client.get(f'/visits/compare/docx?first={first}&last={second}')

            for response in (document, comparison):
                self.assertEqual(response.status_code, 200)
                tables = Document(io.BytesIO(response.content)).tables
                self.assertEqual([row.cells[0].text for row in tables[1].rows[1:-1]], cities)
                self.assertEqual([row.cells[0].text for row in tables[2].rows[1:-1]], electricians)

    def test_completed_visit_without_report(self):
        with tempfile.TemporaryDirectory() as directory:
            app = FastAPI()
            register_visit_routes(app, Path(directory))
            client = TestClient(app)
            rows, fills = grid()
            payload = dict(month=11, year=2026, rows=rows, fills=fills, capturedAt='2026-11-23T06:26:00Z')
            pending = client.post('/visits/capture', json=payload).json()['snapshot']['id']
            fills[1][-1] = fills[7][-1] = '#4A86E8'
            blue_result = client.post('/visits/capture', json=payload)
            self.assertEqual(blue_result.status_code, 200, blue_result.text)
            blue = blue_result.json()
            visited = blue['snapshot']['id']
            self.assertNotEqual(pending, visited)
            self.assertEqual(blue['snapshot']['completed'], 2)
            for key, value in {'completed': 2, 'sent': 1, 'without_report': 1, 'pending': 1,
                               'unknown': 1, 'active': 4, 'completion': 50}.items():
                self.assertEqual(blue['totals'][key], value, key)
            for key in ('cities', 'electricians'):
                self.assertEqual(sum(group['without_report'] for group in blue[key]), 1)
                self.assertEqual(sum(group['completed'] for group in blue[key]), 2)
            document = client.get(f'/visits/snapshots/{visited}/docx')
            self.assertEqual(document.status_code, 200)
            tables = Document(io.BytesIO(document.content)).tables
            self.assertEqual(tables[0].cell(5, 1).text, '1')
            self.assertEqual(tables[1].cell(0, 4).text, 'Без отчёта')
            self.assertEqual(tables[1].rows[-1].cells[4].text, '1')

            fills[1][-1] = fills[7][-1] = '#ffff00'
            yellow = client.post('/visits/capture', json=payload).json()
            reported = yellow['snapshot']['id']
            self.assertEqual(yellow['totals']['completed'], 2)
            self.assertEqual(yellow['totals']['without_report'], 0)
            self.assertEqual(yellow['totals']['completion'], 50)
            new_visit = client.get(f'/visits/compare?first={pending}&last={visited}').json()
            new_report = client.get(f'/visits/compare?first={visited}&last={reported}').json()
            self.assertEqual((new_visit['became_completed'], new_visit['reports_finished']), (1, 0))
            self.assertEqual((new_report['became_completed'], new_report['reports_finished']), (0, 1))

    def test_archive_filter_and_object_lists_from_google(self):
        rows, fills = grid()
        rows[0][-1] = 'Декабрь'
        archived = [
            ['D1', 'Другой город', 'Другой электрик', 'На паузе', 'Объект 1', 'Адрес 1', ' Архив ', '1'],
            ['D7', 'Москва', 'Электрик 1', '', 'Архивный объект', 'Архивный адрес', 'АРХИВ', '1'],
        ]
        rows.extend(archived)
        fills.extend([['#ffffff'] * 7 + ['#ffff00'] for _ in archived])
        with tempfile.TemporaryDirectory() as directory:
            app = FastAPI()
            register_visit_routes(app, Path(directory))
            client = TestClient(app)
            payload = dict(month=12, year=2026, rows=rows, fills=fills, capturedAt='2026-12-16T06:00:00Z')
            old_copy = {**payload, 'rows': [r[:6] + r[7:] for r in rows],
                        'fills': [r[:6] + r[7:] for r in fills]}
            rejected = client.post('/visits/capture', json=old_copy)
            self.assertEqual(rejected.status_code, 422)
            self.assertIn('Статус обслуживания', rejected.json()['detail'])

            captured = client.post('/visits/capture', json=payload)
            self.assertEqual(captured.status_code, 200, captured.text)
            report = captured.json()
            totals = report['totals']
            self.assertEqual(
                (totals['planned'], totals['sent'], totals['paused'], totals['closed'], totals['unknown']),
                (6, 1, 1, 1, 1),
            )
            self.assertEqual(len(report['duplicates']), 2)
            self.assertEqual(sum(city['planned'] for city in report['cities']), 4)
            sid = report['snapshot']['id']
            content = client.get(f'/visits/snapshots/{sid}/docx')
            self.assertEqual(content.status_code, 200)
            document = Document(io.BytesIO(content.content))
            self.assert_a4_tables(document)
            paragraphs = [p.text for p in document.paragraphs]
            appendix = paragraphs[paragraphs.index('4. Расшифровка по объектам') + 1:]
            self.assertEqual(appendix, [
                'На паузе в декабрьском плане (1)', 'D3 · Объект 3 · Адрес 3',
                'Не работают в декабрьском плане (1)', 'D4 · Объект 4 · Адрес 4',
                'Неопределённый статус действующих объектов (1)', 'D5 · Объект 5 · Адрес 5',
            ])

    def test_archive_filter_on_xlsx_and_older_files(self):
        rows, fills = grid()
        del rows[-1]
        del fills[-1]
        rows[2][-2] = 'Архив'
        with tempfile.TemporaryDirectory() as directory:
            app = FastAPI()
            register_visit_routes(app, Path(directory))
            client = TestClient(app)
            payload = {'month': '11', 'year': '2026'}
            uploaded = client.post('/visits/upload', data=payload,
                                   files={'file': ('registry.xlsx', fixture_xlsx(rows, fills))})
            self.assertEqual(uploaded.status_code, 200, uploaded.text)
            self.assertEqual(uploaded.json()['totals']['planned'], 4)
            self.assertEqual(uploaded.json()['totals']['sent'], 0)
            legacy = client.post('/visits/upload', data=payload, files={'file': ('legacy.xlsx', fixture_xlsx(
                [r[:6] + r[7:] for r in rows], [r[:6] + r[7:] for r in fills]
            ))})
            self.assertEqual(legacy.status_code, 200, legacy.text)
            self.assertEqual(legacy.json()['totals']['planned'], 5)
            self.assertTrue(any('Статус обслуживания' in warning for warning in legacy.json()['warnings']))


if __name__ == '__main__':
    unittest.main()
