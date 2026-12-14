"""Fill the customer's DOCX template, preserving the original Word formatting.

The source document contains ONLY sections 1, 2 and 3.  The first table
is copied directly from the user's September sample; the other two tables,
headers, page geometry and footer come from the user's edited November DOCX.
Do not construct new tables or modify the source template at report time.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime
from pathlib import Path
import os
import tempfile

from docx import Document
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph

from .model import MonthlyReport, counts, normalize_city

MONTHS = ('Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
          'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь')
MONTH_ADJECTIVES = ('январском','февральском','мартовском','апрельском',
                    'майском','июньском','июльском','августовском','сентябрьском',
                    'октябрьском','ноябрьском','декабрьском')


def _write_text(element, value: object):
    """Change only text runs; retain all original OOXML styles and cell shading."""
    nodes = element.xpath('.//w:t')
    if not nodes:
        if not str(value).strip():
            return
        raise ValueError('Повреждён шаблон: нет текстового элемента для замены.')
    nodes[0].text = ' '.join(str(value).splitlines())
    for node in nodes[1:]:
        node.text = ''


def _paragraph_text(element, doc):
    return Paragraph(element, doc).text if element.tag == qn('w:p') else ''


def _heading(body, doc, prefix):
    return next((el for el in body if _paragraph_text(el, doc).startswith(prefix)), None)


def _table_rows(tbl):
    return [row for row in tbl if row.tag == qn('w:tr')]


def _fill_row(row, values):
    cells = [item for item in row if item.tag == qn('w:tc')]
    if len(cells) != len(values):
        raise ValueError('Количество столбцов шаблона Word изменилось.')
    for cell, value in zip(cells, values):
        _write_text(cell, value)


def _set_table_data(tbl, data, *, footer=None):
    """Clone BOTH original zebra row styles so long reports remain legible."""
    original = _table_rows(tbl)
    if len(original) < (4 if footer is not None else 3):
        raise ValueError('Шаблон Word не содержит две строки-образца и итог.')
    prototype_odd = deepcopy(original[1])
    prototype_even = deepcopy(original[2])
    totals_proto = deepcopy(original[-1]) if footer is not None else None
    for row in original[1:]:
        tbl.remove(row)
    for index, values in enumerate(data):
        row = deepcopy(prototype_odd if index % 2 == 0 else prototype_even)
        _fill_row(row, values)
        tbl.append(row)
    if footer is not None:
        final = deepcopy(totals_proto)
        _fill_row(final, footer)
        tbl.append(final)


def _pct(value):
    return f'{value:.1f}%'.replace('.', ',')


def render_word_report(report: MonthlyReport, path: str | Path, template: str | Path, *, as_of: str | datetime | None = None):
    """Populate a copy of the 3-section template and save atomically."""
    output, source = Path(path), Path(template)
    if not source.is_file():
        raise FileNotFoundError(f'Word-шаблон не найден: {source}')
    if source.resolve() == output.resolve():
        raise ValueError('Нельзя перезаписывать оригинал Word-шаблона.')
    if output.suffix.lower() != '.docx':
        raise ValueError('Укажите имя файла .docx.')
    if report.month not in MONTHS:
        raise ValueError('Некорректный месяц отчёта.')

    doc = Document(source)
    body = doc.element.body
    sections = {i: _heading(body, doc, f'{i}. ') for i in (1, 2, 3)}
    if any(x is None for x in sections.values()) or len(doc.tables) != 3:
        raise ValueError('Word-шаблон изменён: требуются ровно три раздела и три таблицы.')
    if any(_heading(body, doc, f'{i}. ') is not None for i in (4, 5, 6, 7)):
        raise ValueError('Word-шаблон содержит удалённые разделы 4–7.')

    month = report.month.lower()
    month_adj = MONTH_ADJECTIVES[MONTHS.index(report.month)]
    total = report.totals

    top_paras = [el for el in body
                 if el.tag == qn('w:p') and list(body).index(el) < list(body).index(sections[1])]
    if len(top_paras) < 3:
        raise ValueError('В шаблоне отсутствует заголовок или основание отчёта.')
    if as_of is not None:
        when = datetime.fromisoformat(as_of) if isinstance(as_of, str) else as_of
        title = f'{report.month} {report.year} года · снимок {when:%d.%m.%Y %H:%M}'
    else:
        title = f'{report.month} {report.year} года'
    _write_text(top_paras[1], title)
    _write_text(top_paras[2],
                f'Основание: исходный реестр объектов «{Path(report.source).name}». '
                f'Учтены все строки независимо от фильтров и скрытия. '
                f'Данные приведены по отметкам за {month}; фактическая дата каждого объезда в реестре не указана.')
    _write_text(sections[1], f'1. Общая статистика за {month}')
    for section in doc.sections:
        for paragraph in section.footer.paragraphs:
            if 'Техническое обслуживание электроустановок' in paragraph.text:
                _write_text(paragraph._p,
                            f'Техническое обслуживание электроустановок · {month} {report.year}')

    stats_table, citytbl, worktbl = [table._tbl for table in doc.tables]
    rows = _table_rows(stats_table)
    if len(rows) != 9:
        raise ValueError('В первой таблице должно быть 8 показателей и строка заголовка.')
    values = [total.planned, total.pending, total.sent, total.paused,
              total.closed, total.unknown, total.active, _pct(total.completion)]
    for row, value in zip(rows[1:], values):
        cells = [c for c in row if c.tag == qn('w:tc')]
        _write_text(cells[1], value)
    # Both labels are month-sensitive; do not leave "сентябрьском" in other reports.
    _write_text([c for c in rows[4] if c.tag == qn('w:tc')][0],
                f'На паузе в {month_adj} плане')
    _write_text([c for c in rows[5] if c.tag == qn('w:tc')][0],
                f'Не работают в {month_adj} плане')

    lead2 = next((el for el in list(body)[list(body).index(sections[2]) + 1:
                                      list(body).index(sections[3])]
                  if el.tag == qn('w:p')), None)
    if lead2 is not None:
        _write_text(lead2, 'Таблица отражает только действующие объекты. '
                          'Объекты на паузе и неработающие учтены в общей статистике (раздел 1).')

    by_city, by_worker = report.by_city(), report.by_electrician()
    _set_table_data(citytbl, [
        [name, c.pending, c.active, c.sent, _pct(c.completion),
         ', '.join(sorted({site.electrician for site in sites}, key=str.casefold))]
        for name, sites in by_city for c in (counts(sites),)
    ], footer=['ИТОГО', total.pending, total.active, total.sent,
               _pct(total.completion), ''])
    _set_table_data(worktbl, [
        [name, c.pending, c.active, c.sent, _pct(c.completion),
         ', '.join(sorted({normalize_city(site.city) for site in sites}, key=str.casefold))]
        for name, sites in by_worker for c in (counts(sites),)
    ], footer=['ИТОГО', total.pending, total.active, total.sent,
               _pct(total.completion), ''])

    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(suffix='.docx', prefix='tonav_word_', dir=str(output.parent))
    os.close(fd)
    try:
        doc.save(temp)
        os.replace(temp, output)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    return output
