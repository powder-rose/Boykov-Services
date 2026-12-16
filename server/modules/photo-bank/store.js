import { createHash } from "node:crypto";

export const MAX_BYTES = 320 * 1024;
const QUOTA = 256 * 1024 * 1024;
function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

// Accept the opaque lossy, single-frame WebP profile produced by our canvas.
// Reject extra chunks (including EXIF, XMP, animation and thumbnails).
export function dimensions(b) {
  if (!Buffer.isBuffer(b) || b.length < 32 || b.length > MAX_BYTES)
    reject(413, "Ожидается WebP до 320 КБ.");
  const length = b.readUInt32LE(16);
  if (
    b.toString("latin1", 0, 4) !== "RIFF" ||
    b.readUInt32LE(4) !== b.length - 8 ||
    b.toString("latin1", 8, 16) !== "WEBPVP8 " ||
    length + 20 + (length % 2) !== b.length ||
    (b[20] & 1) !== 0 ||
    b.readUIntLE(20, 3) >>> 5 >= length - 10 ||
    b.readUIntBE(23, 3) !== 0x9d012a
  )
    reject(415, "Нужен статичный WebP без метаданных.");
  const width = b.readUInt16LE(26) & 16383;
  const height = b.readUInt16LE(28) & 16383;
  if (!width || !height || Math.max(width, height) > 1600)
    reject(422, "Максимальная сторона снимка — 1600 пикселей.");
  return { width, height };
}

export function photoStore(db, limit = QUOTA) {
  db.exec(`CREATE TABLE IF NOT EXISTS lab_photos (
    id TEXT PRIMARY KEY, alt TEXT NOT NULL, width INTEGER NOT NULL,
    height INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0,
    webp BLOB NOT NULL)`);
  const columns = db.prepare("PRAGMA table_info(lab_photos)").all();
  for (const [name, type] of [
    ["source", "TEXT NOT NULL DEFAULT 'legacy'"],
    ["category", "TEXT NOT NULL DEFAULT 'pending'"],
    ["protected", "INTEGER NOT NULL DEFAULT 1"],
    ["imported", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    if (!columns.some((c) => c.name === name))
      db.exec("ALTER TABLE lab_photos ADD COLUMN " + name + " " + type);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS photo_reclaimed (
    id TEXT PRIMARY KEY, category TEXT NOT NULL, bytes INTEGER NOT NULL, removed INTEGER NOT NULL)`);
  const fields =
    "id, alt, width, height, approved, source, category, protected, length(webp) AS size";
  const find = db.prepare("SELECT " + fields + " FROM lab_photos WHERE id=?");
  const usage = () =>
    db
      .prepare("SELECT coalesce(sum(length(webp)),0) AS n FROM lab_photos")
      .get().n;
  const caption = (s) => {
    if (typeof s !== "string" || !s.trim() || s.length > 300)
      reject(400, "Введите описание до 300 символов.");
    return s.trim();
  };
  // Called in the same transaction as the entire incoming message.
  function makeSpace(needed, batch) {
    if (needed <= 0) return;
    const victims = db
      .prepare(
        `SELECT id, category, length(webp) AS bytes
      FROM lab_photos WHERE source='mail' AND approved=0 AND protected=0
      ORDER BY CASE category WHEN 'document' THEN 0 WHEN 'private' THEN 0
        WHEN 'unrelated' THEN 1 WHEN 'unclear' THEN 2 WHEN 'keep' THEN 4 ELSE 3 END, imported, rowid`,
      )
      .all();
    for (const p of victims) {
      if (batch.has(p.id)) continue;
      db.prepare("INSERT OR REPLACE INTO photo_reclaimed VALUES(?,?,?,?)").run(
        p.id,
        p.category,
        p.bytes,
        Date.now(),
      );
      db.prepare("DELETE FROM lab_photos WHERE id=?").run(p.id);
      needed -= p.bytes;
      if (needed <= 0) return;
    }
    reject(413, "Лимит фотобанка исчерпан.");
  }
  return {
    add(bytes, source = "manual", batch = new Set()) {
      const { width, height } = dimensions(bytes);
      const id = createHash("sha256").update(bytes).digest("hex");
      batch.add(id);
      const old = find.get(id);
      if (old) {
        if (source === "manual")
          db.prepare("UPDATE lab_photos SET protected=1 WHERE id=?").run(id);
        return { photo: find.get(id), duplicate: true };
      }
      if (
        source === "mail" &&
        db.prepare("SELECT 1 FROM photo_reclaimed WHERE id=?").get(id)
      )
        return { duplicate: true };
      const need = usage() + bytes.length - limit;
      if (need > 0) {
        if (source !== "mail" || !db.isTransaction)
          reject(413, "Лимит фотобанка исчерпан.");
        makeSpace(need, batch);
      }
      db.prepare(
        "INSERT INTO lab_photos(id,alt,width,height,webp,source,protected,imported) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        id,
        "",
        width,
        height,
        bytes,
        source,
        Number(source !== "mail"),
        Date.now(),
      );
      return { photo: find.get(id), duplicate: false };
    },
    confirmHistory(id) {
      return db
        .prepare(
          "UPDATE lab_photos SET source='verified' WHERE id=? AND source='legacy' AND alt='' AND approved=0 AND category IN ('pending','checked')",
        )
        .run(id).changes;
    },
    nextForCheck(online = false, afterFailure = null) {
      return (
        db
          .prepare(
            `SELECT id FROM lab_photos
        WHERE ((source='mail' AND protected=0) OR source='verified') AND approved=0 AND
        (category='pending' OR (?=1 AND category='checked'))
        ORDER BY rowid <= coalesce((SELECT rowid FROM lab_photos WHERE id=?), 0),
        category='pending' DESC,rowid`,
          )
          .get(Number(online), afterFailure)?.id || null
      );
    },
    eligible(id) {
      const p = find.get(id);
      return (
        p &&
        ((p.source === "mail" && !p.protected) || p.source === "verified") &&
        !p.approved &&
        ["checked", "pending"].includes(p.category)
      );
    },
    classify(id, category, alt = "") {
      if (
        ![
          "keep",
          "document",
          "private",
          "unrelated",
          "unclear",
          "checked",
        ].includes(category)
      )
        reject(400, "Неизвестная категория.");
      const text = category === "keep" && alt ? caption(alt) : "";
      const result = db
        .prepare(
          `UPDATE lab_photos SET category=?,alt=?
        WHERE id=? AND approved=0 AND ((source='mail' AND protected=0) OR source='verified')
        AND category IN ('pending','checked')`,
        )
        .run(category, text, id);
      return Boolean(result.changes);
    },
    protect(id) {
      if (
        !db
          .prepare(
            "UPDATE lab_photos SET protected=1,category='keep' WHERE id=? AND approved=0",
          )
          .run(id).changes
      )
        reject(404, "Фото недоступно.");
    },
    stats() {
      return db
        .prepare(
          `SELECT count(*) AS total,coalesce(sum(approved),0) AS approved,
        coalesce(sum(length(webp)),0) AS used,
        coalesce(sum(((source='mail' AND protected=0) OR source='verified') AND category='pending' AND approved=0),0) AS pending,
        coalesce(sum(((source='mail' AND protected=0) OR source='verified') AND category='checked' AND approved=0),0) AS checked,
        coalesce(sum(category IN ('document','private','unrelated','unclear')),0) AS hidden,
        (SELECT count(*) FROM photo_reclaimed) AS removed FROM lab_photos`,
        )
        .get();
    },
    list(approvedOnly = false) {
      return {
        items: db
          .prepare(
            "SELECT " +
              fields +
              " FROM lab_photos " +
              (approvedOnly ? "WHERE approved=1 " : "") +
              "ORDER BY rowid DESC",
          )
          .all(),
        used: usage(),
        removed: db.prepare("SELECT count(*) AS n FROM photo_reclaimed").get()
          .n,
        limit,
      };
    },
    get(id, approvedOnly) {
      const row = db
        .prepare("SELECT webp FROM lab_photos WHERE id=? AND approved>=?")
        .get(id, Number(Boolean(approvedOnly)));
      if (!row) reject(404, "Фото недоступно.");
      return Buffer.from(row.webp);
    },
    review(id, alt, approved) {
      if (typeof approved !== "boolean") reject(400, "Неверный статус.");
      const current = find.get(id);
      if (!current) reject(404, "Фото не найдено.");
      if (
        approved &&
        ["document", "private", "unrelated", "unclear"].includes(
          current.category,
        )
      )
        reject(409, "Сначала проверьте снимок и верните его из отсева.");
      const text = approved || alt ? caption(alt) : "";
      db.prepare(
        "UPDATE lab_photos SET alt=?,approved=?,protected=1 WHERE id=?",
      ).run(text, Number(approved), id);
      return find.get(id);
    },
    remove(id) {
      if (!db.prepare("DELETE FROM lab_photos WHERE id=?").run(id).changes)
        reject(404, "Фото не найдено.");
    },
  };
}
