"""Manual on-demand period comparison, adapted from the customer's 3-table DOCX.

Unlike the monthly snapshot, the headers explicitly identify a comparison,
so no period document can be mistaken for the month-end state.
"""
from __future__ import annotations
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn

from .model import (ACTIVE_STATUSES, COMPLETED_STATUSES, city_sort_key, counts,
                    electrician_sort_key, normalize_city)
from .word import (_write_text, _heading, _table_rows, _set_table_data,
                   _fill_row, _shade_row, _insert_summary_row, _fit_a4)
from .archive import ReportArchive, identity


def render_comparison(archive: ReportArchive, first_id: int, last_id: int,
                      output: str | Path, template: str | Path):
    comp = archive.compare(first_id,last_id)
    a,b = comp.earlier,comp.later
    first, last = archive.load(a.id),archive.load(b.id)
    doc = Document(template)
    body = doc.element.body
    headings = [_heading(body,doc,f'{i}. ') for i in (1,2,3)]
    if any(x is None for x in headings) or len(doc.tables)!=3:
        raise ValueError('Шаблон должен содержать три раздела и три таблицы.')
    month = b.month.lower()
    date_a = datetime.fromisoformat(a.captured_at).strftime('%d.%m.%Y %H:%M')
    date_b = datetime.fromisoformat(b.captured_at).strftime('%d.%m.%Y %H:%M')
    top = [x for x in body if x.tag==qn('w:p') and list(body).index(x)<list(body).index(headings[0])]
    if len(top)<3:raise ValueError('Шаблон без титульных строк.')
    _write_text(top[1],f'{b.month} {b.year} · динамика {date_a} — {date_b}')
    _write_text(top[2], 'Сопоставлены два сохранённых состояния реестра. '
                'Переходы статусов зафиксированы между датами снимков; '
                'фактическая дата посещения не установлена.')
    _write_text(headings[0],'1. Общая динамика за период')
    _write_text(headings[1],'2. Изменения по городам и регионам')
    _write_text(headings[2],'3. Изменения по электрикам')
    for sec in doc.sections:
        for p in sec.footer.paragraphs:
            if 'Техническое обслуживание электроустановок' in p.text:
                _write_text(p._p,f'Техническое обслуживание электроустановок · {month} {b.year} · динамика')
    stats, cities, electricians = [t._tbl for t in doc.tables]
    labels_values = [
        ('Начало периода (снимок)',date_a),
        ('Конец периода (снимок)',date_b),
        ('Не объехали: начало → конец',f'{a.pending} → {b.pending} ({b.pending-a.pending:+d})'),
        ('Объехали: начало → конец',f'{a.completed} → {b.completed} ({b.completed-a.completed:+d})'),
        ('Объехали из ожидавших выезда',comp.became_completed),
        ('Снова ожидают выезда',comp.became_pending),
        ('Добавлено / выбыло из плана',f'{comp.new_scheduled} / {comp.no_longer_scheduled}'),
        ('Перешли на паузу / вернулись',f'{comp.became_paused} / {comp.resumed}'),
    ]
    row_fills=('EAF0F7','EAF0F7','FFF0D1','DBEFE3','DBEFE3','FAE1E0','EEF2F7','EEF2F7')
    stats_rows = _table_rows(stats)
    for row,(label,value),fill in zip(stats_rows[1:],labels_values,row_fills,strict=True):
        _fill_row(row, (label, value))
        _shade_row(row, fill)
    _insert_summary_row(stats_rows[4], 'Из них без отчёта: начало → конец',
                        f'{a.without_report} → {b.without_report}', 'DCEBFC')
    _insert_summary_row(stats_rows[5], 'Отчётов по ранее выполненным выездам',
                        comp.reports_finished, 'FFF2C6')
    lead = next((p for p in list(body)[list(body).index(headings[1])+1:list(body).index(headings[2])]
                 if p.tag==qn('w:p')),None)
    if lead is not None:
        _write_text(lead,'Изменения определены между двумя сохранёнными снимками. '
                    'В столбце «Объехали» показаны объекты, по которым выезд ожидался в начале периода. '
                    'План мог измениться из-за добавления и исключения объектов.')

    def grouped(sites, key):
        result=defaultdict(list)
        for s in sites:
            if s.status in ACTIVE_STATUSES:
                result[key(s)].append(s)
        return result

    aa={identity(s):s for s in first.sites}
    bb={identity(s):s for s in last.sites}
    for table, fn, sort_key in (
        (cities, lambda s: normalize_city(s.city), city_sort_key),
        (electricians, lambda s: s.electrician or 'Не указано', electrician_sort_key),
    ):
        earlier=grouped(first.sites,fn)
        later=grouped(last.sites,fn)
        header=_table_rows(table)[0]
        labels=('Город / регион' if table is cities else 'Электрик',
                'Не объехали: было','Не объехали: стало','Объехали',
                'Разница','Электрики' if table is cities else 'Города / регионы')
        _fill_row(header, labels)
        records=[]
        for group in set(earlier)|set(later):
            start=counts(earlier.get(group,()))
            end=counts(later.get(group,()))
            progressed=sum((k in aa and aa[k].status=='pending' and bb[k].status in COMPLETED_STATUSES
                            and fn(bb[k])==group) for k in bb)
            all_sites=later.get(group,()) or earlier.get(group,())
            related=(', '.join(sorted({(s.electrician or 'Не указано') if table is cities
                                      else normalize_city(s.city) for s in all_sites},key=str.casefold)))
            row = (group, start.pending, end.pending, progressed, f'{end.pending-start.pending:+d}', related)
            records.append((sort_key(group, end), row))
        records.sort(key=lambda record: record[0])
        _set_table_data(table, [row for _, row in records],
                        footer=['ИТОГО', a.pending, b.pending, comp.became_completed, f'{b.pending-a.pending:+d}', ''])
    detail_widths = (21, 11, 11, 11, 9, 37)
    _fit_a4(doc, ((79, 21), detail_widths, detail_widths))
    output=Path(output)
    output.parent.mkdir(parents=True,exist_ok=True)
    from tempfile import NamedTemporaryFile
    import os
    with NamedTemporaryFile(suffix='.docx',dir=output.parent,delete=False) as f:temp=f.name
    try:
        doc.save(temp)
        os.replace(temp,output)
    finally:
        if os.path.exists(temp):os.unlink(temp)
    return output
