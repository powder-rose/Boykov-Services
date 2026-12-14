from dataclasses import replace
from pathlib import PurePosixPath
import posixpath
import re
from zipfile import BadZipFile, ZipFile
import xml.etree.ElementTree as ET

from .model import read_registry

X = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
PKG = '{http://schemas.openxmlformats.org/package/2006/relationships}'


def _column(ref):
    letters = re.match(r'^[A-Z]+', ref or '')
    result = 0
    for char in letters.group(0) if letters else '':
        result = result * 26 + ord(char)-64
    return result-1


def _read_text(cell, strings):
    kind = cell.get('t')
    if kind == 'inlineStr':
        return ''.join(t.text or '' for t in cell.iter(X+'t'))
    raw = cell.findtext(X+'v', '')
    if kind == 's':
        try:
            return strings[int(raw)]
        except (ValueError, IndexError):
            return ''
    return raw


def _colors(z):
    if 'xl/styles.xml' not in z.namelist():
        return []
    root = ET.fromstring(z.read('xl/styles.xml'))
    fills, styles = root.find(X+'fills'), root.find(X+'cellXfs')
    if fills is None or styles is None:
        return []
    palette = []
    for fill in fills.findall(X+'fill'):
        color = ''
        pattern = fill.find(X+'patternFill')
        if pattern is not None and pattern.get('patternType') == 'solid':
            fg = pattern.find(X+'fgColor')
            if fg is not None:
                if fg.get('rgb'):
                    color = '#' + fg.get('rgb')[-6:]
                elif fg.get('indexed') in ('3', '5'):
                    color = '#00B050' if fg.get('indexed') == '3' else '#FFFF00'
        palette.append(color)
    result = []
    for style in styles.findall(X+'xf'):
        try:
            result.append(palette[int(style.get('fillId', '0'))])
        except (IndexError, ValueError):
            result.append('')
    return result


def _sheet_paths(z):
    book = ET.fromstring(z.read('xl/workbook.xml'))
    rels = ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
    targets = {e.get('Id'): e.get('Target') for e in rels.findall(PKG+'Relationship')}
    for sheet in book.find(X+'sheets').findall(X+'sheet'):
        target = targets.get(sheet.get(R+'id'), '')
        if not target:
            continue
        path = posixpath.normpath(target.lstrip('/') if target.startswith('/') else posixpath.join('xl', target))
        if path.startswith('xl/worksheets/') and path in z.namelist():
            yield sheet.get('name', ''), path


def _grid(z, path, strings, colors):
    rows, fills = [], []
    with z.open(path) as stream:
        for _, row in ET.iterparse(stream, events=('end',)):
            if row.tag != X+'row':
                continue
            row_number = int(row.get('r', '0'))
            if not len(rows) < row_number <= 25000:
                raise ValueError('Некорректное число строк в XLSX.')
            while len(rows) < row_number-1:
                rows.append([]); fills.append([])
            cells = {_column(c.get('r')): c for c in row.findall(X+'c')}
            width = max(cells, default=-1)+1
            if width > 80 or any(i < 0 for i in cells):
                raise ValueError('Лист XLSX превышает допустимые 80 столбцов.')
            values, backgrounds = ['']*width, ['']*width
            for i, cell in cells.items():
                values[i] = _read_text(cell, strings)
                style = int(cell.get('s', '0'))
                if 0 <= style < len(colors):
                    backgrounds[i] = colors[style]
            rows.append(values); fills.append(backgrounds)
            row.clear()
    return rows, fills


def read_xlsx(stream, name, month, year, captured_at):
    try:
        with ZipFile(stream) as z:
            if len(z.infolist()) > 1000 or sum(f.file_size for f in z.infolist()) > 80_000_000:
                raise ValueError('Слишком большой объём XLSX.')
            strings = []
            if 'xl/sharedStrings.xml' in z.namelist():
                shared = ET.fromstring(z.read('xl/sharedStrings.xml'))
                strings = [''.join(t.text or '' for t in s.iter(X+'t')) for s in shared.findall(X+'si')]
            colors = _colors(z)
            sheets = list(_sheet_paths(z))
            main = [s for s in sheets if s[0].strip().casefold() == 'сэр то мск регионы']
            results = []
            for title, path in main or sheets:
                rows, fills = _grid(z, path, strings, colors)
                try:
                    result = read_registry(rows, fills, month, year, captured_at)
                    results.append(replace(result, sheet=title, source=f'Ручная загрузка XLSX: {PurePosixPath(name).name}'))
                except ValueError:
                    continue
            if len(results) != 1:
                raise ValueError('Нужен один лист с колонками КОД, город, электрики, КОММЕНТАРИЙ и выбранным месяцем.')
            return results[0]
    except (BadZipFile, ET.ParseError, KeyError, AttributeError, OverflowError):
        raise ValueError('Файл XLSX повреждён или имеет неподдерживаемую структуру.') from None
