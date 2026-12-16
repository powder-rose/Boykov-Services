import { startScreening } from "./screen.js";
import { randomUUID, timingSafeEqual } from "node:crypto";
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
  const screen = folder
    ? startScreening(store, autoScreen ? suggest?.describe : null)
    : null;
  if (folder) {
    void inbox.sync();
    const timer = setInterval(() => void inbox.sync(), 2000);
    timer.unref();
    // The host clears the timer before closing the shared SQLite connection.
    app.locals.stopPhotoBank = () => {
      clearInterval(timer);
      screen.stop();
    };
  }
  const base = "/api/photo-bank";
  app.use(base, (req, res, next) => {
    if (!["admin", "shared"].includes(req.actor?.role))
      return res.status(403).json({ error: "Нет доступа к фотобанку." });
    next();
  });
  app.get(base + "/status", async (_req, res) => {
    res.json({
      ...store.stats(),
      issue: inbox.overview().issue,
      vision: !!(suggest && (await suggest.enabled())),
    });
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
    return {
      ...store.list(approvedOnly),
      ...(approvedOnly
        ? {}
        : {
            ...inbox.overview(),
            issue: inbox.overview().issue || screen?.issue() || "",
          }),
      vision,
      model: vision ? modelId : null,
    };
  }
  if (suggest) {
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
    // Keep only short-lived results in memory. Polls never submit a photo.
    const jobs = new Map();
    const owner = (req) => JSON.stringify([req.actor.role, req.actor.id]);
    app.get(base + "/:id/describe/:ticket", (req, res) => {
      const job = jobs.get(req.params.ticket);
      if (!job || job.id !== req.params.id || job.owner !== owner(req))
        return res
          .status(404)
          .json({ error: "Запрос ALT истёк. Запустите анализ ещё раз." });
      if (!job.result)
        return res.status(202).json({ ticket: req.params.ticket });
      return res.status(job.status).json(job.result);
    });
    app.post(base + "/:id/describe", async (req, res) => {
      if (!req.params.id || req.body?.confirmPhoto !== req.params.id)
        return res
          .status(400)
          .json({ error: "Подтвердите отправку одного снимка." });
      const id = req.params.id;
      const bytes = store.get(id, false);
      if (req.body.defer !== true)
        return res.json(await suggest.describe(bytes, { manual: true }));
      for (const [ticket, job] of jobs) {
        if (!job.result && job.id === id && job.owner === owner(req))
          return res.status(202).json({ ticket });
      }
      if (jobs.size >= 64)
        return res
          .status(429)
          .json({ error: "Слишком много запросов ALT. Повторите позже." });
      const ticket = randomUUID();
      const job = { owner: owner(req), id, status: 200, result: null };
      jobs.set(ticket, job);
      setTimeout(() => jobs.delete(ticket), 300000).unref();
      res.status(202).json({ ticket });
      try {
        job.result = await suggest.describe(bytes, { manual: true });
      } catch (error) {
        job.status = error.status === 429 ? 429 : 503;
        job.result = {
          error:
            job.status === 429
              ? "Уже выполняется ручной запрос ALT. Повторите через несколько секунд."
              : visionMessage(error.code),
        };
      }
    });
    registerSelect(app, base, store, suggest);
  }
  app.get(base, async (req, res) =>
    res.json(await catalog(req.query.approved === "1")),
  );
  app.post(base + "/sync", async (_req, res) => {
    await inbox.sync();
    res.json(await catalog());
  });
  app.post(
    base,
    express.raw({ type: "image/webp", limit: MAX_BYTES, inflate: false }),
    (req, res) => {
      if (!req.is("image/webp"))
        return res.status(415).json({ error: "Нужен WebP." });
      res.json(store.add(req.body));
    },
  );
  app.get(base + "/:id", (req, res) =>
    res
      .type("image/webp")
      .send(store.get(req.params.id, req.query.approved === "1")),
  );
  app.patch(base + "/:id", (req, res) =>
    res.json(store.review(req.params.id, req.body?.alt, req.body?.approved)),
  );
  app.delete(base + "/:id", (req, res) => {
    store.remove(req.params.id);
    res.json({ ok: true });
  });
}

function registerSelect(app, base, store, suggest) {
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
    const approved = new Map(store.list(true).items.map((p) => [p.id, p.alt]));
    if (
      photos.some(
        (pic) =>
          !pic || !approved.has(pic.id) || approved.get(pic.id) !== pic.alt,
      )
    )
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
    const result = await suggest.select(task);
    res.json({ pairs: checkPairs(result, task) });
  });
}

// A separate server credential permits reading approved assets only.
export function registerPhotoExchange(app, db, token, suggest) {
  const base = "/api/photo-exchange";
  if (!/^[0-9a-f]{64}$/.test(token || "")) return;
  const store = photoStore(db);
  const expected = Buffer.from("Bearer " + token);
  app.use(base, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const given = Buffer.from(req.get("authorization") || "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return res.sendStatus(401);
    next();
  });
  app.get(base, async (_req, res) => {
    const items = store
      .list(true)
      .items.map(({ id, alt, width, height }) => ({ id, alt, width, height }));
    res.json({
      items,
      vision: Boolean(suggest && (await suggest.enabled())),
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
