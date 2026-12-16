import { useEffect, useRef, useState } from "react";
import { ReportLog, type Report } from "./ReportLog";
import { api, errorText } from "../../api";
import { sizeText } from "../photo-pdf/files";
import { compressWebp } from "./webp";
import "./bank.css";

type Photo = {
  category: string;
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
  removed: number;
  items: Photo[];
  used: number;
  limit: number;
  reports: Report[];
  issue: string;
  agent: boolean;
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
  while ("ticket" in reply) {
    await new Promise((resolve) => window.setTimeout(resolve, 1500));
    signal.throwIfAborted();
    reply = await api<Description>(
      url + "/" + encodeURIComponent(reply.ticket),
      { signal },
    );
  }
  return reply;
}

const reasons: Record<string, string> = {
  document: "Возможно, документ",
  private: "Возможны личные данные",
  unrelated: "Не по теме",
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
  }
  useEffect(() => {
    const load = () => void refresh().catch((e) => setMessage(errorText(e)));
    const timer = window.setInterval(() => {
      if (!document.hidden && !busy) load();
    }, 3000);
    if (!busy) load();
    return () => {
      request.current++;
      window.clearInterval(timer);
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
    for (const [index, file] of batch.entries()) {
      if (controller.signal.aborted) break;
      setMessage("Сжатие и загрузка · " + (index + 1) + " из " + batch.length);
      try {
        const body = await compressWebp(file, controller.signal);
        const headers = { "Content-Type": "image/webp" };
        const result = await api<{ duplicate: boolean }>(path, {
          method: "POST",
          body,
          headers,
          signal: controller.signal,
        });
        if (result.duplicate) duplicates++;
        else {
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
        "Отправить один WebP на ai.d1n0tf.ru для описания? Фото с сотрудниками подходят. Проверьте, что в кадре нет документов, адресов и закрытых сведений. ALT можно проверить перед сохранением.",
      )
    )
      return;
    const controller = new AbortController();
    altRequest.current = controller;
    setDescribing(p.id);
    try {
      setMessage(
        "Запрашиваю описание у " +
          bank.model +
          ". Это может занять до трёх минут.",
      );
      const result = await requestAlt(p.id, controller.signal);
      if (controller.signal.aborted) return;
      if (result.review) {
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
      clearNotice(p.id);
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
      setMessage("Проверьте предложенный ALT. Фотография ещё не одобрена.");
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
      setMessage(
        "Фото защищено от очистки. Для редактора его нужно отдельно одобрить.",
      );
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const excluded = bank?.items.filter(hidden).length ?? 0;
  const visible = bank?.items.filter(
    (p) =>
      (filter === "excluded"
        ? hidden(p)
        : !hidden(p) && (filter === "all" || Number(filter) === p.approved)) &&
      p.alt.toLowerCase().includes(search.toLowerCase().trim()),
  );
  return (
    <section className="photo-lab">
      <div className="pl-head">
        <div>
          <h1>ИИ-фотобанк</h1>
          <p>
            {bank?.vision ? bank.model : "ИИ отключён"} · В редакторе доступны
            только одобренные фото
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
          reports={bank.reports}
          busy={busy}
          sync={sync}
          issue={bank.issue}
        />
      )}
      {job.current && busy && (
        <button
          className="button secondary"
          onClick={() => job.current?.abort()}
        >
          Остановить загрузку
        </button>
      )}
      <div role="status">{message}</div>
      <div className="pl-controls">
        <input
          type="search"
          aria-label="Поиск по описанию"
          placeholder="Поиск по описанию"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          aria-label="Статус"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="all">Основной список</option>
          <option value="excluded">Отсев ({excluded})</option>
          <option value="0">На проверке</option>
          <option value="1">Одобрено</option>
        </select>
      </div>
      {visible?.length === 0 && (
        <div className="pl-empty">
          <h2>
            {bank?.items.length ? "Нет совпадений" : "Добавьте тестовые снимки"}
          </h2>
          <p>Заполните ALT и одобрите фото для вставки в черновик.</p>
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
        {visible?.map((p) => (
          <article key={p.id}>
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
              <b>
                {reasons[p.category] ||
                  (p.approved ? "Одобрено" : "На проверке")}
              </b>{" "}
              · {p.width} × {p.height} · {sizeText(p.size)}
            </div>
            {hidden(p) && (
              <div className="pl-notice" role="status">
                Исключено из подбора. Проверьте фото крупно перед возвратом.
              </div>
            )}
            {!p.approved && (!p.protected || hidden(p)) && (
              <button
                className="button secondary"
                disabled={busy || describing === p.id}
                onClick={() => void protect(p)}
              >
                {hidden(p) ? "Вернуть и защитить" : "Защитить от очистки"}
              </button>
            )}
            <input
              aria-label="Описание ALT"
              placeholder="Что изображено на снимке?"
              disabled={
                busy || describing === p.id || !!p.approved || hidden(p)
              }
              maxLength={300}
              value={p.alt}
              onChange={(e) => setAlt(p.id, e.target.value)}
            />
            {bank?.vision && !hidden(p) && (
              <button
                className="button secondary"
                disabled={busy || !!describing}
                onClick={() => void describe(p)}
              >
                {describing === p.id
                  ? "ИИ готовит ALT…"
                  : "Предложить ALT через ИИ"}
              </button>
            )}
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
              <button
                className="button primary"
                disabled={
                  busy || describing === p.id || !p.alt.trim() || hidden(p)
                }
                onClick={() => void review(p)}
              >
                {p.approved ? "Вернуть на проверку" : "Одобрить"}
              </button>
              <a
                className="button secondary"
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
