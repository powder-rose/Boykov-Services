import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ClipboardCheck,
  Cloud,
  Download,
  FileSpreadsheet,
  GitCompareArrows,
  History,
  LoaderCircle,
  MapPin,
  RefreshCw,
  UsersRound,
} from "lucide-react";
import { api, dateTime, errorText, post } from "../../api";
import { Empty, Notice, PageHead, TitleDot } from "../../components/Common";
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
const YEARS = Array.from({ length: 101 }, (_, i) => 2100 - i);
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
type Period = { month: number; year: number };
type Comparison = { text: string };
type Action = "refresh" | "upload" | "snapshot" | "compare";
type ActionError = { action: Action; message: string };

function moscowPeriod(date = new Date()): Period {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "numeric",
  }).formatToParts(date);
  return {
    month: Number(parts.find((part) => part.type === "month")?.value),
    year: Number(parts.find((part) => part.type === "year")?.value),
  };
}
const num = (value: number) =>
  value.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const snapshotTitle = (snapshot: Snapshot) =>
  `${dateTime(snapshot.captured_at)} · ${num(snapshot.completed)} выполнено${snapshot.source_kind === "manual-xlsx" ? " · XLSX" : ""}`;

function SnapshotOptions({ history }: { history: Snapshot[] }) {
  return history.map((snapshot) => (
    <option value={snapshot.id} key={snapshot.id}>
      {snapshotTitle(snapshot)}
    </option>
  ));
}

function VisitSummary({ report }: { report: Report }) {
  const { snapshot, totals, warnings, duplicates } = report;
  const counts = [
    { label: "Действующий план", value: totals.active },
    { label: "Выезды выполнены", value: totals.completed, tone: "done" },
    { label: "Осталось объехать", value: totals.pending, tone: "pending" },
  ];
  const details = [
    ["Общий план", totals.planned],
    ["Отчёт отправлен", totals.sent],
    ["Выезд без отчёта", totals.without_report],
    ["На паузе", totals.paused],
    ["Закрыты", totals.closed],
    ["Статус не определён", totals.unknown],
  ] as const;
  const problems = [...warnings, ...duplicates];

  return (
    <section className="visit-summary" aria-labelledby="visit-summary-title">
      <div className="visit-section-heading">
        <div>
          <h2 id="visit-summary-title">
            Сводка · {snapshot.month} {snapshot.year}
            <TitleDot />
          </h2>
          <p>
            Снимок {dateTime(snapshot.captured_at, true)} МСК ·{" "}
            {snapshot.source_kind === "manual-xlsx"
              ? "Загрузка XLSX"
              : "Реестр Google"}
          </p>
        </div>
        <a
          className="button secondary"
          href={`/api${ROOT}/snapshots/${snapshot.id}/docx`}
        >
          <Download size={17} aria-hidden="true" /> Скачать Word
        </a>
      </div>
      <dl className="visit-metrics">
        <div className="visit-metric visit-metric--progress">
          <dt>Выполнение плана</dt>
          <dd>
            {num(totals.completion)}
            <span>%</span>
          </dd>
          <progress
            aria-label="Выполнение плана"
            value={totals.completion}
            max={100}
          />
        </div>
        {counts.map(({ label, value, tone }) => (
          <div
            className={`visit-metric${tone ? ` visit-metric--${tone}` : ""}`}
            key={label}
          >
            <dt>{label}</dt>
            <dd>{num(value)}</dd>
          </div>
        ))}
      </dl>
      <dl className="visit-totals">
        {details.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{num(value)}</dd>
          </div>
        ))}
      </dl>
      {problems.length > 0 && (
        <details className="visit-warnings">
          <summary>Проверка реестра · {problems.length}</summary>
          <ul>
            {problems.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function VisitBreakdown({ report }: { report: Report }) {
  const [dimension, setDimension] = useState<"cities" | "electricians">(
    "cities",
  );
  const groups = report[dimension];
  return (
    <section
      className="panel visit-breakdown"
      aria-labelledby="visit-breakdown-title"
    >
      <div className="visit-section-heading">
        <h2 id="visit-breakdown-title">
          Разбивка выездов
          <TitleDot />
        </h2>
        <div
          className="visit-segment"
          role="group"
          aria-label="Разбивка выездов"
        >
          <button
            type="button"
            aria-pressed={dimension === "cities"}
            onClick={() => setDimension("cities")}
          >
            <MapPin size={15} aria-hidden="true" /> По городам
          </button>
          <button
            type="button"
            aria-pressed={dimension === "electricians"}
            onClick={() => setDimension("electricians")}
          >
            <UsersRound size={15} aria-hidden="true" /> По электрикам
          </button>
        </div>
      </div>
      {groups.length ? (
        <ul className="visit-group-list">
          {groups.map((group) => (
            <li className="visit-group" key={group.name}>
              <div className="visit-group-heading">
                <div>
                  <h3>{group.name}</h3>
                  {group.related.length > 0 && (
                    <p>{group.related.join(", ")}</p>
                  )}
                </div>
                <span
                  className="visit-group-rate"
                  aria-label={`Выполнение: ${num(group.completion)}%`}
                >
                  {num(group.completion)}%
                </span>
              </div>
              <dl className="visit-group-counts">
                <div>
                  <dt>План</dt>
                  <dd>{num(group.active)}</dd>
                </div>
                <div>
                  <dt>Выполнено</dt>
                  <dd>{num(group.completed)}</dd>
                </div>
                <div>
                  <dt>Осталось</dt>
                  <dd>{num(group.pending)}</dd>
                </div>
                <div>
                  <dt>Без отчёта</dt>
                  <dd>{num(group.without_report)}</dd>
                </div>
                {group.unknown > 0 && (
                  <div>
                    <dt>Не определено</dt>
                    <dd>{num(group.unknown)}</dd>
                  </div>
                )}
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <Empty
          title="Нет действующих объектов"
          text="За выбранный месяц в этой разбивке нет выездов."
        />
      )}
    </section>
  );
}

export default function VisitControl() {
  const [period, setPeriod] = useState(moscowPeriod);
  const [sourceAt, setSourceAt] = useState<string | null | undefined>();
  const [sourceUnavailable, setSourceUnavailable] = useState(false);
  const [history, setHistory] = useState<Snapshot[]>([]);
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [reload, setReload] = useState(0);
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState<ActionError | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [comparison, setComparison] = useState<Comparison | null>(null);

  const selectedQuery = new URLSearchParams({
    month: String(period.month),
    year: String(period.year),
  }).toString();
  const compareQuery = new URLSearchParams({ first, last }).toString();

  useEffect(() => {
    const controller = new AbortController();
    api<{ capturedAt: string | null }>(`${ROOT}/source`, {
      signal: controller.signal,
    })
      .then(({ capturedAt }) => setSourceAt(capturedAt))
      .catch(() => {
        if (!controller.signal.aborted) setSourceUnavailable(true);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setLoading(true);
    setHistoryError("");
    async function loadHistory() {
      try {
        const { items } = await api<{ items: Snapshot[] }>(
          `${ROOT}/history?${selectedQuery}`,
          options,
        );
        if (controller.signal.aborted) return;
        setHistory(items);
        if (items[0]) {
          const latest = await api<Report>(
            `${ROOT}/snapshots/${items[0].id}`,
            options,
          );
          if (!controller.signal.aborted) setReport(latest);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setHistoryError(errorText(failure));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void loadHistory();
    return () => controller.abort();
  }, [selectedQuery, reload]);

  function changePeriod(next: Period) {
    setPeriod(next);
    setLoading(true);
    setHistory([]);
    setReport(null);
    setFirst("");
    setLast("");
    setComparison(null);
    setHistoryError("");
    setError(null);
  }

  async function run(nextAction: Action, operation: () => Promise<void>) {
    setAction(nextAction);
    setError(null);
    try {
      await operation();
    } catch (failure) {
      setError({ action: nextAction, message: errorText(failure) });
    } finally {
      setAction(null);
    }
  }

  async function showSavedReport(result: Report) {
    setReport(result);
    setHistory((items) => [
      result.snapshot,
      ...items.filter((snapshot) => snapshot.id !== result.snapshot.id),
    ]);
    try {
      const { items } = await api<{ items: Snapshot[] }>(
        `${ROOT}/history?${selectedQuery}`,
      );
      setHistory(items);
      setHistoryError("");
    } catch (failure) {
      setHistoryError(errorText(failure));
    }
  }

  function refresh() {
    return run("refresh", async () => {
      const result = await post<Report>(`${ROOT}/refresh`, period);
      if (result.sourceAt) {
        setSourceAt(result.sourceAt);
        setSourceUnavailable(false);
      }
      await showSavedReport(result);
    });
  }

  function importXlsx() {
    if (!file) return;
    void run("upload", async () => {
      const form = new FormData();
      form.set("month", String(period.month));
      form.set("year", String(period.year));
      form.set("file", file);
      const result = await api<Report>(`${ROOT}/upload`, {
        method: "POST",
        body: form,
      });
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      await showSavedReport(result);
    });
  }

  const disabled = action !== null || loading;
  const sourceDate = sourceAt ? new Date(sourceAt) : null;
  const stale =
    sourceDate !== null && Date.now() - sourceDate.getTime() > 60 * 60 * 1000;
  const archiveYear =
    sourceDate !== null && moscowPeriod(sourceDate).year !== period.year;
  const canCompare = !!first && !!last && first !== last;

  return (
    <section className="visit-page">
      <PageHead
        eyebrow="ТЕХОТДЕЛ"
        title="Контроль объездов"
        description="План выездов, отчёты и динамика по сохранённым снимкам."
      />

      <section
        className="panel visit-controls"
        aria-label="Период и снимок отчёта"
      >
        <div className="visit-control-fields">
          <label>
            Месяц
            <select
              aria-label="Месяц"
              disabled={action !== null}
              value={period.month}
              onChange={(event) =>
                changePeriod({ ...period, month: Number(event.target.value) })
              }
            >
              {MONTHS.map((month, index) => (
                <option value={index + 1} key={month}>
                  {month}
                </option>
              ))}
            </select>
          </label>
          <label>
            Год
            <select
              aria-label="Год"
              disabled={action !== null}
              value={period.year}
              onChange={(event) =>
                changePeriod({ ...period, year: Number(event.target.value) })
              }
            >
              {YEARS.map((year) => (
                <option value={year} key={year}>
                  {year}
                </option>
              ))}
            </select>
          </label>
          <label className="visit-snapshot-field">
            Снимок отчёта
            <select
              aria-label="Снимок отчёта"
              aria-busy={action === "snapshot" || loading}
              disabled={disabled || !history.length}
              value={report?.snapshot.id ?? ""}
              onChange={(event) => {
                const id = event.target.value;
                if (id)
                  void run("snapshot", async () =>
                    setReport(await api<Report>(`${ROOT}/snapshots/${id}`)),
                  );
              }}
            >
              <option value="" disabled>
                {loading
                  ? "Загрузка архива…"
                  : history.length
                    ? "Выберите снимок"
                    : "За этот период снимков нет"}
              </option>
              <SnapshotOptions history={history} />
            </select>
          </label>
          <button
            type="button"
            className="button primary visit-refresh"
            onClick={refresh}
            disabled={disabled || archiveYear}
          >
            <RefreshCw
              className={action === "refresh" ? "spin" : undefined}
              size={17}
              aria-hidden="true"
            />
            {action === "refresh" ? "Обновляем…" : "Обновить отчёт"}
          </button>
        </div>
        <div className="visit-source">
          <Cloud size={17} aria-hidden="true" />
          <span>
            <strong>Реестр Google</strong>
            <span>
              {sourceAt
                ? `Копия от ${dateTime(sourceAt, true)} МСК`
                : sourceUnavailable
                  ? "Не удалось получить состояние"
                  : sourceAt === null
                    ? "Ожидаем первую копию с цветами"
                    : "Проверяем синхронизацию…"}
            </span>
          </span>
          {sourceAt && (
            <span
              className={`visit-source-badge${stale ? " visit-source-badge--stale" : ""}`}
            >
              {stale ? "Копия старше часа" : "Актуально"}
            </span>
          )}
        </div>
        {archiveYear && (
          <p className="visit-control-note">
            Для {period.year} года выберите снимок из архива или загрузите XLSX.
          </p>
        )}
      </section>

      {(error?.action === "refresh" || error?.action === "snapshot") && (
        <Notice tone="error">{error.message}</Notice>
      )}
      {historyError && (
        <Notice tone="error">
          Архив отчётов. {historyError}{" "}
          <button
            type="button"
            className="text-button"
            disabled={disabled}
            onClick={() => setReload((count) => count + 1)}
          >
            Повторить загрузку
          </button>
        </Notice>
      )}
      {report && <VisitSummary report={report} />}
      <div className="visit-layout">
        {report ? (
          <VisitBreakdown report={report} />
        ) : (
          <section className="panel visit-placeholder" aria-busy={loading}>
            {loading ? (
              <div className="loading" role="status">
                <LoaderCircle className="spin" size={20} /> Загружаем отчёт…
              </div>
            ) : (
              <Empty
                title={
                  historyError
                    ? "Сводка недоступна"
                    : "За этот период ещё нет отчёта"
                }
                text={
                  historyError
                    ? "Повторите загрузку или обновите отчёт из реестра."
                    : "Обновите отчёт из Google или загрузите реестр в XLSX."
                }
              />
            )}
          </section>
        )}

        <aside className="visit-tools" aria-label="Архив и импорт">
          <section className="panel visit-tool">
            <div className="visit-tool-heading">
              <History size={19} aria-hidden="true" />
              <h2>
                Сравнить снимки
                <TitleDot />
              </h2>
            </div>
            {history.length < 2 ? (
              <p>
                {loading
                  ? "Загружаем архив…"
                  : "Для сравнения нужны два снимка за выбранный период."}
              </p>
            ) : (
              <div className="visit-tool-content">
                <label>
                  Первый снимок
                  <select
                    aria-label="Первый снимок"
                    disabled={disabled}
                    value={first}
                    onChange={(event) => {
                      setFirst(event.target.value);
                      setComparison(null);
                    }}
                  >
                    <option value="">Выберите снимок</option>
                    <SnapshotOptions history={history} />
                  </select>
                </label>
                <label>
                  Второй снимок
                  <select
                    aria-label="Второй снимок"
                    disabled={disabled}
                    value={last}
                    onChange={(event) => {
                      setLast(event.target.value);
                      setComparison(null);
                    }}
                  >
                    <option value="">Выберите снимок</option>
                    <SnapshotOptions history={history} />
                  </select>
                </label>
                <button
                  type="button"
                  className="button secondary"
                  disabled={disabled || !canCompare}
                  onClick={() =>
                    void run("compare", async () => {
                      setComparison(
                        await api<Comparison>(
                          `${ROOT}/compare?${compareQuery}`,
                        ),
                      );
                    })
                  }
                >
                  <GitCompareArrows size={16} aria-hidden="true" />{" "}
                  {action === "compare" ? "Сравниваем…" : "Сравнить"}
                </button>
                {error?.action === "compare" && (
                  <Notice tone="error">{error.message}</Notice>
                )}
                {comparison && (
                  <div className="visit-comparison">
                    <p>{comparison.text}</p>
                    <a
                      className="button secondary"
                      href={`/api${ROOT}/compare/docx?${compareQuery}`}
                    >
                      <Download size={16} aria-hidden="true" /> Скачать динамику
                      Word
                    </a>
                  </div>
                )}
              </div>
            )}
          </section>
          <details className="panel visit-tool visit-import">
            <summary>
              <FileSpreadsheet size={19} aria-hidden="true" />
              <span>Загрузить XLSX</span>
              <ChevronDown size={17} aria-hidden="true" />
            </summary>
            <div className="visit-tool-content">
              <p>
                Файл реестра с цветами, до 20 МБ. Снимок сохранится за выбранный
                месяц.
              </p>
              <label>
                Файл реестра
                <input
                  ref={fileInput}
                  type="file"
                  accept=".xlsx"
                  disabled={disabled}
                  onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                />
              </label>
              <button
                type="button"
                className="button secondary"
                disabled={disabled || !file}
                onClick={importXlsx}
              >
                <ClipboardCheck size={16} aria-hidden="true" />{" "}
                {action === "upload" ? "Сохраняем…" : "Сохранить снимок"}
              </button>
              {error?.action === "upload" && (
                <Notice tone="error">{error.message}</Notice>
              )}
            </div>
          </details>
        </aside>
      </div>
    </section>
  );
}
