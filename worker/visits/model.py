from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
import re

MONTHS = ('Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь')
MONTH_ALIASES = ('янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сент', 'окт', 'ноя', 'дек')
COMPLETED_STATUSES = frozenset(('sent', 'without_report'))
ACTIVE_STATUSES = COMPLETED_STATUSES | {'pending', 'unknown'}
SALARIED_ELECTRICIANS = {
    'жук': None, 'криминский': 'никита', 'мухлынин': 'максим', 'петренко': None, 'чудин': None,
}

# Rosstat, Regions of Russia: Cities, 2024, p. 55. Names are casefolded and use е for ё.
MOSCOW_REGION_CITIES = frozenset((
    'апрелевка', 'балашиха', 'белоозерский', 'бронницы', 'верея', 'видное', 'волоколамск',
    'воскресенск', 'высоковск', 'голицыно', 'дедовск', 'дзержинский', 'дмитров',
    'долгопрудный', 'домодедово', 'дрезна', 'дубна', 'егорьевск', 'жуковский', 'зарайск',
    'звенигород', 'ивантеевка', 'истра', 'кашира', 'клин', 'коломна', 'королев',
    'котельники', 'красноармейск', 'красногорск', 'краснозаводск', 'краснознаменск',
    'кубинка', 'куровское', 'ликино-дулево', 'лобня', 'лосино-петровский', 'луховицы',
    'лыткарино', 'люберцы', 'можайск', 'мытищи', 'наро-фоминск', 'ногинск', 'одинцово',
    'озеры', 'орехово-зуево', 'павловский посад', 'пересвет', 'подольск', 'протвино',
    'пушкино', 'пущино', 'раменское', 'реутов', 'рошаль', 'руза', 'сергиев посад',
    'сергиев-посад', 'серпухов', 'солнечногорск', 'старая купавна', 'ступино', 'талдом',
    'фрязино', 'химки', 'хотьково', 'черноголовка', 'чехов', 'шатура', 'щелково',
    'электрогорск', 'электросталь', 'электроугли', 'яхрома',
))


@dataclass(frozen=True)
class Site:
    code: str
    title: str
    address: str
    city: str
    electrician: str
    comment: str
    status: str
    sheet_row: int


@dataclass(frozen=True)
class Totals:
    planned: int = 0
    active: int = 0
    pending: int = 0
    sent: int = 0
    unknown: int = 0
    paused: int = 0
    closed: int = 0
    without_report: int = 0

    @property
    def completed(self):
        return self.sent + self.without_report

    @property
    def completion(self):
        return self.completed / self.active * 100 if self.active else 0.0


@dataclass(frozen=True)
class MonthlyReport:
    month: str
    year: int
    sheet: str
    source: str
    modified: str
    sites: tuple[Site, ...]
    duplicates: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()

    @property
    def totals(self):
        return counts(self.sites)

    @property
    def active_sites(self):
        return tuple(s for s in self.sites if s.status in ACTIVE_STATUSES)

    def by_city(self):
        return group_sites(self.active_sites, lambda s: normalize_city(s.city), city_sort_key)

    def by_electrician(self):
        return group_sites(self.active_sites, lambda s: s.electrician or 'Не указано', electrician_sort_key)


def counts(sites):
    tally = defaultdict(int)
    for site in sites:
        tally[site.status] += 1
    active = sum(tally[s] for s in ACTIVE_STATUSES)
    return Totals(active + tally['paused'] + tally['closed'], active, tally['pending'],
                  tally['sent'], tally['unknown'], tally['paused'], tally['closed'], tally['without_report'])


def group_sites(sites, key, sort_key):
    groups = defaultdict(list)
    for site in sites:
        groups[key(site)].append(site)
    return sorted(((name, tuple(items)) for name, items in groups.items()),
                  key=lambda group: sort_key(group[0], counts(group[1])))


def city_sort_key(name, total):
    city = re.sub(r'^(?:г\.|город\s+)\s*', '', name.casefold().replace('ё', 'е'))
    if city == 'москва':
        priority = 0
    elif city == 'московская область':
        priority = 1
    else:
        priority = 2 if city in MOSCOW_REGION_CITIES else 3
    return priority, -total.planned, name.casefold()


def electrician_sort_key(name, total):
    parts = re.findall(r'[а-яё]+', name.casefold())
    priority = 1
    for index in (0, -1) if parts else ():
        surname = parts[index]
        if surname in SALARIED_ELECTRICIANS:
            given = SALARIED_ELECTRICIANS[surname]
            if given is None or len(parts) == 1 or parts[1 if index == 0 else 0] in (given, given[0]):
                priority = 0
                break
    return priority, -total.pending, -total.planned, name.casefold()


def normalize_city(raw):
    s = ' '.join((raw or '').strip().split())
    key = s.casefold().replace('ё', 'е')
    if not key or key in ('не указано', '(город не указан)', '-'):
        return 'Не указано'
    if key in ('москва', 'г. москва', 'г.москва'):
        return 'Москва'
    if key in ('санкт-петербург', 'г. санкт-петербург', 'спб', 'питер'):
        return 'Санкт-Петербург'
    if re.match(r'^м\s*\.\s*о\s*\.', key) or key in ('мо', 'м.о.', 'московская область') or key.startswith('московская область'):
        return 'Московская область'
    if key == 'ленинградская область':
        return 'Ленинградская область'
    if key == 'краснодар, адыгея':
        return 'Краснодар / Адыгея (уточнить)'
    if key == 'ростов-на-дону':
        return 'Ростов-на-Дону'
    return s.title()


def status_from_comment(comment):
    text = ' '.join((comment or '').casefold().replace('ё', 'е').split())
    if re.search(r'\bне\s+работаем\b', text):
        return 'closed'
    if re.search(r'\b(?:объект|магазин|организация|помещение)\s+закрыт(?:о|а|ы)?\b', text) or re.match(r'^закрыт(?:о|а|ы)?\b', text):
        return 'closed'
    if re.search(r'\bна\s+паузе\b', text) and not re.search(r'\bне\s+на\s+паузе\b|\bснят\w*\s+с\s+паузы\b', text):
        return 'paused'
    if re.match(r'^пауза(?:\b|\s|[!.,;:])', text) or re.match(r'^(?:то|обслуживание|работы)\s+приостановлен\w*\b', text):
        return 'paused'
    return None


def classify_fill(rgb):
    text = (rgb or '').lstrip('#')
    if not re.fullmatch(r'[0-9a-fA-F]{6}', text):
        return 'unknown'
    if text.lower() == '4a86e8':
        return 'without_report'
    r, g, b = (int(text[i:i+2], 16) for i in (0, 2, 4))
    if g >= 95 and g-r >= 10 and g-b >= 12:
        return 'pending'
    if r >= 145 and g >= 120 and r-b >= 33 and g-b >= 24 and r >= g-22:
        return 'sent'
    return 'unknown'


def header_key(value):
    return re.sub(r'[^а-яёa-z0-9]', '', value.strip().lower())


def valid_code(value):
    return bool(re.fullmatch(r'[A-ZА-ЯЁ]{1,6}\d{1,9}[A-ZА-ЯЁ\d]{0,6}', value))


def read_registry(rows, fills, month, year, captured_at, *, require_service_status=False):
    if month not in MONTHS or not 2000 <= year <= 2100:
        raise ValueError('Некорректный период ТО.')
    if not rows or len(rows) != len(fills) or any(len(row) != len(fill) for row, fill in zip(rows, fills)):
        raise ValueError('Значения и цвета реестра не совпадают.')
    aliases = {'code': ('код', 'кодобъекта'), 'city': ('город',), 'electrician': ('электрики',),
               'title': ('объект', 'наименованиеобъекта'), 'address': ('адрес',),
               'service_status': ('статусобслуживания',),
               'month': (month.lower(), MONTH_ALIASES[MONTHS.index(month)])}
    comment_headers = ('комментарийтехотдел', 'комментарии', 'комментарий', 'комментарииирины')
    cols = None
    for i, header in enumerate(rows[:30]):
        keys = [header_key(h) for h in header]
        if not any(key in keys for key in aliases['code']):
            continue
        cols = {field: next((j for j, key in enumerate(keys) if key in names), None) for field, names in aliases.items()}
        comment_cols = [keys.index(key) for key in comment_headers if key in keys]
        if not comment_cols or any(cols[field] is None for field in ('code', 'city', 'electrician', 'month')):
            raise ValueError('В реестре отсутствуют обязательные столбцы выбранного месяца.')
        start = i+1
        break
    if cols is None:
        raise ValueError('Не найдена шапка реестра ТО.')
    sites = {}
    codes = defaultdict(list)
    warnings, duplicates = [], []
    if cols['service_status'] is None:
        message = 'В копии реестра отсутствует столбец «Статус обслуживания».'
        if require_service_status:
            raise ValueError(f'{message} Обновите BoykovVisitPush.gs и запустите boykovVisitsPushNow.')
        warnings.append(f'{message} Для исключения архива загрузите файл с этим столбцом.')
    for index in range(start, len(rows)):
        row = rows[index]
        number = index+1

        def val(field):
            col = cols[field]
            return row[col].strip() if col is not None and col < len(row) else ''

        service_status = ' '.join(val('service_status').casefold().split())
        if service_status in ('архив', 'в архиве'):
            continue
        code, mark = val('code').upper(), val('month')
        title, address = val('title'), val('address')
        key = (code, ' '.join(title.casefold().split()), ' '.join(address.casefold().split()))
        if valid_code(code):
            codes[code].append((number, key))
        if not mark:
            continue
        if not valid_code(code):
            warnings.append(f'Строка {number}: отметка ТО без корректного кода объекта.')
            continue
        comments = [row[col].strip() for col in comment_cols if col < len(row) and row[col].strip()]
        status = next((state for item in comments if (state := status_from_comment(item))), None)
        status = status or classify_fill(fills[index][cols['month']])
        comment = ' | '.join(comments)
        site = Site(code, title, address, val('city'), val('electrician') or 'Не указано', comment, status, number)
        previous = sites.get(key)
        if previous is None:
            sites[key] = site
            continue
        duplicates.append(f'{code}, строки {previous.sheet_row} и {number}: одинаковый объект, учитывается один раз.')
        if previous.city != site.city or previous.electrician != site.electrician:
            duplicates.append(f'{code}: различается назначение города или электрика; требуется проверка.')
        if previous.status != site.status:
            sites[key] = replace(previous, status='unknown')
            duplicates.append(f'{code}: противоречивые статусы; требуется проверка.')
    for code, entries in codes.items():
        if len(entries) > 1:
            numbers = ', '.join(str(entry[0]) for entry in entries)
            duplicates.append(f'{code}: повторяется в строках {numbers}.')
    return MonthlyReport(month, year, 'СЭР ТО МСК РЕГИОНЫ', 'СЭР ТО МСК РЕГИОНЫ (Google)',
                         captured_at, tuple(sites.values()), tuple(duplicates), tuple(warnings))
