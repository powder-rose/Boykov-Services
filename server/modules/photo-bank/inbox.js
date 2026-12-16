import { readdir, lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { MAX_BYTES } from "./store.js";

const filePattern = /^[a-f0-9]{64}\.(?:json|match)$/;
const maxPacket = 16 * 1024 * 1024;
const invalid = () =>
  Object.assign(new Error("Повреждён пакет фотографий."), { status: 422 });

export function reportInbox(db, store, folder) {
  db.exec(`CREATE TABLE IF NOT EXISTS photo_reports (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, demo INTEGER NOT NULL,
    added INTEGER NOT NULL, duplicates INTEGER NOT NULL, skipped INTEGER NOT NULL,
    original INTEGER NOT NULL, bytes INTEGER NOT NULL)`);
  const seen = db.prepare("SELECT 1 FROM photo_reports WHERE id=?");
  const save = db.prepare(
    "INSERT INTO photo_reports VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const recent = db.prepare(
    "SELECT * FROM photo_reports ORDER BY rowid DESC LIMIT 10",
  );
  let running;
  let problem = "";

  function commit(id, batch) {
    if (seen.get(id)) return;
    if (
      batch?.id !== id ||
      !Array.isArray(batch.photos) ||
      batch.photos.length > 35
    )
      throw invalid();
    const counts = (n, max) =>
      Number.isSafeInteger(n) && n >= 0 && n <= max ? n : 0;
    let added = 0,
      bytes = 0,
      duplicates = counts(batch.stats?.duplicates, 35);
    const skipped = batch.photos.length
      ? counts(batch.stats?.skipped, 35)
      : Math.max(1, counts(batch.stats?.skipped, 35));
    const original = counts(batch.stats?.before, 40 * 1024 * 1024);
    db.exec("BEGIN IMMEDIATE");
    try {
      const currentBatch = new Set();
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
      save.run(
        id,
        Date.now(),
        Number(batch.demo === true),
        added,
        duplicates,
        skipped,
        original,
        bytes,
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
          if (
            db
              .prepare("SELECT 1 FROM photo_reports WHERE id=? AND demo=0")
              .get(id)
          ) {
            for (const key of data) store.confirmHistory(key);
          } else if (files.includes(id + ".json")) continue;
        } else commit(id, data);
        // Only acknowledge the temporary packet after committing all new photos.
        await unlink(file);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        problem =
          err?.status === 413
            ? "Лимит 256 МБ. Недостаточно незащищённых снимков для очистки. Пакет остаётся в очереди."
            : "Пакет не обработан. Проверьте очередь локального агента.";
      }
    }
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
    overview: () => ({
      reports: recent.all(),
      issue: problem,
      agent: Boolean(folder),
    }),
  };
}
