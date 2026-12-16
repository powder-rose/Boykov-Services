import io
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from fastapi import FastAPI
from fastapi.testclient import TestClient

from worker.visits.model import read_registry, normalize_city, status_from_comment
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
    fills = [['#ffffff']*6+[c] for c in colors]
    return rows, fills


def fixture_xlsx():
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
        fills = [['#ffffff'] * 8 + [color] for color in ('#ffffff', '#92d050', '#92d050', '#ffff00')]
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
            self.assertEqual(len(content.tables),3)
            self.assertEqual([content.tables[0].cell(i,1).text for i in range(1,9)], ['6','2','1','1','1','1','4','25,0%'])
            self.assertEqual(client.get(f'/visits/snapshots/{sid}/docx').content,document.content)
            fills[1][-1] = fills[7][-1] = '#ffff00'
            second = client.post('/visits/capture',json={**payload,'capturedAt':'2026-11-24T06:26:00Z'}).json()['snapshot']['id']
            comparison = client.get(f'/visits/compare?first={sid}&last={second}').json()
            self.assertEqual(comparison['became_sent'],1)
            self.assertEqual(len(client.get('/visits/history?month=11&year=2026').json()['items']),2)
            comparison_doc = client.get(f'/visits/compare/docx?first={sid}&last={second}')
            self.assertEqual(comparison_doc.status_code,200)
            self.assertEqual(len(Document(io.BytesIO(comparison_doc.content)).tables),3)
            uploaded = client.post('/visits/upload',data={'month':'11','year':'2026'},files={'file':('registry.xlsx',fixture_xlsx())})
            self.assertEqual(uploaded.status_code,200,uploaded.text)
            self.assertEqual(uploaded.json()['totals']['planned'],6)
            self.assertEqual(uploaded.json()['snapshot']['source_kind'],'manual-xlsx')


if __name__ == '__main__':
    unittest.main()
