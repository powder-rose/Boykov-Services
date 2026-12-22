import sharp from "sharp";
import { dimensions } from "./store.js";
import { visionMessage } from "./vision.js";
import { createEstimate, createPace, mailConcurrency } from "./pace.js";
import { localCaptions } from "./editorial.js";

// An eligible photo can be offered to the editor. This never publishes an article.
export async function inspectMailPhoto(bytes, describe) {
  const image = sharp(bytes, { limitInputPixels: 1600 * 1600 });
  const gray = await image
    .clone()
    .resize(384, 384, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer();
  let bright = 0,
    white = 0,
    sum = 0,
    squares = 0,
    runs = 0,
    previous = false;
  for (let offset = 0; offset < gray.length; offset += 384) {
    let light = 0,
      edges = 0;
    for (let i = offset; i < offset + 384; i++) {
      const v = gray[i];
      if (v >= 195) bright++;
      if (v >= 233) white++;
      if (v > 185) light++;
      if (i > offset && v <= 160 && gray[i - 1] > 160) edges++;
      sum += v;
      squares += v * v;
    }
    const text = edges >= 9 && light > 165;
    if (text && !previous) runs++;
    previous = text;
  }
  if (
    (bright > gray.length * 0.46 && runs >= 6) ||
    (white > gray.length * 0.78 && runs >= 3)
  )
    return { category: "document", alt: localCaptions.document };
  if (squares / gray.length - (sum / gray.length) ** 2 < 36)
    return { category: "unclear", alt: localCaptions.unclear };
  if (!describe) return { category: "checked" };
  const preview = await previewWebp(bytes);
  const result = await describe(preview);
  const category = result.review ? result.category || "unclear" : "keep";
  const alt = result.alt || (result.category && localCaptions[result.category]);
  if (!alt)
    throw Object.assign(new Error("Missing ALT"), { code: "INVALID_ALT" });
  return { category, alt };
}

export async function previewWebp(bytes) {
  const { width, height } = dimensions(bytes);
  if (Math.max(width, height) <= 640) return bytes;
  return sharp(bytes, { limitInputPixels: 1600 * 1600 })
    .resize(640, 640, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 74 })
    .toBuffer();
}

const shortReply = new Set(["INVALID_ALT", "BAD_RESPONSE", "OUTPUT_LIMIT"]);

function retryDelay(code, attempts) {
  if (attempts === 1 && shortReply.has(code)) return 1000;
  if (attempts === 1 && code === "TIMEOUT") return 2000;
  return Math.min(300000, 10000 * 2 ** Math.min(5, attempts - 1));
}

// Each ID has at most one owner. A failed photo waits separately so other
// messages can progress. Only gateway-wide limits pause all new submissions.
export function startScreening(
  store,
  describe,
  auto = true,
  changed = () => {},
  onDecision = () => {},
) {
  const active = new Map();
  const retries = new Map();
  let stopped = false,
    blockedUntil = 0,
    timer;
  const online = Boolean(describe && auto);
  const pace = createPace(describe ? mailConcurrency : 1);
  const estimate = createEstimate();
  // Protect the backlog even while the automatic agent has no gateway key.
  const initialRow = auto ? store.startAutomatic() : 0;
  const inFlight = new Map();
  let scheduled = 0;
  const capacity = (now) => pace.capacity(now, inFlight.values());
  const activity = new Map();
  function inspect(id, fn, manual = false) {
    const current = { photo: id, started: Date.now(), stage: "preview" };
    activity.set(id, current);
    const run = fn
      ? async (bytes) => {
          current.stage = "vision";
          changed();
          const batch = pace.begin(),
            started = performance.now();
          try {
            const concise = shortReply.has(retries.get(id)?.code);
            if (online && !manual) {
              inFlight.set(id, Date.now());
              // Arm the timer even when every request is still in flight.
              queueMicrotask(wake);
            }
            const reply = await fn(bytes, { manual, concise });
            if (!manual) pace.observe(batch, performance.now() - started);
            return reply;
          } catch (error) {
            if (!manual)
              pace.observe(
                batch,
                performance.now() - started,
                error.code || "UNKNOWN",
              );
            throw error;
          } finally {
            inFlight.delete(id);
          }
        }
      : null;
    return inspectMailPhoto(store.get(id, false), run);
  }
  function finish(id, category, alt) {
    const applied = online
      ? store.decide(id, category, alt)
      : store.classify(id, category, alt);
    store.note(
      id,
      applied ? category : "ignored",
      activity.get(id)?.started ?? Date.now(),
    );
    retries.delete(id);
    if (online && applied) onDecision();
  }

  function wake() {
    if (stopped) return;
    clearTimeout(timer);
    const now = Date.now();
    pace.resume(now);
    const { limit, wakeAt } = capacity(now);
    const skip = [];
    const due = [];
    let next = Infinity;
    for (const [id, retry] of retries) {
      if (retry.at > now) {
        skip.push(id);
        next = Math.min(next, retry.at);
      } else if (online && !active.has(id)) {
        if (store.canRetry(id)) due.push(id);
        else retries.delete(id);
      }
    }
    if (blockedUntil > now) next = blockedUntil;
    else {
      while (active.size < limit) {
        const reserved = [...active.keys(), ...skip];
        const requested = !online && describe && store.nextRequested(reserved);
        // Every fifth assignment serves the oldest waiting photo even
        // during a continuous flow of new mail or retries.
        const fair = scheduled % 5 === 4;
        const id = online
          ? (!fair && due.shift()) ||
            store.nextAutomatic(reserved, initialRow, fair)
          : requested || store.nextForCheck(false, null, reserved);
        if (!id) break;
        if (online) {
          scheduled++;
          const index = due.indexOf(id);
          if (index >= 0) due.splice(index, 1);
          estimate.start(now);
        }
        // Set the reservation before processing can complete.
        const task = Promise.resolve().then(() =>
          inspect(id, requested || online ? describe : null),
        );
        active.set(id, task);
        changed();
        task
          .then(({ category, alt }) => {
            if (stopped) return;
            finish(id, category, alt);
            if (online) estimate.complete(Date.now());
          })
          .catch((error) => {
            if (stopped) return;
            if (error.status === 404) {
              retries.delete(id);
              return;
            }
            const attempts = (retries.get(id)?.attempts || 0) + 1;
            const denied = ["HTTP_401", "HTTP_403"].includes(error.code);
            const limited = error.code === "HTTP_429" || error.status === 429;
            const delay = denied
              ? 300000
              : limited
                ? 60000
                : retryDelay(error.code, attempts);
            if (
              attempts >= 3 &&
              !denied &&
              !limited &&
              !["NETWORK", "TIMEOUT"].includes(error.code) &&
              !/^HTTP_5/.test(error.code)
            ) {
              // Do not repeatedly charge for an unusable reply.
              finish(id, "manual", "");
              return;
            }
            const now = Date.now();
            const at = now + delay;
            // A burst of 429s is one throttle event, not one per active request.
            if (limited && now >= blockedUntil) pace.throttle(now);
            if (denied || limited) blockedUntil = Math.max(blockedUntil, at);
            retries.set(id, { attempts, at, code: error.code });
            store.note(
              id,
              limited ? "limit" : denied ? "denied" : "retry",
              activity.get(id)?.started ?? now,
              at,
            );
          })
          .finally(() => {
            active.delete(id);
            activity.delete(id);
            if (!stopped) {
              changed();
              wake();
            }
          });
      }
      if (active.size >= limit) next = Math.min(next, wakeAt);
      // Forget stale errors if a photo was removed, protected or approved.
      if (active.size < limit) {
        for (const [id, retry] of retries)
          if (retry.at <= now && !active.has(id)) retries.delete(id);
      }
    }
    if (!active.size && !retries.size) estimate.reset();
    if (Number.isFinite(next))
      timer = setTimeout(wake, Math.max(1, next - now)).unref();
  }
  timer = setTimeout(wake, 0).unref();
  return {
    wake,
    active: () => [...active.keys()],
    pace() {
      const base = pace.snapshot();
      const { limit } = capacity(Date.now());
      return limit > base.limit ? { limit, reason: "slowCall" } : base;
    },
    estimate(pending) {
      if (!online) return;
      const now = Date.now();
      let until = blockedUntil;
      if (!active.size && retries.size) {
        let first = Infinity;
        for (const { at } of retries.values()) first = Math.min(first, at);
        until = Math.max(until, first);
      }
      return estimate.remaining(pending, now, until);
    },
    activity: () => [...activity.values()],
    priority(id) {
      if (active.has(id)) return active.get(id);
      if (!online || stopped || !store.eligible(id)) return null;
      const task = inspect(id, describe, true)
        .then((result) => {
          if (!stopped) finish(id, result.category, result.alt);
          return result;
        })
        .finally(() => {
          active.delete(id);
          activity.delete(id);
          if (!stopped) {
            changed();
            wake();
          }
        });
      active.set(id, task);
      changed();
      return task;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    issue: () =>
      retries.size
        ? visionMessage(retries.values().next().value.code) +
          " Повторим автоматически. Ждут повтора — " +
          retries.size +
          "."
        : "",
  };
}
