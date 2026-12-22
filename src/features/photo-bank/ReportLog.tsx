import { sizeText } from "../photo-pdf/files";

export type Report = {
  id: string;
  demo: number;
  added: number;
  duplicates: number;
  skipped: number;
  skipReasons?: Record<string, number>;
  created: number;
  original: number;
  bytes: number;
};

const reasons: Record<string, string> = {
  small: "Слишком маленькое изображение",
  banner: "Узкий баннер",
  empty: "Пустое вложение",
  size: "Больше 18 МиБ",
  resolution: "Больше 32 мегапикселей",
  animation: "Анимация",
  format: "Формат не распознан",
  decode: "Не удалось прочитать изображение",
  encoding: "Ошибка кодировки вложения",
  budget: "Не удалось сжать до 320 КиБ",
  mime: "Ошибка структуры письма",
};

function skipSummary(item: Report) {
  return Object.entries(item.skipReasons ?? {})
    .filter(([key, n]) => Object.hasOwn(reasons, key) && n > 0)
    .map(([key, n]) => reasons[key] + " — " + n)
    .join(" · ");
}

type Props = {
  automatic: boolean;
  reports: Report[];
  sync: () => void;
  busy: boolean;
};

export function ReportLog({ automatic, reports, sync, busy }: Props) {
  const last = reports[0];
  return (
    <section className="pl-reports">
      <div className="pl-head">
        <div>
          <h2>Импорт фотографий из писем</h2>
          <p>
            Письма проверяются автоматически.{" "}
            {automatic
              ? "ИИ готовит ALT и сразу открывает подходящие снимки для редактора NWD."
              : "Для вставки нужны ALT и одобрение."}
          </p>
        </div>
        <button className="button secondary" disabled={busy} onClick={sync}>
          Обновить
        </button>
      </div>
      {last && (
        <details>
          <summary>
            {last.demo ? "Тестовое письмо" : "Последний отчёт"} · добавлено{" "}
            {last.added} · дублей {last.duplicates} · пропущено {last.skipped}
          </summary>
          {last.skipped > 0 && skipSummary(last) && (
            <p>
              <strong>Причины пропуска в последнем письме</strong>
              <br />
              {skipSummary(last)}
            </p>
          )}
          <p>
            {last.demo
              ? "В тестовом письме использованы иллюстрации NWDelectricity и готовые описания."
              : automatic
                ? "Печати, пустые светильники и другие неподходящие кадры можно вернуть из отсева."
                : "Введите ALT или запросите описание у ИИ."}
          </p>
          {reports.map((r) => (
            <div key={r.id} className="pl-log">
              <time>{new Date(r.created).toLocaleString("ru-RU")}</time>
              <span>
                {r.demo ? "Пример" : "Письмо"} · добавлено {r.added} · дублей{" "}
                {r.duplicates} · пропущено {r.skipped}
                {r !== last && skipSummary(r) && (
                  <>
                    <br />
                    {skipSummary(r)}
                  </>
                )}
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
