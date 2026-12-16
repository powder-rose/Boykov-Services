import { sizeText } from "../photo-pdf/files";

export type Report = {
  id: string;
  demo: number;
  added: number;
  duplicates: number;
  skipped: number;
  created: number;
  original: number;
  bytes: number;
};

type Props = {
  reports: Report[];
  sync: () => void;
  busy: boolean;
  issue: string;
};

export function ReportLog({ reports, sync, busy, issue }: Props) {
  const last = reports[0];
  return (
    <section className="pl-reports">
      <div className="pl-head">
        <div>
          <h2>Импорт фотографий из писем</h2>
          <p>
            Агент проверяет почту автоматически. Для вставки в статью одобрите
            снимок и проверьте ALT.
          </p>
        </div>
        <button className="button secondary" disabled={busy} onClick={sync}>
          Обновить
        </button>
      </div>
      {issue && <p role="alert">{issue}</p>}
      {last && (
        <details>
          <summary>
            {last.demo ? "Тестовое письмо" : "Последний отчёт"} · добавлено{" "}
            {last.added} · дублей {last.duplicates} · пропущено {last.skipped}
          </summary>
          <p>
            {last.demo
              ? "В тестовом письме использованы иллюстрации NWDelectricity и готовые описания."
              : "Новые фотографии из писем ждут проверки. Заполните ALT вручную или запросите описание у ИИ."}
          </p>
          {reports.map((r) => (
            <div key={r.id} className="pl-log">
              <time>{new Date(r.created).toLocaleString("ru-RU")}</time>
              <span>
                {r.demo ? "Пример" : "Письмо"} · добавлено {r.added} · дублей{" "}
                {r.duplicates} · пропущено {r.skipped}
              </span>
              <span>
                {r.added
                  ? sizeText(r.original) + " → " + sizeText(r.bytes)
                  : "Без новых фото"}
              </span>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
