"""Fill the customer's DOCX template, preserving the original Word formatting.

The source document contains sections 1, 2 and 3. The first table
is copied directly from the user's September sample; the other two tables,
headers and footer come from the user's edited November DOCX. The generated
copy uses fixed-width tables on portrait A4 and ends with the object lists.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime
from pathlib import Path
import os
import tempfile

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Mm, Pt, Twips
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


def _shade_row(row, color):
    for cell in row.tc_lst:
        properties = cell.get_or_add_tcPr()
        shading = properties.find(qn('w:shd'))
        if shading is None:
            shading = OxmlElement('w:shd')
            properties.insert_element_before(shading, 'w:noWrap', 'w:tcMar', 'w:textDirection', 'w:vAlign')
        shading.set(qn('w:fill'), color)


def _insert_summary_row(after, label, value, color):
    row = deepcopy(after)
    _fill_row(row, [label, value])
    _shade_row(row, color)
    after.addnext(row)
    return row


def _add_without_report_column(table):
    table.tblGrid.gridCol_lst[4].addprevious(deepcopy(table.tblGrid.gridCol_lst[3]))
    for row in _table_rows(table):
        row.tc_lst[4].addprevious(deepcopy(row.tc_lst[3]))


def _fit_a4(doc, widths_by_table):
    for section in doc.sections:
        section.orientation = WD_ORIENT.PORTRAIT
        section.page_width = Mm(210)
        section.page_height = Mm(297)
    available = min((s.page_width - s.left_margin - s.right_margin) // Twips(1)
                    for s in doc.sections)
    for table, weights in zip(doc.tables, widths_by_table, strict=True):
        table.autofit = False
        width = table._tbl.tblPr.find(qn('w:tblW'))
        width.set(qn('w:w'), str(available))
        width.set(qn('w:type'), 'dxa')
        sizes = [available * weight // sum(weights) for weight in weights]
        sizes[-1] += available - sum(sizes)
        for column, size in zip(table.columns, sizes, strict=True):
            column.width = Twips(size)
        for row in table.rows:
            for cell, size in zip(row.cells, sizes, strict=True):
                cell.width = Twips(size)
        flags = table.rows[0]._tr.get_or_add_trPr()
        if flags.find(qn('w:tblHeader')) is None:
            flags.append(OxmlElement('w:tblHeader'))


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
        if data:
            for cell in _table_rows(tbl)[-1].tc_lst:
                for paragraph in cell.p_lst:
                    paragraph.get_or_add_pPr().get_or_add_keepNext().val = True
        tbl.append(final)


def _pct(value):
    return f'{value:.1f}%'.replace('.', ',')


def render_word_report(report: MonthlyReport, path: str | Path, template: str | Path, *, as_of: str | datetime | None = None):
    """Populate the template and add the object lists before saving."""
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
    categories = (
        ('paused', f'На паузе в {month_adj} плане'),
        ('closed', f'Не работают в {month_adj} плане'),
        ('unknown', 'Неопределённый статус действующих объектов'),
    )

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
                f'Данные приведены по отметкам за {month}, включая скрытые и отфильтрованные строки плана. '
                f'Синие и жёлтые отметки входят в число выполненных выездов. '
                f'Синим отмечены выезды, по которым ждут отчёт. Фактическая дата выезда не указана.')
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
    values = [total.planned, total.pending, total.completed, total.paused,
              total.closed, total.unknown, total.active, _pct(total.completion)]
    for row, value in zip(rows[1:], values):
        cells = [c for c in row if c.tag == qn('w:tc')]
        _write_text(cells[1], value)
    for row, (_, caption) in zip(rows[4:7], categories, strict=True):
        _write_text(row.tc_lst[0], caption)
    reported_row = _insert_summary_row(rows[3], 'Из них с отправленным отчётом', total.sent, 'FFF2C6')
    _insert_summary_row(reported_row, 'Из них без отчёта', total.without_report, 'DCEBFC')

    lead2 = next((el for el in list(body)[list(body).index(sections[2]) + 1:
                                      list(body).index(sections[3])]
                  if el.tag == qn('w:p')), None)
    if lead2 is not None:
        _write_text(lead2, 'Таблица отражает только действующие объекты. '
                          'Объекты на паузе и неработающие учтены в общей статистике (раздел 1).')

    for table, groups, title, related, key in (
        (citytbl, report.by_city(), 'Город / регион', 'Электрики', lambda site: site.electrician),
        (worktbl, report.by_electrician(), 'Электрик', 'Города / регионы', lambda site: normalize_city(site.city)),
    ):
        _add_without_report_column(table)
        _fill_row(_table_rows(table)[0], [title, 'Не были', 'План', 'Объехали', 'Без отчёта', 'Вып. %', related])
        _set_table_data(table, [
            [name, c.pending, c.active, c.completed, c.without_report, _pct(c.completion),
             ', '.join(sorted({key(site) for site in sites}, key=str.casefold))]
            for name, sites in groups for c in (counts(sites),)
        ], footer=['ИТОГО', total.pending, total.active, total.completed, total.without_report,
                   _pct(total.completion), ''])

    detail_widths = (21, 8, 7, 12, 11, 8, 33)
    _fit_a4(doc, ((79, 21), detail_widths, detail_widths))

    doc.add_heading('4. Расшифровка по объектам', level=1)
    for status, caption in categories:
        sites = [site for site in report.sites if site.status == status]
        doc.add_heading(f'{caption} ({len(sites)})', level=2)
        if not sites:
            doc.add_paragraph('Нет объектов.')
        for site in sites:
            entry = doc.add_paragraph(style='List Bullet')
            entry.paragraph_format.keep_together = True
            entry.paragraph_format.space_after = Pt(3)
            entry.add_run(site.code).bold = True
            for value in (site.title, site.address):
                if value:
                    entry.add_run(' · ' + ' '.join(value.split()))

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
