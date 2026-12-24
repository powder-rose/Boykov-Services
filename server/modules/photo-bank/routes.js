import { createSeries } from "./series.js";
import { imageModels } from "./illustrator.js";
import {
  catalogVersion,
  generationEvent,
  registerGeneration,
} from "./generation.js";
import { watch } from "node:fs";
import { startScreening, previewWebp } from "./screen.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { visionMessage } from "./vision.js";
import { checkPairs, validTask, modelId } from "./gateway.js";
import express from "express";
import { reportInbox } from "./inbox.js";
import { MAX_BYTES, photoStore, dimensions } from "./store.js";

export function registerPhotoBank(
  app,
  db,
  folder = process.env.PHOTO_INBOX,
  suggest = null,
  autoScreen = false,
) {
  const store = photoStore(db);
  const inbox = reportInbox(db, store, folder);
  // One short notification per group of writes. Only authorized clients may wait.
  const observers = new Set();
  let revision = randomUUID(),
    stopped = false;
  function changed() {
    revision = randomUUID();
    for (const finish of observers) finish();
  }
  const extra = new Set();
  app.locals.trackPhotoTask = async (stage, photo, run, model) => {
    const started = Date.now();
    const item = { stage, photo, started, ...(model && { model }) };
    extra.add(item);
    changed();
    let result = "error";
    try {
      const response = await run(() => {
        if (stopped || stage !== "generate") return;
        item.stage = "verify";
        item.started = Date.now();
        changed();
      });
      if (stage === "generate") {
        photo = response;
        result = "generated";
      } else result = stage === "manual" ? "described" : "selected";
      return response;
    } catch (error) {
      if (stage === "generate")
        result = generationEvent(error, item.stage === "verify", model);
      throw error;
    } finally {
      extra.delete(item);
      if (!stopped) {
        const finished = Date.now();
        // Wait for the approved photo ID so concurrent jobs can be traced
        // without storing article text, prompts or exchange tickets.
        if (item.stage === "verify") {
          store.note(photo, "image:" + model, started, 0, item.started);
          store.note(photo, "scene_check", item.started, 0, finished);
        }
        store.note(photo, result, started, 0, finished);
        changed();
      }
    }
  };
  const series = (app.locals.photoSeries ??= createSeries(db, store));
  series.listen(changed);
  series.sync();
  const screen =
    folder || suggest
      ? startScreening(
          store,
          suggest?.describe,
          Boolean(autoScreen),
          changed,
          series.sync,
        )
      : null;
  let watcher, timer, debounce;
  if (folder) {
    const sync = async () => {
      if (stopped) return;
      const previous = inbox.issue();
      const updated = await inbox.sync();
      if (stopped) return;
      if (updated) screen.wake();
      if (updated || previous !== inbox.issue()) changed();
    };
    void sync();
    // Agent publishes complete packets with os.replace. Coalesce rename bursts.
    // Keep polling for Docker volumes without native event support.
    try {
      watcher = watch(folder, { persistent: false }, (_event, name) => {
        if (
          stopped ||
          debounce ||
          (name && !/^[a-f0-9]{64}\.(?:json|match)$/.test(name))
        )
          return;
        debounce = setTimeout(() => {
          debounce = null;
          void sync();
        }, 35).unref();
      });
      watcher.on("error", () => watcher.close());
    } catch {
      /* The interval also handles a temporarily missing inbox. */
    }
    timer = setInterval(sync, 1000).unref();
  }
  app.locals.stopPhotoBank = () => {
    stopped = true;
    app.locals.stopGeneration?.();
    watcher?.close();
    clearTimeout(debounce);
    clearInterval(timer);
    screen?.stop();
    series.stop();
    changed();
  };
  const base = "/api/photo-bank";
  app.use(base, (req, res, next) => {
    if (!["admin", "shared"].includes(req.actor?.role))
      return res.status(403).json({ error: "Нет доступа к фотобанку." });
    if (
      req.method !== "GET" &&
      !req.path.includes("/describe") &&
      req.path !== "/select"
    )
      res.once("finish", () => {
        if (res.statusCode < 300) changed();
      });
    next();
  });
  function waitForUpdate(res, listeners, reply) {
    if (listeners.size >= 100)
      return res.status(503).json({
        error:
          "Слишком много открытых запросов. Повторите через несколько секунд.",
      });
    const cleanup = () => {
      clearTimeout(expiry);
      listeners.delete(finish);
    };
    const finish = () => {
      cleanup();
      if (!res.destroyed && !res.writableEnded) reply();
    };
    const expiry = setTimeout(finish, 15000).unref();
    res.once("close", cleanup);
    listeners.add(finish);
  }
  app.get(base + "/changes", (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const reply = () => res.json({ revision });
    if (stopped || req.query.since !== revision) return reply();
    waitForUpdate(res, observers, reply);
  });
  app.get(base + "/status", async (_req, res) => {
    res.json({
      ...store.stats(),
      issue: inbox.issue() || screen?.issue() || series.issue(),
      vision: !!(suggest && (await suggest.enabled())),
    });
  });
  app.post(base + "/:id/exclude", (req, res) => {
    store.exclude(req.params.id);
    res.json({ ok: true });
  });
  app.post(base + "/:id/protect", (req, res) => {
    store.protect(req.params.id);
    res.json({ ok: true });
  });
  app.get(base + "/next", (req, res) => {
    res.json({
      id: store.nextForCheck(req.query.vision === "1"),
    });
  });
  app.post(base + "/:id/classify", (req, res) => {
    const { category, alt } = req.body ?? {};
    res.json({
      applied: store.classify(req.params.id, category, alt),
    });
  });
  async function catalog(approvedOnly = false) {
    const vision = suggest ? await suggest.enabled() : false;
    const list = store.list(approvedOnly);
    series.sync(list.items);
    const comparison = series.annotate(list.items);
    const comparing = series.current();
    return {
      ...list,
      comparison,
      ...(approvedOnly
        ? {}
        : {
            ...inbox.overview(),
            revision,
            automatic: Boolean(autoScreen && vision),
            pace: screen?.pace(),
            estimate: screen?.estimate(
              list.items.filter(
                (p) => p.agent === "new" || p.agent === "archive",
              ).length,
            ),
            activity: [
              ...(screen?.activity() || []),
              ...extra,
              ...(comparing ? [comparing] : []),
            ],
            events: store.activity(),
            processing: screen?.active() || [],
            issue: inbox.issue() || screen?.issue() || series.issue(),
          }),
      vision,
      model: vision ? modelId : null,
    };
  }
  if (suggest) {
    app.post(base + "/prepare", async (req, res) => {
      if (req.body?.confirmPreviews !== true || !(await suggest.enabled()))
        return res
          .status(400)
          .json({ error: "Подтвердите обработку доступных превью." });
      const queued = store.requestCaptions(req.body.ids);
      screen.wake();
      res.json({ queued });
    });
    app.post(
      base + "/:id/screen",
      express.raw({ type: "image/webp", limit: MAX_BYTES, inflate: false }),
      async (req, res) => {
        const id = req.params.id;
        if (!store.eligible(id) || req.get("X-Confirm-Preview") !== id)
          return res.sendStatus(409);
        const size = dimensions(req.body);
        if (Math.max(size.width, size.height) > 640) return res.sendStatus(413);
        const result = await suggest.describe(req.body);
        const category = result.review ? result.category || "unclear" : "keep";
        res.json({
          applied: store.classify(id, category, result.alt),
          category,
        });
      },
    );
    async function describePhoto(id, bytes) {
      const current = screen?.priority(id);
      if (current) {
        const { category, alt } = await current;
        if (alt) return { review: category !== "keep", category, alt };
      }
      return app.locals.trackPhotoTask("manual", id, async () =>
        suggest.describe(await previewWebp(bytes), { manual: true }),
      );
    }
    // Keep only short-lived results in memory. Polls never submit a photo.
    const jobs = new Map();
    const owner = (req) => JSON.stringify([req.actor.role, req.actor.id]);
    app.get(base + "/:id/describe/:ticket", (req, res) => {
      const job = jobs.get(req.params.ticket);
      if (!job || job.id !== req.params.id || job.owner !== owner(req))
        return res
          .status(404)
          .json({ error: "Запрос ALT истёк. Запустите анализ ещё раз." });
      res.set("Cache-Control", "private, no-store");
      const reply = () =>
        job.result
          ? res.status(job.status).json(job.result)
          : res.status(202).json({ ticket: req.params.ticket });
      if (job.result || req.query.wait !== "1" || stopped) return reply();
      waitForUpdate(res, job.listeners, reply);
    });
    app.post(base + "/:id/describe", async (req, res) => {
      if (!req.params.id || req.body?.confirmPhoto !== req.params.id)
        return res
          .status(400)
          .json({ error: "Подтвердите отправку одного снимка." });
      const id = req.params.id;
      const bytes = store.get(id, false);
      if (req.body.defer !== true)
        return res.json(await describePhoto(id, bytes));
      for (const [ticket, job] of jobs) {
        if (!job.result && job.id === id && job.owner === owner(req))
          return res.status(202).json({ ticket });
      }
      if (jobs.size >= 64)
        return res
          .status(429)
          .json({ error: "Слишком много запросов ALT. Повторите позже." });
      const ticket = randomUUID();
      const job = {
        owner: owner(req),
        id,
        status: 200,
        result: null,
        listeners: new Set(),
      };
      jobs.set(ticket, job);
      setTimeout(() => jobs.delete(ticket), 300000).unref();
      res.status(202).json({ ticket });
      try {
        job.result = await describePhoto(id, bytes);
      } catch (error) {
        job.status = error.status === 429 ? 429 : 503;
        job.result = {
          error:
            job.status === 429
              ? "Уже выполняется ручной запрос ALT. Повторите через несколько секунд."
              : visionMessage(error.code),
        };
      } finally {
        for (const finish of job.listeners) finish();
      }
    });
    registerSelect(app, base, store, suggest);
  }
  app.get(base, async (req, res) =>
    res.json(await catalog(req.query.approved === "1")),
  );
  app.post(base + "/sync", async (_req, res) => {
    await inbox.sync();
    screen?.wake();
    res.json(await catalog());
  });
  app.post(
    base,
    express.raw({ type: "image/webp", limit: MAX_BYTES, inflate: false }),
    async (req, res) => {
      if (!req.is("image/webp"))
        return res.status(415).json({ error: "Нужен WebP." });
      const prepare =
        req.get("X-Prepare-ALT") === "1" &&
        suggest &&
        (await suggest.enabled());
      const result = store.add(req.body);
      if (prepare && !result.duplicate) {
        result.queued = store.requestCaptions([result.photo.id]);
        if (result.queued) {
          result.photo.category = "requested";
          screen.wake();
        }
      }
      res.json(result);
    },
  );
  app.get(base + "/:id", (req, res) =>
    res
      .type("image/webp")
      .send(store.get(req.params.id, req.query.approved === "1")),
  );
  app.patch(base + "/:id", (req, res) => {
    const photo = store.review(
      req.params.id,
      req.body?.alt,
      req.body?.approved,
    );
    series.sync();
    res.json(photo);
  });
  app.delete(base + "/:id", (req, res) => {
    store.remove(req.params.id);
    series.sync();
    res.json({ ok: true });
  });
}

export function createPhotoSelector(suggest) {
  // Retain only a task digest and validated indices. No article text or captions.
  const recent = new Map();
  function select(task, ids) {
    const key = createHash("sha256")
      .update(JSON.stringify([modelId, ids, task]))
      .digest("hex");
    const now = Date.now();
    for (const [id, entry] of recent)
      if (entry.expires <= now) recent.delete(id);
    const cached = recent.get(key);
    if (cached) return cached.request;
    const request = Promise.resolve()
      .then(() => suggest.select(task))
      .then((result) =>
        // The direct gateway returns indices. The local bridge wraps them in {pairs}.
        checkPairs(Array.isArray(result) ? { pairs: result } : result, task),
      );
    if (recent.size >= 64) recent.delete(recent.keys().next().value);
    const entry = { request, expires: now + 120000 };
    recent.set(key, entry);
    request.catch(() => {
      if (recent.get(key) === entry) recent.delete(key);
    });
    return request;
  }
  return select;
}

function registerSelect(app, base, store, suggest) {
  const select = createPhotoSelector({
    select(task) {
      const run = () => suggest.select(task);
      return app.locals.trackPhotoTask
        ? app.locals.trackPhotoTask("select", "", run)
        : run();
    },
  });
  app.post(base + "/select", async (req, res) => {
    const { confirmText, sections, photos } = req.body ?? {};
    if (
      confirmText !== true ||
      !Array.isArray(photos) ||
      !photos.length ||
      photos.length > 60 ||
      !Array.isArray(sections) ||
      sections.length > 24 ||
      new Set(photos.map((p) => p?.id)).size !== photos.length
    )
      return res.status(400).json({ error: "Проверьте параметры подбора." });
    if (!store.matchesApproved(photos))
      return res
        .status(409)
        .json({ error: "Фотобанк изменился. Повторите подбор." });
    const task = {
      sections: sections.map((s) => ({
        heading: s?.heading,
        excerpt: s?.excerpt,
      })),
      captions: photos.map((pic) => pic.alt),
    };
    if (!validTask(task))
      return res.status(400).json({ error: "Недопустимый размер текста." });
    const pairs = await select(
      task,
      photos.map((p) => p.id),
    );
    if (!store.matchesApproved(photos))
      return res
        .status(409)
        .json({ error: "Фотобанк изменился. Повторите подбор." });
    res.json({ pairs });
  });
}

// The server credential permits approved downloads, selection and bounded
// illustration jobs. It cannot change existing photos or their approvals.
export function registerPhotoExchange(app, db, token, suggest) {
  const base = "/api/photo-exchange";
  if (!/^[0-9a-f]{64}$/.test(token || "")) return;
  const store = photoStore(db);
  const series = (app.locals.photoSeries ??= createSeries(db, store));
  const expected = Buffer.from("Bearer " + token);
  app.use(base, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const given = Buffer.from(req.get("authorization") || "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return res.sendStatus(401);
    next();
  });
  const generation = registerGeneration(
    app,
    base,
    db,
    token,
    store,
    series,
    suggest,
  );
  app.get(base, async (_req, res) => {
    const vision = Boolean(suggest && (await suggest.enabled()));
    const pending = series.sync();
    if (pending) {
      // Allow the usual one-photo update to finish. A large archive must
      // not hold up the editor or mark unprocessed shots as different.
      let timer;
      await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 150);
        }),
      ]);
      clearTimeout(timer);
    }
    const rows = store.list(true).items;
    const comparison = series.annotate(rows);
    const items = rows.map(
      ({
        id,
        alt,
        width,
        height,
        series,
        seriesSize,
        visualPending,
        visualUnavailable,
        source,
      }) => ({
        id,
        ...(source === "generated" ? { generated: true } : {}),
        alt,
        width,
        height,
        series,
        seriesSize,
        visualPending,
        visualUnavailable,
      }),
    );
    res.json({
      items,
      comparison,
      vision,
      ...(generation && vision
        ? {
            generation,
            imageModels,
            sceneVariants: true,
            version: catalogVersion(items),
          }
        : {}),
      model: suggest ? modelId : null,
    });
  });
  if (suggest) registerSelect(app, base, store, suggest);
  app.get(base + "/:id", (req, res) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.sendStatus(404);
    res.type("image/webp").send(store.get(req.params.id, true));
  });
  app.use(base, (_req, res) => res.sendStatus(404));
}
