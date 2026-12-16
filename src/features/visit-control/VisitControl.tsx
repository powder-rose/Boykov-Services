import { useEffect, useState } from "react";
import { CalendarCheck, ChevronDown, Download, RefreshCw } from "lucide-react";
import { api, dateTime, errorText, post } from "../../api";
import "./visit-control.css";

const ROOT = "/technical/visits";
const MONTHS = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
];
type Totals = {
  planned: number;
  active: number;
  pending: number;
  sent: number;
  completed: number;
  without_report: number;
  paused: number;
  closed: number;
  unknown: number;
  completion: number;
};
type Group = Totals & { name: string; related: string[] };
type Snapshot = {
  id: number;
  captured_at: string;
  month: string;
  year: number;
  pending: number;
  completed: number;
  source_kind: string;
};
type Report = {
  snapshot: Snapshot;
  totals: Totals;
  cities: Group[];
  electricians: Group[];
  warnings: string[];
  duplicates: string[];
  sourceAt?: string;
};
const currentPeriod = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "numeric",
  }).formatToParts(new Date());
  return {
    month: Number(parts.find((p) => p.type === "month")?.value),
    year: Number(parts.find((p) => p.type === "year")?.value),
  };
};
const num = (v: number) =>
  v.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const snapshotTitle = (s: Snapshot) =>
  `${dateTime(s.captured_at, true)} · ${s.completed} выполнено / ${s.pending} осталось${s.source_kind === "manual-xlsx" ? " · XLSX" : ""}`;

function GroupTable({ groups, city }: { groups: Group[]; city: boolean }) {
  return (
    <div className="visit-control__table-wrap">
      <table className="visit-control__table">
        <thead>
          <tr>
            <th>{city ? "Город / регион" : "Электрик"}</th>
            <th>Не объехали</th>
            <th>План</th>
            <th>Объехали</th>
            <th>Из них без отчёта</th>
            <th>Неизвестно</th>
            <th>Выполнение</th>
            <th>{city ? "Электрики" : "Города / регионы"}</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.name}>
              <th scope="row">{g.name}</th>
              <td>{num(g.pending)}</td>
              <td>{num(g.active)}</td>
              <td>{num(g.completed)}</td>
              <td>{num(g.without_report)}</td>
              <td>{num(g.unknown)}</td>
              <td>{num(g.completion)}%</td>
              <td>{g.related.join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {groups.length === 0 && (
        <p>Нет действующих объектов в выбранном месяце.</p>
      )}
    </div>
  );
}

export default function VisitControl() {
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState(currentPeriod);
  const [history, setHistory] = useState<Snapshot[]>([]);
  const [sourceAt, setSourceAt] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [comparison, setComparison] = useState<{ text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const query = new URLSearchParams({
    month: String(period.month),
    year: String(period.year),
  });
  const selectedQuery = query.toString();

  useEffect(() => {
    if (!open) return;
    let active = true;
    setHistory([]);
    setReport(null);
    setComparison(null);
    setFirst("");
    setLast("");
    setError("");
    Promise.all([
      api<{ capturedAt: string | null }>(`${ROOT}/source`),
      api<{ items: Snapshot[] }>(`${ROOT}/history?${selectedQuery}`),
    ])
      .then(([source, result]) => {
        if (active) {
          setSourceAt(source.capturedAt);
          setHistory(result.items);
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [open, selectedQuery]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const refresh = () =>
    run(async () => {
      const result = await post<Report>(`${ROOT}/refresh`, period);
      setReport(result);
      setSourceAt(result.sourceAt || result.snapshot.captured_at);
      setHistory(
        (await api<{ items: Snapshot[] }>(`${ROOT}/history?${selectedQuery}`))
          .items,
      );
    });
  const importXlsx = () =>
    file &&
    run(async () => {
      const form = new FormData();
      form.set("month", String(period.month));
      form.set("year", String(period.year));
      form.set("file", file);
      const result = await api<Report>(`${ROOT}/upload`, {
        method: "POST",
        body: form,
      });
      setReport(result);
      setHistory(
        (await api<{ items: Snapshot[] }>(`${ROOT}/history?${selectedQuery}`))
          .items,
      );
    });
  const viewSnapshot = (id: string) =>
    id &&
    run(async () => setReport(await api<Report>(`${ROOT}/snapshots/${id}`)));
  const compareQuery = new URLSearchParams({ first, last }).toString();
  const compare = () =>
    run(async () =>
      setComparison(
        await api<{ text: string }>(`${ROOT}/compare?${compareQuery}`),
      ),
    );
  const age = sourceAt
    ? Math.max(0, (Date.now() - new Date(sourceAt).getTime()) / 60000)
    : null;
  const metrics: [string, keyof Totals][] = [
    ["План с паузами", "planned"],
    ["Действующие", "active"],
    ["Объехали", "completed"],
    ["Отчёт отправлен", "sent"],
    ["Объехали без отчёта", "without_report"],
    ["Не объехали", "pending"],
    ["На паузе", "paused"],
    ["Не работают", "closed"],
    ["Неизвестно", "unknown"],
    ["Выполнение", "completion"],
  ];

  return (
    <section className="visit-control" aria-label="Контроль объездов">
      <button
        className="visit-control__heading"
        type="button"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen(!open)}
      >
        <CalendarCheck size={22} />
        <span>
          <strong>Контроль объездов</strong>
          <small>Выполнение ТО, отчёты Word и история снимков</small>
        </span>
        <ChevronDown
          size={19}
          className={
            open ? "visit-control__chevron is-open" : "visit-control__chevron"
          }
        />
      </button>
      {open && (
        <div className="visit-control__body">
          <div className="visit-control__controls">
            <label>
              Месяц{" "}
              <select
                disabled={busy}
                value={period.month}
                onChange={(e) =>
                  setPeriod((p) => ({ ...p, month: Number(e.target.value) }))
                }
              >
                {MONTHS.map((m, i) => (
                  <option value={i + 1} key={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Год{" "}
              <select
                value={period.year}
                disabled={busy}
                onChange={(e) =>
                  setPeriod((p) => ({ ...p, year: Number(e.target.value) }))
                }
              >
                {Array.from({ length: 101 }, (_, i) => 2100 - i).map((year) => (
                  <option key={year} value={year}>
                    {year}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="visit-control__primary"
              onClick={refresh}
              disabled={busy || period.year < 2000 || period.year > 2100}
            >
              <RefreshCw size={16} />
              {busy ? "Загрузка…" : "Обновить из копии реестра"}
            </button>
          </div>
          <p className="visit-control__hint">
            {sourceAt
              ? `Копия Google с цветами: ${dateTime(sourceAt, true)} (МСК).`
              : "Ожидается первый полный импорт с исходными цветами Google."}{" "}
            {age !== null &&
              age > 60 &&
              "Данные старше часа — проверьте синхронизацию."}{" "}
            Отчёт строится по отметкам реестра, не по фактическим датам
            посещений.
          </p>
          <details className="visit-control__warnings">
            <summary>Ручная загрузка XLSX</summary>
            <p>
              Загрузите XLSX из вкладки реестра объездов. Время снимка
              соответствует моменту загрузки.
            </p>
            <div className="visit-control__controls">
              <label>
                Файл с цветами реестра
                <input
                  type="file"
                  accept=".xlsx"
                  disabled={busy}
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                />
              </label>
              <button
                type="button"
                className="visit-control__primary"
                disabled={!file || busy}
                onClick={importXlsx}
              >
                Загрузить и сохранить
              </button>
            </div>
          </details>
          {error && (
            <p className="visit-control__error" role="alert">
              {error}
            </p>
          )}
          {report && (
            <div className="visit-control__report">
              <div className="visit-control__section-title">
                <h3>
                  {report.snapshot.month} {report.snapshot.year} · снимок{" "}
                  {dateTime(report.snapshot.captured_at, true)}
                  {report.snapshot.source_kind === "manual-xlsx" && " · XLSX"}
                </h3>
                <a
                  className="visit-control__download"
                  href={`/api${ROOT}/snapshots/${report.snapshot.id}/docx`}
                >
                  <Download size={15} /> Word
                </a>
              </div>
              <div className="visit-control__metrics">
                {metrics.map(([label, key]) => (
                  <div key={key}>
                    <span>{label}</span>
                    <strong>
                      {num(report.totals[key])}
                      {key === "completion" ? "%" : ""}
                    </strong>
                  </div>
                ))}
              </div>
              <h3>По городам и регионам</h3>
              <GroupTable groups={report.cities} city />
              <h3>По электрикам</h3>
              <GroupTable groups={report.electricians} city={false} />
              {(report.warnings.length > 0 || report.duplicates.length > 0) && (
                <details className="visit-control__warnings">
                  <summary>
                    Проверка реестра (
                    {report.warnings.length + report.duplicates.length})
                  </summary>
                  <ul>
                    {[...report.warnings, ...report.duplicates].map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <div className="visit-control__archive">
            <h3>Архив снимков</h3>
            {history.length ? (
              <>
                <label>
                  Просмотр снимка
                  <select
                    disabled={busy}
                    value={
                      report && history.some((s) => s.id === report.snapshot.id)
                        ? String(report.snapshot.id)
                        : ""
                    }
                    onChange={(e) => viewSnapshot(e.target.value)}
                  >
                    <option value="">Выберите снимок</option>
                    {history.map((s) => (
                      <option value={s.id} key={s.id}>
                        {snapshotTitle(s)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="visit-control__controls">
                  <label>
                    Первый снимок
                    <select
                      disabled={busy}
                      value={first}
                      onChange={(e) => {
                        setFirst(e.target.value);
                        setComparison(null);
                      }}
                    >
                      <option value="">Выберите</option>
                      {history.map((s) => (
                        <option value={s.id} key={s.id}>
                          {snapshotTitle(s)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Второй снимок
                    <select
                      disabled={busy}
                      value={last}
                      onChange={(e) => {
                        setLast(e.target.value);
                        setComparison(null);
                      }}
                    >
                      <option value="">Выберите</option>
                      {history.map((s) => (
                        <option value={s.id} key={s.id}>
                          {snapshotTitle(s)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    className="visit-control__primary"
                    type="button"
                    disabled={busy || !first || !last || first === last}
                    onClick={compare}
                  >
                    Сравнить
                  </button>
                </div>
                {comparison && (
                  <div>
                    <p className="visit-control__comparison">
                      {comparison.text}
                    </p>
                    <a
                      className="visit-control__download"
                      href={`/api${ROOT}/compare/docx?${compareQuery}`}
                    >
                      <Download size={15} /> Динамика Word
                    </a>
                  </div>
                )}
              </>
            ) : (
              <p className="visit-control__hint">
                За этот период ещё нет сохранённых снимков. Они появятся после
                обновления отчёта.
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
