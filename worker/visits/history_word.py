"""Manual on-demand period comparison, adapted from the customer's 3-table DOCX.

Unlike the monthly snapshot, the headers explicitly identify a comparison,
so no period document can be mistaken for the month-end state.
"""
from __future__ import annotations
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from copy import deepcopy

from docx import Document
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

from .model import counts, normalize_city
from .word import _write_text, _heading, _table_rows, _set_table_data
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
        ('Объехали: начало → конец',f'{a.sent} → {b.sent} ({b.sent-a.sent:+d})'),
        ('Зелёный → жёлтый',comp.became_sent),
        ('Жёлтый → зелёный',comp.became_pending),
        ('Добавлено / выбыло из плана',f'{comp.new_scheduled} / {comp.no_longer_scheduled}'),
        ('Перешли на паузу / вернулись',f'{comp.became_paused} / {comp.resumed}'),
    ]
    row_fills=('EAF0F7','EAF0F7','FFF0D1','DBEFE3','DBEFE3','FAE1E0','EEF2F7','EEF2F7')
    for row,(label,value),fill in zip(_table_rows(stats)[1:],labels_values,row_fills):
        cells=[c for c in row if c.tag==qn('w:tc')]
        for cell in cells:
            tcpr=cell.find(qn('w:tcPr'))
            if tcpr is None:
                tcpr=OxmlElement('w:tcPr');cell.insert(0,tcpr)
            shading=tcpr.find(qn('w:shd'))
            if shading is None:
                shading=OxmlElement('w:shd');tcpr.append(shading)
            shading.set(qn('w:fill'),fill)
        _write_text(cells[0],label);_write_text(cells[1],value)
    lead = next((p for p in list(body)[list(body).index(headings[1])+1:list(body).index(headings[2])]
                 if p.tag==qn('w:p')),None)
    if lead is not None:
        _write_text(lead,'Изменения определены между двумя сохранёнными снимками. '
                    'План мог измениться из-за добавления и исключения объектов.')

    def grouped(sites, key):
        result=defaultdict(list)
        for s in sites:
            if s.status in ('pending','sent','unknown'):
                result[key(s)].append(s)
        return result

    aa={identity(s):s for s in first.sites}
    bb={identity(s):s for s in last.sites}
    for table,fn in ((cities,lambda s:normalize_city(s.city)),
                     (electricians,lambda s:s.electrician or 'Не указано')):
        earlier=grouped(first.sites,fn)
        later=grouped(last.sites,fn)
        header=_table_rows(table)[0]
        labels=('Город / регион' if table is cities else 'Электрик',
                'Не объехали: было','Не объехали: стало','Зелёный → жёлтый',
                'Изменение','Электрики' if table is cities else 'Города / регионы')
        cells=[c for c in header if c.tag==qn('w:tc')]
        for cell,txt in zip(cells,labels):_write_text(cell,txt)
        records=[]
        for group in set(earlier)|set(later):
            start=counts(earlier.get(group,()))
            end=counts(later.get(group,()))
            progressed=sum((k in aa and aa[k].status=='pending' and bb[k].status=='sent'
                            and fn(bb[k])==group) for k in bb)
            all_sites=later.get(group,()) or earlier.get(group,())
            related=(', '.join(sorted({(s.electrician or 'Не указано') if table is cities
                                      else normalize_city(s.city) for s in all_sites},key=str.casefold)))
            records.append((group,start.pending,end.pending,progressed,
                            f'{end.pending-start.pending:+d}',related))
        records.sort(key=lambda r:(-int(r[2]),r[0].casefold()))
        _set_table_data(table,records,footer=['ИТОГО',a.pending,b.pending,
                                               comp.became_sent,f'{b.pending-a.pending:+d}',''])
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
