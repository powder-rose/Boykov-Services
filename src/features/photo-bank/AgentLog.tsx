import { useEffect, useState } from "react";

export type Activity = {
  model?: string;
  photo: string;
  started: number;
  stage:
    | "preview"
    | "vision"
    | "manual"
    | "select"
    | "compare"
    | "generate"
    | "verify";
};
export type AgentEvent = {
  seq: number;
  photo: string;
  created: number;
  event: string;
  duration: number;
  retry: number;
};

const clock = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "Europe/Moscow",
});
const seconds = (ms: number) =>
  (Math.max(0, ms) / 1000).toLocaleString("ru-RU", {
    maximumFractionDigits: 1,
  }) + " с";
const stage = {
  generate: "Создание иллюстрации для NWD",
  verify: "Проверка сюжета и подготовка ALT для NWD",
  compare: "Сравнение похожих кадров",
  preview: "Подготовка превью",
  vision: "Подбор ALT и проверка сюжета",
  manual: "Повторная генерация ALT",
  select: "Подбор к разделам статьи",
};
const outcome: Record<string, string> = {
  sunburst: "Sunburst · создание и подготовка WebP",
  scene_check: "Проверка сюжета, ALT и сохранение",
  generated: "Иллюстрация и ALT готовы · всего",
  rejected: "Иллюстрация не прошла проверку",
  duplicate: "Генератор вернул точную копию снимка из фотобанка",
  mismatch: "Иллюстрация не соответствует теме или действию раздела",
  filtered: "Проверка отклонила содержание иллюстрации",
  full: "В фотобанке недостаточно места",
  unavailable: "Нет доступа к модели",
  limited: "Шлюз ограничил число запросов",
  failed: "Не удалось создать или проверить иллюстрацию",
  keep: "Доступно в NWD",
  checked: "Превью проверено",
  manual: "Не удалось получить ALT",
  ignored: "Пропущено после изменения",
  retry: "Сбой · повтор",
  limit: "Лимит ИИ · повтор",
  denied: "Нет доступа · повтор",
  selected: "Подбор для статьи готов",
  described: "Новый ALT предложен",
  error: "Ошибка запроса",
};
const failureLabels: Record<string, string> = {
  TIMEOUT: "истекло время ожидания",
  NETWORK: "нет связи со шлюзом",
  OUTPUT_LIMIT: "превышен лимит ответа",
  BAD_RESPONSE: "некорректный ответ шлюза",
  INVALID_ALT: "ответ не содержит подходящего ALT",
  FAILED: "ошибка обработки",
};

function eventLabel(event: string) {
  if (Object.hasOwn(outcome, event)) return outcome[event];
  const [type, name, code] = event.split(":");
  if (type !== "image" && type !== "alt") return "Обработано";
  const stage = type === "image" ? name : "Проверка ALT";
  const reason = type === "image" ? code : name;
  if (!reason) return stage + " · создание и подготовка WebP";
  return (
    stage +
    " · " +
    (reason.startsWith("HTTP_")
      ? "шлюз вернул HTTP " + reason.slice(5)
      : failureLabels[reason] || "ошибка обработки")
  );
}

const loadReason: Record<string, string> = {
  initial: "Стартовый режим",
  fast: "Быстрые ответы",
  slowCall: "Ожидание долгого ответа",
  slower: "Замедление шлюза",
  throttle: "Ограничение шлюза",
  errors: "Ошибки связи",
  recovery: "Восстановление",
};
export type Estimate = { remainingMs?: number; waitMs?: number };

function forecast(estimate: Estimate, elapsed: number) {
  const { waitMs, remainingMs } = estimate;
  if (!waitMs && !remainingMs) return "Рассчитываем время…";
  const left = Math.ceil(((waitMs || remainingMs || 0) - elapsed) / 1000);
  if (left <= 0) return waitMs ? "Возобновляем работу…" : "Уточняем время…";
  const minutes = Math.floor(left / 60);
  const duration =
    (minutes ? minutes + " мин " : "") + (left % 60 ? (left % 60) + " с" : "");
  return (waitMs ? "Повтор через " : "Примерно ") + duration.trim();
}

type Props = {
  pace?: { limit: number; reason: string };
  estimate?: Estimate;
  current: Activity[];
  events: AgentEvent[];
  pending: number;
  archive: number;
  automatic: boolean;
  labels: Record<string, string>;
  photos: Set<string>;
  view: (id: string) => void;
};
export function AgentLog({
  pace,
  estimate,
  current,
  events,
  pending,
  archive,
  automatic,
  labels,
  photos,
  view,
}: Props) {
  const [now, setNow] = useState(Date.now);
  const [received, setReceived] = useState(Date.now);
  const running = current.length > 0;
  const ticking = running || Boolean(estimate?.waitMs);
  useEffect(() => {
    setReceived(Date.now());
  }, [estimate]);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const link = (id: string) =>
    !id ? null : photos.has(id) ? (
      <button
        type="button"
        className="pl-activity-id"
        aria-label={"Посмотреть снимок " + id.slice(0, 8)}
        onClick={() => view(id)}
      >
        № {id.slice(0, 8)}
      </button>
    ) : (
      <span>Снимок удалён</span>
    );
  return (
    <section className="pl-agent" aria-label="Работа ИИ-агента">
      <div className="pl-agent-heading">
        <strong>
          <span data-running={running} />
          ИИ-агент
        </strong>
        <span>
          {running
            ? "В работе · " + current.length
            : pending
              ? "Ожидает обработки"
              : automatic
                ? "Ожидает новых фото"
                : "Автоотбор выключен"}
        </span>
        {automatic && pace && (
          <span>
            Лимит запросов · {pace.limit} ({loadReason[pace.reason] || "авто"})
          </span>
        )}
        {!!pending && (
          <span>
            Осталось · {pending}
            {archive ? " · из архива " + archive : ""}
          </span>
        )}
        {automatic && !!pending && estimate && (
          <span>{forecast(estimate, Math.max(0, now - received))}</span>
        )}
      </div>
      {current.map((a, index) => (
        <div
          className="pl-activity"
          key={a.stage + a.photo + a.started + "-" + index}
        >
          <span>{link(a.photo)}</span>
          <span>
            {a.stage === "generate" && a.model ? a.model + " · " : ""}
            {stage[a.stage]}
          </span>
          <time>{seconds(now - a.started)}</time>
        </div>
      ))}
      <details>
        <summary>
          Журнал ИИ-агента{events.length ? " · " + events.length : ""}
        </summary>
        {!events.length ? (
          <p>Пока нет завершённых задач.</p>
        ) : (
          <div className="pl-events">
            <p>Время по Москве. Нажмите на номер для просмотра фотографии.</p>
            {events.map((e) => (
              <div className="pl-activity" key={e.seq}>
                <div>
                  <time>{clock.format(e.created)}</time> {link(e.photo)}
                </div>
                <span>
                  {labels[e.event]
                    ? "Отсев · " + labels[e.event]
                    : e.event === "keep" && !automatic
                      ? "ALT готов"
                      : eventLabel(e.event)}
                  {e.retry > 0 && " в " + clock.format(e.retry)}
                </span>
                <time>{seconds(e.duration)}</time>
              </div>
            ))}
          </div>
        )}
      </details>
    </section>
  );
}
