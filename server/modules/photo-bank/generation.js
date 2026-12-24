import { createHash, createHmac } from "node:crypto";
import { scenesFrom, imageModel, imageModels } from "./illustrator.js";

const day = 86400000;
// Keep the public "rejected" state compatible with earlier editors. Persist
// only a short reason code, never a prompt, article fragment or gateway error.
const rejections = new Set(["duplicate", "mismatch", "filtered", "rejected"]);
export function generationFailure(error) {
  if (error.status === 409) return "duplicate";
  if (error.status === 422) return "filtered";
  if (error.code === "REJECTED")
    return rejections.has(error.reason) ? error.reason : "rejected";
  if (error.status === 413) return "full";
  if (["HTTP_401", "HTTP_403", "HTTP_404"].includes(error.code))
    return "unavailable";
  if (error.code === "HTTP_429") return "limited";
  return "failed";
}

// Keep editor states stable. Only persist fixed diagnostic codes in the
// operator log, never a gateway body, a prompt or a request identifier.
export function generationEvent(error, verifying, model) {
  const stage = verifying ? "alt" : "image:" + model;
  const code = error.code;
  if (typeof code === "string" && /^HTTP_[345]\d\d$/.test(code))
    return stage + ":" + code;
  if (
    [
      "TIMEOUT",
      "NETWORK",
      "OUTPUT_LIMIT",
      "BAD_RESPONSE",
      "INVALID_ALT",
    ].includes(code)
  )
    return stage + ":" + code;
  const outcome = generationFailure(error);
  return outcome === "failed" ? stage + ":FAILED" : outcome;
}

function sceneTicket(
  token,
  model,
  { title, slot, heading, excerpt },
  variant = 0,
  replaceId,
) {
  // Keep the original receipt key stable when the bank or exclusions change.
  const scene = { title, slot, heading, excerpt };
  if (replaceId) scene.replaceId = replaceId;
  if (variant) scene.variant = variant;
  return createHmac("sha256", token)
    .update(JSON.stringify([model, scene]))
    .digest("hex");
}
export function catalogVersion(items) {
  // A stale tab must refresh its estimate before paying for a different model.
  const hash = createHash("sha256").update(JSON.stringify(imageModels));
  for (const p of items) hash.update(JSON.stringify([p.id, p.alt]));
  return hash.digest("hex");
}

// Keep text only in the short in-memory work queue. The SQLite receipts
// prevent duplicate billing on double click, reconnect or process restart.
export function registerGeneration(
  app,
  base,
  db,
  token,
  store,
  series,
  suggest,
) {
  const limit = Number(process.env.PHOTO_GENERATION_LIMIT?.trim() || 40);
  if (!suggest?.generate || !Number.isSafeInteger(limit) || limit <= 0)
    return null;
  db.exec(
    "CREATE TABLE IF NOT EXISTS photo_generations (ticket TEXT PRIMARY KEY, created INTEGER NOT NULL, state TEXT NOT NULL, photo TEXT)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS photo_generation_usage (created INTEGER NOT NULL, count INTEGER NOT NULL)",
  );
  const receipt = db.prepare(
    "SELECT g.created,g.state,g.photo,p.approved FROM photo_generations g LEFT JOIN lab_photos p ON p.id=g.photo WHERE ticket=?",
  );
  const reserve = db.prepare(
    "INSERT OR REPLACE INTO photo_generations(ticket,created,state) VALUES(?,?,'pending')",
  );
  const finish = db.prepare(
    "UPDATE photo_generations SET state=?,photo=? WHERE ticket=? AND state='pending'",
  );
  const queue = [];
  const active = new Map();
  const observers = new Set();
  function notify(ticket) {
    for (const watcher of observers)
      if (!ticket || watcher.tickets.includes(ticket)) watcher.send();
  }
  let stopped = false;
  app.locals.stopGeneration = () => {
    stopped = true;
    queue.length = 0;
    notify();
  };

  function status(ticket) {
    const row = receipt.get(ticket);
    if (!row) return { state: "expired" };
    if (rejections.has(row.state))
      return { state: "rejected", reason: row.state };
    if (row.state === "ready")
      return row.approved
        ? { state: "ready", id: row.photo }
        : { state: "revoked" };
    if (
      row.state === "pending" &&
      !active.has(ticket) &&
      !queue.some((t) => t.ticket === ticket)
    )
      return { state: "interrupted" };
    if (row.state === "pending")
      return { state: "pending", phase: active.get(ticket) || "queued" };
    return { state: row.state };
  }

  async function produce({ scene, ticket, model }) {
    const run = async (onVerify) => {
      const { bytes, alt } = await suggest.generate(
        scene,
        () => {
          if (stopped || !active.has(ticket)) return;
          active.set(ticket, "alt");
          notify(ticket);
          onVerify?.();
        },
        model,
      );
      if (stopped || !db.isOpen) throw Error("Stopped");
      const id = store.addGenerated(bytes, alt);
      finish.run("ready", id, ticket);
      void series.sync();
      return id;
    };
    try {
      if (app.locals.trackPhotoTask)
        await app.locals.trackPhotoTask("generate", "", run, model);
      else await run();
    } catch (error) {
      if (!db.isOpen) return;
      finish.run(generationFailure(error), null, ticket);
    } finally {
      active.delete(ticket);
      if (!stopped) notify(ticket);
      drain();
    }
  }
  function drain() {
    while (!stopped && queue.length && active.size < 2) {
      const item = queue.shift();
      active.set(item.ticket, "image");
      notify(item.ticket);
      void produce(item);
    }
  }
  app.post(base + "/generate", async (req, res) => {
    const scenes = scenesFrom(req.body);
    if (!scenes) return res.sendStatus(400);
    const { replaceId, imageModel: model = imageModel } = req.body;
    if (!imageModels.includes(model)) return res.sendStatus(400);
    if (
      replaceId !== undefined &&
      (req.body.sceneVariants !== true ||
        scenes.length !== 1 ||
        scenes[0].slot === "cover" ||
        typeof replaceId !== "string" ||
        !/^[a-f0-9]{64}$/.test(replaceId))
    )
      return res.sendStatus(400);
    if (stopped || !(await suggest.enabled())) return res.sendStatus(503);
    const now = Date.now();
    const tasks = scenes.map((scene) => ({
      scene,
      model,
      ticket: sceneTicket(token, model, scene, scene.variant, replaceId),
    }));
    // A variant is a separate decision for an already completed scene.
    // A missing, pending or revoked receipt must never authorize a new job.
    for (const { scene, ticket } of tasks) {
      if (!scene.variant || receipt.get(ticket)) continue;
      const previous = status(
        sceneTicket(token, model, scene, scene.variant - 1, replaceId),
      );
      if (!["ready", "rejected"].includes(previous.state))
        return res.sendStatus(409);
    }
    const added = tasks.filter(({ ticket }) => {
      const row = receipt.get(ticket);
      // A failure is never retried by a poll. A later deliberate submission
      // may replace an expired failure, but never a revoked approval.
      if (!row) return true;
      if (row.state === "ready") return false;
      if (
        rejections.has(row.state) &&
        now - row.created < day &&
        req.body.sceneVariants === true
      )
        return false;
      if (row.state === "pending")
        return (
          status(ticket).state === "interrupted" && now - row.created >= 600000
        );
      return now - row.created >= 60000;
    });
    if (added.length) {
      const rows = store.list(true).items;
      // Replacement uses a distinct receipt so it cannot return the very
      // photo being replaced. The bank ID never enters the model prompt.
      if (replaceId && !rows.some((p) => p.id === replaceId))
        return res.sendStatus(409);
      if (req.body.version !== catalogVersion(rows)) return res.sendStatus(409);
      if (queue.length + active.size + added.length > 8)
        return res.sendStatus(429);
      if (!store.canGenerate(added.length + active.size + queue.length))
        return res.json({ error: "full" });
      db.exec("SAVEPOINT generation_batch");
      try {
        db.prepare(
          "DELETE FROM photo_generations WHERE created < ? AND (state!='ready' OR photo NOT IN (SELECT id FROM lab_photos))",
        ).run(now - day);
        db.prepare("DELETE FROM photo_generation_usage WHERE created < ?").run(
          now - day,
        );
        const used = db
          .prepare(
            "SELECT coalesce(sum(count),0) AS n FROM photo_generation_usage",
          )
          .get().n;
        if (used + added.length > limit) {
          db.exec("RELEASE generation_batch");
          return res.json({ error: "limited" });
        }
        db.prepare("INSERT INTO photo_generation_usage VALUES (?,?)").run(
          now,
          added.length,
        );
        for (const job of added) reserve.run(job.ticket, now);
        db.exec("RELEASE generation_batch");
      } catch (error) {
        db.exec("ROLLBACK TO generation_batch; RELEASE generation_batch");
        throw error;
      }
      queue.push(...added);
      drain();
    }
    res.json({ tickets: tasks.map((t) => t.ticket) });
  });
  app.post(base + "/generation-status", (req, res) => {
    const tickets = req.body?.tickets;
    if (
      !Array.isArray(tickets) ||
      !tickets.length ||
      tickets.length > 4 ||
      tickets.some((t) => typeof t !== "string" || !/^[a-f0-9]{64}$/.test(t))
    )
      return res.sendStatus(400);
    // A client supplies the phases it has already displayed. Compare and
    // subscribe in the same event-loop turn, so a completion cannot be missed.
    const snapshot = () => {
      const results = tickets.map(status);
      return {
        results,
        revision: results.map((r) => r.phase || r.state).join(","),
      };
    };
    const current = snapshot();
    if (
      stopped ||
      req.body.since !== current.revision ||
      !current.results.some((r) => r.state === "pending")
    )
      return res.json(current);
    if (observers.size >= 64) return res.sendStatus(429);
    const watcher = { tickets, send };
    const timer = setTimeout(send, 12000).unref();
    function dispose() {
      clearTimeout(timer);
      observers.delete(watcher);
      res.off("close", dispose);
    }
    function send() {
      dispose();
      if (res.destroyed) return;
      if (stopped || !db.isOpen) return res.sendStatus(503);
      res.json(snapshot());
    }
    observers.add(watcher);
    res.once("close", dispose);
  });
  return imageModel;
}
