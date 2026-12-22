import { readdir, lstat, readFile, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { MAX_BYTES } from "./store.js";

const filePattern = /^[a-f0-9]{64}\.(?:json|match)$/;
const maxPacket = 16 * 1024 * 1024;
const skipCodes = [
  "small",
  "banner",
  "empty",
  "size",
  "resolution",
  "animation",
  "format",
  "decode",
  "encoding",
  "budget",
  "mime",
];
const invalid = () =>
  Object.assign(new Error("Повреждён пакет фотографий."), { status: 422 });

export function reportInbox(db, store, folder) {
  db.exec(`CREATE TABLE IF NOT EXISTS photo_reports (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, demo INTEGER NOT NULL,
    added INTEGER NOT NULL, duplicates INTEGER NOT NULL, skipped INTEGER NOT NULL,
    original INTEGER NOT NULL, bytes INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS photo_report_parts (
    id TEXT PRIMARY KEY, report TEXT NOT NULL, number INTEGER NOT NULL,
    total INTEGER NOT NULL, UNIQUE(report, number))`);
  db.exec(`CREATE TABLE IF NOT EXISTS photo_report_skips (
    report TEXT NOT NULL, reason TEXT NOT NULL, amount INTEGER NOT NULL,
    PRIMARY KEY (report,reason))`);
  const recordSkip = db.prepare(
    "INSERT INTO photo_report_skips VALUES(?,?,?) ON CONFLICT(report,reason) DO UPDATE SET amount=amount+excluded.amount",
  );
  const clearSkips = db.prepare(
    "DELETE FROM photo_report_skips WHERE report=?",
  );
  const skips = db.prepare(
    "SELECT reason,amount FROM photo_report_skips WHERE report=? ORDER BY amount DESC, reason",
  );
  const seen = db.prepare("SELECT * FROM photo_reports WHERE id=?");
  const received = db.prepare(
    "SELECT report FROM photo_report_parts WHERE id=?",
  );
  const started = db.prepare(
    "SELECT total FROM photo_report_parts WHERE report=? LIMIT 1",
  );
  const recordPart = db.prepare(
    "INSERT INTO photo_report_parts VALUES (?, ?, ?, ?)",
  );
  const save = db.prepare(
    "INSERT OR REPLACE INTO photo_reports VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const recent = db.prepare(
    "SELECT * FROM photo_reports ORDER BY rowid DESC LIMIT 10",
  );
  let running;
  let problem = "";

  function commit(id, batch) {
    if (seen.get(id) || received.get(id)) return;
    if (
      batch?.id !== id ||
      !Array.isArray(batch.photos) ||
      batch.photos.length > 35
    )
      throw invalid();
    const split = batch.split;
    let report = id,
      prior;
    if (split !== undefined) {
      // The Python worker bounds the entire MIME tree at 150 nodes.
      if (
        !split ||
        typeof split.report !== "string" ||
        !/^[a-f0-9]{64}$/.test(split.report) ||
        !Number.isInteger(split.total) ||
        split.total < 2 ||
        split.total > 5 ||
        !Number.isInteger(split.number) ||
        split.number < 1 ||
        split.number > split.total
      )
        throw invalid();
      report = split.report;
      const expected = createHash("sha256")
        .update(`photo-part:${report}:${split.number}:${split.total}`)
        .digest("hex");
      if (id !== expected) throw invalid();
      const head = started.get(report);
      const existing = seen.get(report);
      if (head) {
        if (
          head.total !== split.total ||
          !existing ||
          existing.demo !== Number(batch.demo === true)
        )
          throw invalid();
        prior = existing;
      } else if (existing && (existing.added || existing.duplicates)) {
        throw invalid();
      }
    }
    const counts = (n, max) =>
      Number.isSafeInteger(n) && n >= 0 && n <= max ? n : 0;
    let added = 0,
      bytes = 0,
      duplicates = counts(batch.stats?.duplicates, 35);
    const skipped =
      batch.photos.length || duplicates
        ? counts(batch.stats?.skipped, 35)
        : Math.max(1, counts(batch.stats?.skipped, 35));
    const original = counts(batch.stats?.before, 40 * 1024 * 1024);
    db.exec("BEGIN IMMEDIATE");
    try {
      const currentBatch = new Set();
      // One priority per packet. Preserve attachment order inside it.
      const imported = Date.now();
      for (const item of batch.photos) {
        if (
          typeof item?.content !== "string" ||
          item.content.length > Math.ceil(MAX_BYTES / 3) * 4
        )
          throw invalid();
        const data = Buffer.from(item.content, "base64");
        if (data.toString("base64") !== item.content) throw invalid();
        const result = store.add(
          data,
          batch.demo === true
            ? "demo"
            : batch.mailbox === true
              ? "mail"
              : batch.mailbox === false
                ? "manual"
                : "legacy",
          currentBatch,
          imported,
        );
        if (result.duplicate) {
          duplicates++;
          continue;
        }
        if (batch.demo === true && typeof item.alt === "string" && item.alt)
          store.review(result.photo.id, item.alt, false);
        added++;
        bytes += data.length;
      }
      // The receipt and totals commit with the images. Parts may arrive in
      // any order, including after a retry of an already committed part.
      if (split) recordPart.run(id, report, split.number, split.total);
      if (!prior) clearSkips.run(report);
      let remaining = skipped;
      for (const reason of skipCodes) {
        const n = counts(batch.stats?.["skip_" + reason], remaining);
        if (n) {
          recordSkip.run(report, reason, n);
          remaining -= n;
        }
      }
      save.run(
        report,
        Date.now(),
        Number(batch.demo === true),
        added + (prior?.added ?? 0),
        duplicates + (prior?.duplicates ?? 0),
        skipped + (prior?.skipped ?? 0),
        original + (prior?.original ?? 0),
        bytes + (prior?.bytes ?? 0),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function drain() {
    if (!folder) return;
    problem = "";
    let processed = false;
    const files = (await readdir(folder))
      .filter((f) => filePattern.test(f))
      .sort();
    for (const name of files.slice(0, 20)) {
      const file = path.join(folder, name);
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > maxPacket) throw invalid();
        const id = name.slice(0, 64);
        const data = JSON.parse(await readFile(file, "utf8"));
        if (name.endsWith(".match")) {
          if (
            !Array.isArray(data) ||
            data.length > 35 ||
            data.some(
              (key) => typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key),
            )
          )
            throw invalid();
          if (seen.get(received.get(id)?.report ?? id)?.demo === 0) {
            for (const key of data) store.confirmHistory(key);
          } else if (files.includes(id + ".json")) continue;
        } else commit(id, data);
        processed = true;
        // Only acknowledge the temporary packet after committing all new photos.
        await unlink(file);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        problem =
          err?.status === 413
            ? "Лимит 256 МБ. Пакет остаётся в очереди до освобождения места."
            : "Пакет не обработан. Проверьте очередь локального агента.";
      }
    }
    return processed;
  }

  return {
    sync() {
      if (!running)
        running = drain()
          .catch(() => {
            problem = "Папка агента недоступна.";
          })
          .finally(() => {
            running = undefined;
          });
      return running;
    },
    issue: () => problem,
    overview: () => ({
      reports: recent.all().map((row) => {
        if (!row.skipped) return row;
        const reasons = skips.all(row.id);
        if (reasons.length)
          row.skipReasons = Object.fromEntries(
            reasons.map(({ reason, amount }) => [reason, amount]),
          );
        return row;
      }),
      issue: problem,
      agent: Boolean(folder),
    }),
  };
}
