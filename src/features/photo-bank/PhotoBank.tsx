import { useEffect, useRef, useState } from "react";
import {
  AgentLog,
  type Activity,
  type AgentEvent,
  type Estimate,
} from "./AgentLog";
import { ReportLog, type Report } from "./ReportLog";
import { api, errorText } from "../../api";
import { sizeText } from "../photo-pdf/files";
import { compressWebp } from "./webp";
import "./bank.css";

type Photo = {
  series?: string;
  seriesSize?: number;
  visualPending?: boolean;
  visualUnavailable?: boolean;
  category: string;
  agent?: string;
  protected: number;
  source: string;
  id: string;
  width: number;
  height: number;
  alt: string;
  size: number;
  approved: number;
};
type Catalog = {
  comparison?: {
    groups: number;
    alternatives: number;
    pending: number;
    unavailable: number;
  };
  revision?: string;
  activity?: Activity[];
  pace?: { limit: number; reason: string };
  estimate?: Estimate;
  events?: AgentEvent[];
  removed: number;
  items: Photo[];
  used: number;
  limit: number;
  reports: Report[];
  issue: string;
  agent: boolean;
  automatic: boolean;
  processing: string[];
  vision: boolean;
  model: string | null;
};
const path = "/photo-bank";
type Suggestion = { review: boolean; alt: string; reason?: string };
type Description = Suggestion | { ticket: string };

async function requestAlt(id: string, signal: AbortSignal) {
  const url = path + "/" + id + "/describe";
  let reply = await api<Description>(url, {
    method: "POST",
    body: JSON.stringify({ confirmPhoto: id, defer: true }),
    signal,
  });
  let wait = 350;
  while ("ticket" in reply) {
    await new Promise((resolve) => window.setTimeout(resolve, wait));
    wait = Math.min(wait + 200, 1500);
    signal.throwIfAborted();
    reply = await api<Description>(
      url + "/" + encodeURIComponent(reply.ticket) + "?wait=1",
      { signal },
    );
  }
  return reply;
}

const reasons: Record<string, string> = {
  document: "Возможно, документ",
  private: "Возможны личные данные",
  unrelated: "Не по теме",
  marking: "Печать или маркировка",
  lamp: "Лампа без контекста",
  unclear: "Неясный кадр",
};
const hidden = (p: Photo) => Boolean(reasons[p.category]);

export default function PhotoBank() {
  const [bank, setBank] = useState<Catalog>();
  const [message, setMessage] = useState("");
  const [notices, setNotices] = useState<Record<string, string>>({});
  function clearNotice(id: string) {
    setNotices((old) => {
      const next = { ...old };
      delete next[id];
      return next;
    });
  }
  const [busy, setBusy] = useState(false);
  const [describing, setDescribing] = useState<string>();
  const altRequest = useRef<AbortController | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [reason, setReason] = useState("");
  const [uploadPreference, setAutoUpload] = useState<boolean>();
  const autoUpload = uploadPreference ?? Boolean(bank?.automatic);
  const input = useRef<HTMLInputElement>(null);
  const viewer = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<Photo>();
  const job = useRef<AbortController | null>(null);
  const draft = useRef(new Map<string, string>());
  const request = useRef(0);
  async function refresh(sync = false) {
    const id = ++request.current;
    const data = await api<Catalog>(
      sync ? path + "/sync" : path,
      sync ? { method: "POST" } : {},
    );
    if (id !== request.current) return;
    data.items.forEach((p) => {
      if (!p.approved) p.alt = draft.current.get(p.id) ?? p.alt;
    });
    setBank(data);
    return data.revision;
  }
  useEffect(() => {
    if (busy) return;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    async function listen(signal: AbortSignal) {
      let revision: string | undefined;
      while (!signal.aborted) {
        try {
          if (!revision) {
            revision = await refresh();
            if (signal.aborted) return;
          }
          if (revision) {
            const reply = await api<{ revision: string }>(
              path + "/changes?since=" + encodeURIComponent(revision),
              { signal },
            );
            if (signal.aborted) return;
            if (reply.revision !== revision) revision = undefined;
            // Group fast completions and avoid tight loops behind a proxy.
            await new Promise((resolve) => {
              timer = window.setTimeout(resolve, 150);
            });
          } else {
            await new Promise((resolve) => {
              timer = window.setTimeout(resolve, 3000);
            });
          }
        } catch (e) {
          if (signal.aborted) return;
          revision = undefined;
          setMessage(errorText(e));
          await new Promise((resolve) => {
            timer = window.setTimeout(resolve, 3000);
          });
        }
      }
    }
    function stop() {
      request.current++;
      controller?.abort();
      window.clearTimeout(timer);
    }
    function resume() {
      stop();
      if (document.hidden) return;
      controller = new AbortController();
      void listen(controller.signal);
    }
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", resume);
    };
  }, [busy]);
  useEffect(
    () => () => {
      job.current?.abort();
      altRequest.current?.abort();
    },
    [],
  );
  async function sync() {
    setBusy(true);
    try {
      await refresh(true);
      setMessage("Фотобанк обновлён.");
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function queue(ids: string[]) {
    const { queued } = await api<{ queued: number }>(path + "/prepare", {
      method: "POST",
      body: JSON.stringify({ confirmPreviews: true, ids }),
    });
    return queued;
  }
  async function prepare(photos: Photo[]) {
    const ids = photos.slice(0, 100).map((p) => p.id);
    if (
      busy ||
      !ids.length ||
      !window.confirm(
        "Подготовить ALT для " +
          ids.length +
          " снимков без описания? Подходящие превью уйдут на ai.d1n0tf.ru. Отправляйте только разрешённые фотографии. При включённом автоотборе подходящие снимки станут доступны в редакторе автоматически.",
      )
    )
      return;
    setBusy(true);
    try {
      const queued = await queue(ids);
      setMessage("В очереди на ALT — " + queued + ". Можно закрыть страницу.");
      await refresh();
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function upload(batch: File[]) {
    if (!batch.length || busy) return;
    if (batch.length > 100)
      return setMessage("Выберите до 100 снимков за один раз.");
    setBusy(true);
    const controller = new AbortController();
    job.current = controller;
    let original = 0,
      added = 0,
      size = 0,
      duplicates = 0;
    const errors: string[] = [];
    const prepareNow = autoUpload && bank?.vision;
    let queued = 0;
    const pending: string[] = [];
    setFilter("all");
    setSearch("");
    for (const [index, file] of batch.entries()) {
      if (controller.signal.aborted) break;
      setMessage("Сжатие и загрузка · " + (index + 1) + " из " + batch.length);
      try {
        const body = await compressWebp(file, controller.signal);
        const headers = {
          "Content-Type": "image/webp",
          ...(prepareNow ? { "X-Prepare-ALT": "1" } : {}),
        };
        const result = await api<{
          duplicate: boolean;
          photo: Photo;
          queued?: number;
        }>(path, {
          method: "POST",
          body,
          headers,
          signal: controller.signal,
        });
        if (result.duplicate) duplicates++;
        else {
          if (result.queued) queued++;
          else if (prepareNow) pending.push(result.photo.id);
          original += file.size;
          added++;
          size += body.size;
        }
      } catch (e) {
        if (controller.signal.aborted) break;
        errors.push(file.name + " — " + errorText(e));
      }
    }
    const result = [
      controller.signal.aborted ? "Остановлено" : "Готово",
      "Добавлено " + added,
      "Дублей " + duplicates,
      sizeText(original) + " → " + sizeText(size),
      ...(errors.length ? ["Ошибок " + errors.length, errors[0]] : []),
    ];
    try {
      // Older servers only support the explicit batch endpoint.
      if (pending.length && !controller.signal.aborted)
        queued += await queue(pending);
      if (queued) result.push("Передано на подготовку ALT — " + queued);
      await refresh();
    } catch (e) {
      result.push(errorText(e));
    }
    job.current = null;
    setMessage(result.join(" · "));
    setBusy(false);
  }
  function setAlt(id: string, alt: string) {
    draft.current.set(id, alt);
    setBank(
      (old) =>
        old && {
          ...old,
          items: old.items.map((p) => (p.id === id ? { ...p, alt } : p)),
        },
    );
  }
  async function describe(p: Photo) {
    if (
      busy ||
      altRequest.current ||
      !bank?.vision ||
      !window.confirm(
        "Отправить уменьшенное превью на ai.d1n0tf.ru для нового ALT? Убедитесь, что на фото нет закрытых сведений.",
      )
    )
      return;
    const controller = new AbortController();
    altRequest.current = controller;
    setDescribing(p.id);
    try {
      setMessage("ИИ готовит описание. Можно продолжать работу.");
      const result = await requestAlt(p.id, controller.signal);
      if (controller.signal.aborted) return;
      if (result.review && !result.alt) {
        setNotices((old) => ({
          ...old,
          [p.id]:
            result.reason ||
            "Модель запросила проверку без указания причины. Проверьте фото и при необходимости введите ALT вручную.",
        }));
        setMessage(
          "Требуется проверка. Подробности в карточке снимка. ALT не изменён.",
        );
        return;
      }
      if (result.review)
        setNotices((old) => ({
          ...old,
          [p.id]: result.reason || "Проверьте, подходит ли снимок к статье.",
        }));
      else clearNotice(p.id);
      if (p.approved) {
        if (
          !window.confirm(
            "Предложенный ALT для снимка:\n\n" +
              result.alt +
              "\n\nЗаменить текущий ALT? Подписи в уже вставленных фотографиях останутся прежними.",
          )
        ) {
          setMessage("Сохранена прежняя подпись.");
          return;
        }
        await api(path + "/" + p.id, {
          method: "PATCH",
          body: JSON.stringify({ alt: result.alt, approved: true }),
        });
        setMessage("Описание обновлено.");
        return;
      }
      setAlt(p.id, result.alt);
      setMessage(
        "Предложен новый ALT. Для ручного допуска проверьте описание.",
      );
    } catch (e) {
      if (!controller.signal.aborted) setMessage(errorText(e));
    } finally {
      altRequest.current = null;
      setDescribing(undefined);
    }
  }
  async function review(p: Photo, remove = false) {
    if (
      remove &&
      !window.confirm(
        "Удалить WebP из фотобанка? Сохранённые в NWD копии останутся доступны.",
      )
    )
      return;
    setBusy(true);
    try {
      await api(
        path + "/" + p.id,
        remove
          ? { method: "DELETE" }
          : {
              method: "PATCH",
              body: JSON.stringify({ alt: p.alt, approved: !p.approved }),
            },
      );
      draft.current.delete(p.id);
      if (remove || !p.approved) clearNotice(p.id);
      setBank(
        (old) =>
          old && {
            ...old,
            used: old.used - (remove ? p.size : 0),
            items: old.items.flatMap((x) =>
              x.id !== p.id
                ? [x]
                : remove
                  ? []
                  : [{ ...x, approved: Number(!p.approved) }],
            ),
          },
      );
      setMessage(
        remove
          ? "Снимок удалён."
          : p.approved
            ? "Снимок снят с одобрения."
            : "Снимок доступен в редакторе.",
      );
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function exclude(p: Photo) {
    setBusy(true);
    try {
      await api(path + "/" + p.id + "/exclude", { method: "POST", body: "{}" });
      await refresh();
      setMessage("Фото в отсеве. Его можно вернуть.");
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function protect(p: Photo) {
    if (
      hidden(p) &&
      !window.confirm(
        "Проверили снимок? Вернуть его в основной список и защитить от очистки?",
      )
    )
      return;
    setBusy(true);
    try {
      await api(path + "/" + p.id + "/protect", { method: "POST", body: "{}" });
      await refresh();
      if (hidden(p) || filter === "waiting") {
        setFilter("review");
        setSearch("");
      }
      setMessage(
        "Фото защищено от очистки. Для редактора его нужно отдельно одобрить.",
      );
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const all = bank?.items || [];
  const active = new Set(bank?.processing || []);
  const waiting = (p: Photo) =>
    (bank?.automatic && (p.agent === "new" || p.agent === "archive")) ||
    (!p.approved &&
      !p.alt &&
      (active.has(p.id) || (bank?.vision && p.category === "requested")));
  const state = (p: Photo) =>
    waiting(p)
      ? "waiting"
      : hidden(p)
        ? "excluded"
        : p.approved
          ? "approved"
          : "review";
  const tabs = [
    ["all", "Все без отсева"],
    ["review", bank?.automatic ? "Вручную" : "К проверке"],
    ["waiting", "В работе"],
    ["approved", "Одобрено"],
    ...(bank?.comparison?.groups || filter === "similar"
      ? [["similar", "Похожие"]]
      : []),
    ["excluded", "Отсев"],
  ];
  const matches = (p: Photo, f: string) =>
    f === "all"
      ? !hidden(p)
      : f === "similar"
        ? Boolean(p.series && p.approved)
        : state(p) === f;
  const needle = search.toLowerCase().trim().replace(/ё/g, "е");
  const visible = all.filter(
    (p) =>
      matches(p, filter) &&
      (filter !== "excluded" || !reason || p.category === reason) &&
      (p.alt + " " + (reasons[p.category] || ""))
        .toLowerCase()
        .replace(/ё/g, "е")
        .includes(needle),
  );
  if (filter === "similar") {
    visible.sort(
      (a, b) =>
        a.series!.localeCompare(b.series!) ||
        Number(b.id === b.series) - Number(a.id === a.series),
    );
  }
  const missing = visible.filter(
    (p) =>
      state(p) === "review" &&
      !p.alt &&
      !draft.current.has(p.id) &&
      !describing,
  );
  return (
    <section className="photo-lab">
      <div className="pl-head">
        <div>
          <h1>ИИ-фотобанк</h1>
          <p>
            {bank?.automatic
              ? "ИИ пишет ALT и открывает подходящие снимки для редактора"
              : bank?.vision
                ? "ИИ доступен по запросу"
                : "ИИ отключён"}{" "}
            · Статьи NWDElectricity не меняются
          </p>
        </div>
        <a
          className="button secondary"
          target="_blank"
          rel="noopener noreferrer"
          href="https://nwdelectricity.ru/redaktsiya/index.php?new=1"
        >
          Редактор NWD
        </a>
        <button
          className="button primary"
          disabled={!bank || busy}
          onClick={() => input.current?.click()}
        >
          Добавить фото
        </button>
        <input
          hidden
          ref={input}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/avif,image/bmp"
          onChange={(e) => {
            void upload(Array.from(e.target.files || []));
            e.target.value = "";
          }}
        />
      </div>
      <div className="pl-tools">
        {bank?.vision && (
          <label className="pl-auto">
            <input
              type="checkbox"
              checked={autoUpload}
              disabled={busy}
              onChange={(e) => setAutoUpload(e.target.checked)}
            />
            ALT и отбор для загрузок с компьютера через ai.d1n0tf.ru
          </label>
        )}
        <details className="pl-summary">
          <summary>
            {bank?.agent ? "Импорт и хранилище" : "Хранилище"}{" "}
            {bank &&
              " · " + sizeText(bank.used) + " из " + sizeText(bank.limit)}
          </summary>
          <div className="pl-space">
            <div>
              <strong>
                {bank
                  ? sizeText(bank.used) + " из " + sizeText(bank.limit)
                  : "Проверка хранилища…"}
              </strong>
              <p>
                WebP до 320 КБ · При заполнении сначала удаляется отсев, затем
                старые незащищённые фото из почты. Удалено автоматически —{" "}
                {bank?.removed ?? 0}.
              </p>
            </div>
            {bank && (
              <meter
                value={bank.used}
                max={bank.limit}
                aria-label="Занято фотографиями"
              />
            )}
          </div>
          {bank?.agent && (
            <ReportLog
              automatic={bank.automatic}
              reports={bank.reports}
              busy={busy}
              sync={sync}
            />
          )}
        </details>
      </div>
      {bank &&
      (bank.automatic || bank.events?.length || bank.activity?.length) ? (
        <AgentLog
          current={bank.activity || []}
          pace={bank.pace}
          estimate={bank.estimate}
          events={bank.events || []}
          automatic={bank.automatic}
          pending={all.filter(waiting).length}
          archive={
            all.filter((p) => p.agent === "archive" && waiting(p)).length
          }
          labels={reasons}
          photos={new Set(all.map((p) => p.id))}
          view={(id) => {
            const shot = all.find((p) => p.id === id);
            if (shot) {
              setDetail(shot);
              viewer.current?.showModal();
            }
          }}
        />
      ) : null}
      {bank?.issue && <p role="alert">{bank.issue}</p>}
      {job.current && busy && (
        <button
          className="button secondary"
          onClick={() => job.current?.abort()}
        >
          Остановить загрузку
        </button>
      )}
      <div role="status">{message}</div>
      {bank?.comparison &&
        (bank.comparison.groups > 0 ||
          bank.comparison.pending > 0 ||
          bank.comparison.unavailable > 0) && (
          <div className="pl-comparison">
            {bank.comparison.groups > 0 && (
              <span>
                Серий похожих фото · {bank.comparison.groups}. Для автоподбора
                оставлен лучший кадр каждой серии. Остальные доступны вручную.
              </span>
            )}
            {bank.comparison.pending > 0 && (
              <span>
                Сравниваем одобренные фото · осталось {bank.comparison.pending}
              </span>
            )}
            {bank.comparison.unavailable > 0 && (
              <span>
                Только для ручного выбора, сравнить не удалось ·{" "}
                {bank.comparison.unavailable}
              </span>
            )}
          </div>
        )}
      <div className="pl-toolbar">
        <div className="pl-tabs" role="group" aria-label="Статус фотографий">
          {tabs.map(([id, label]) => (
            <button
              type="button"
              key={id}
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
                setReason("");
              }}
            >
              {label} <span>{all.filter((p) => matches(p, id)).length}</span>
            </button>
          ))}
        </div>
        <div className="pl-controls">
          <input
            type="search"
            aria-label="Поиск по описанию"
            placeholder="Поиск по описанию"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {filter === "excluded" && (
            <select
              aria-label="Причина отсева"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            >
              <option value="">Все причины</option>
              {Object.entries(reasons).map(([id, label]) => (
                <option key={id} value={id}>
                  {label} ({all.filter((p) => p.category === id).length})
                </option>
              ))}
            </select>
          )}
          {bank?.vision && missing.length > 0 && (
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => void prepare(missing)}
            >
              Подготовить ALT · {Math.min(100, missing.length)}
            </button>
          )}
        </div>
      </div>
      {bank && visible.length === 0 && (
        <div className="pl-empty">
          <h2>
            {bank.items.length
              ? "Здесь пока нет снимков"
              : "Добавьте фотографии"}
          </h2>
          <p>
            {filter === "waiting"
              ? bank?.automatic
                ? "Готовые снимки доступны в разделе «Одобрено» или в отсеве."
                : "После подготовки ALT снимок можно одобрить вручную."
              : "Проверьте фильтр и строку поиска."}
          </p>
        </div>
      )}
      <dialog
        ref={viewer}
        className="pl-viewer"
        aria-label="Просмотр фотографии"
        onClose={() => setDetail(undefined)}
      >
        {detail && (
          <>
            <div className="pl-head">
              <div>
                <b>{detail.alt || "Проверка фотографии"}</b>
                <p>
                  {detail.width} × {detail.height} · {sizeText(detail.size)}
                </p>
              </div>
              <button
                className="button secondary"
                onClick={() => viewer.current?.close()}
              >
                Закрыть
              </button>
            </div>
            <p>
              Фото с сотрудниками подходят. Перед одобрением проверьте, нет ли в
              кадре адресов, документов и конфиденциальной маркировки.
            </p>
            <div className="pl-zoom">
              <img
                src={"/api/photo-bank/" + detail.id}
                alt={detail.alt || "Просмотр фотографии"}
              />
            </div>
          </>
        )}
      </dialog>
      <div className="pl-grid">
        {visible.map((p) => (
          <article key={p.id} data-stage={state(p)}>
            <button
              type="button"
              className="pl-open"
              aria-label={"Увеличить фото. " + p.alt}
              onClick={() => {
                setDetail(p);
                viewer.current?.showModal();
              }}
            >
              <img
                loading="lazy"
                src={"/api/photo-bank/" + p.id}
                alt={p.alt || "Снимок на проверке"}
              />
            </button>
            <div>
              {p.source === "generated" && <div>Создано ИИ · Sunburst</div>}
              <b>
                {waiting(p)
                  ? active.has(p.id)
                    ? "ИИ проверяет фото…"
                    : "В очереди"
                  : reasons[p.category] ||
                    (p.approved
                      ? p.agent === "done"
                        ? "Одобрено ИИ"
                        : "Одобрено"
                      : active.has(p.id)
                        ? "ИИ готовит ALT…"
                        : waiting(p)
                          ? "В очереди"
                          : p.alt
                            ? "ALT готов"
                            : "Нужен ALT")}
              </b>{" "}
              · {p.width} × {p.height} · {sizeText(p.size)}
            </div>
            {p.visualUnavailable && !!p.approved && (
              <div className="pl-notice">
                Недостаточно данных для сравнения. Доступно вручную.
              </div>
            )}
            {p.series && !!p.approved && (
              <div className="pl-series" data-best={p.series === p.id}>
                {p.series === p.id ? (
                  <b>Лучший кадр из {p.seriesSize}</b>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      const best = all.find(
                        (x) => x.id === p.series && x.approved,
                      );
                      if (best) {
                        setDetail(best);
                        viewer.current?.showModal();
                      }
                    }}
                  >
                    Похожий кадр · показать лучший
                  </button>
                )}
                <span>Серия {p.series.slice(0, 6)}</span>
              </div>
            )}
            {hidden(p) && (
              <div className="pl-notice" role="status">
                Исключено из подбора. Проверьте фото крупно перед возвратом.
              </div>
            )}
            <textarea
              rows={3}
              aria-label="Описание ALT"
              placeholder={
                waiting(p)
                  ? "Описание появится автоматически"
                  : "Что изображено на снимке?"
              }
              disabled={
                busy ||
                describing === p.id ||
                !!p.approved ||
                hidden(p) ||
                !!waiting(p)
              }
              maxLength={300}
              value={p.alt}
              onChange={(e) => setAlt(p.id, e.target.value)}
            />
            {notices[p.id] && (
              <div role="status" className="pl-notice">
                <strong>Проверка снимка</strong>
                <div>{notices[p.id]}</div>
                {!!p.approved && (
                  <div>Чтобы изменить ALT, нажмите «Вернуть на проверку».</div>
                )}
              </div>
            )}
            <div className="pl-buttons">
              {!p.approved && (hidden(p) || waiting(p)) && (
                <button
                  className="button secondary"
                  disabled={busy || p.id === describing}
                  onClick={() => void protect(p)}
                >
                  {hidden(p) ? "Вернуть и защитить" : "Ввести вручную"}
                </button>
              )}

              {!hidden(p) && !waiting(p) && (
                <button
                  className="button primary"
                  disabled={busy || describing === p.id || !p.alt.trim()}
                  onClick={() => void review(p)}
                >
                  {p.approved ? "Вернуть на проверку" : "Одобрить"}
                </button>
              )}
              {!hidden(p) && !p.approved && !waiting(p) && (
                <button
                  className="button secondary"
                  disabled={busy || p.id === describing}
                  onClick={() => void exclude(p)}
                >
                  В отсев
                </button>
              )}
            </div>
            <div className="pl-extra">
              {" "}
              {bank?.vision && !hidden(p) && !waiting(p) && (
                <button
                  className="pl-link"
                  disabled={busy || !!describing}
                  onClick={() => void describe(p)}
                >
                  {describing === p.id
                    ? "ИИ готовит ALT…"
                    : p.alt
                      ? "Другой ALT"
                      : "Предложить ALT через ИИ"}
                </button>
              )}
              {!p.approved && !waiting(p) && !p.protected && !hidden(p) && (
                <button
                  className="pl-link"
                  disabled={busy || describing === p.id}
                  onClick={() => void protect(p)}
                >
                  Защитить
                </button>
              )}
              <a
                className="pl-link"
                href={"/api/photo-bank/" + p.id}
                download={p.id.slice(0, 12) + ".webp"}
              >
                WebP
              </a>
              <button
                className="icon-button"
                disabled={busy || describing === p.id}
                aria-label="Удалить"
                title="Удалить"
                onClick={() => void review(p, true)}
              >
                <svg
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  viewBox="0 0 24 24"
                >
                  <path d="M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15M10 10v7m4-7v7" />
                </svg>
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
