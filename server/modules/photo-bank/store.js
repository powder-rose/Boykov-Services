import { editorialCategory, excluded, localCaptions } from "./editorial.js";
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
    ["agent", "TEXT NOT NULL DEFAULT 'archive'"],
    ["visual", "BLOB"],
  ]) {
    if (!columns.some((c) => c.name === name))
      db.exec("ALTER TABLE lab_photos ADD COLUMN " + name + " " + type);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS photo_reclaimed (
    id TEXT PRIMARY KEY, category TEXT NOT NULL, bytes INTEGER NOT NULL, removed INTEGER NOT NULL)`);
  // Old installations did not distinguish an explicit revocation from an
  // unreviewed protected caption. Never re-enable such a photo silently.
  db.exec(`UPDATE lab_photos SET agent='user' WHERE agent='archive' AND
    (source='demo' OR (approved=0 AND protected=1 AND alt<>'' AND category IN ('keep','unrelated','manual')));
    CREATE TABLE IF NOT EXISTS photo_agent_log(
      seq INTEGER PRIMARY KEY, created INTEGER NOT NULL, photo TEXT NOT NULL,
      event TEXT NOT NULL, duration INTEGER NOT NULL, retry INTEGER NOT NULL)`);
  const log = db.prepare(
    "INSERT INTO photo_agent_log(created,photo,event,duration,retry) VALUES(?,?,?,?,?)",
  );
  const trimLog = db.prepare("DELETE FROM photo_agent_log WHERE seq <= ?");
  const fields =
    "id, alt, width, height, approved, source, category, protected, agent, length(webp) AS size";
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
  const approvedCaption = db.prepare(
    "SELECT alt FROM lab_photos WHERE id=? AND approved=1",
  );
  const queue = `SELECT id FROM lab_photos WHERE agent IN ('new','archive')
    AND id NOT IN (SELECT value FROM json_each(?))`;
  const recent = db.prepare(
    queue +
      ` ORDER BY category='requested' DESC, agent='new' DESC,
      CASE WHEN agent='new' AND rowid > ? THEN imported ELSE 0 END DESC,
      rowid LIMIT 1`,
  );
  const oldest = db.prepare(queue + " ORDER BY rowid LIMIT 1");
  let automatic = false;
  // Called in the same transaction as the entire incoming message.
  function makeSpace(needed, batch) {
    if (needed <= 0) return;
    const victims = db
      .prepare(
        `SELECT id, category, length(webp) AS bytes
      FROM lab_photos WHERE source='mail' AND approved=0 AND protected=0
        AND category NOT IN ('requested','manual')
        AND (?=0 OR agent NOT IN ('new','archive'))
      ORDER BY CASE category WHEN 'document' THEN 0 WHEN 'private' THEN 0
        WHEN 'marking' THEN 1 WHEN 'lamp' THEN 1 WHEN 'unrelated' THEN 1 WHEN 'unclear' THEN 2 WHEN 'keep' THEN 4 ELSE 3 END, imported, rowid`,
      )
      .all(Number(automatic));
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
    note(id, event, started, retry = 0, now = Date.now()) {
      const seq = log.run(
        now,
        id,
        event,
        Math.max(0, now - started),
        retry,
      ).lastInsertRowid;
      if (seq > 100) trimLog.run(seq - 100);
    },
    activity() {
      return db
        .prepare(
          "SELECT seq,created,photo,event,duration,retry FROM photo_agent_log ORDER BY seq DESC LIMIT 30",
        )
        .all();
    },
    startAutomatic() {
      automatic = true;
      return db
        .prepare("SELECT coalesce(max(rowid),0) AS n FROM lab_photos")
        .get().n;
    },
    nextAutomatic(skip, after = Number.MAX_SAFE_INTEGER, fair = false) {
      const reserved = JSON.stringify(skip);
      const row = fair ? oldest.get(reserved) : recent.get(reserved, after);
      return row?.id || null;
    },
    canRetry(id) {
      return ["new", "archive"].includes(find.get(id)?.agent);
    },
    decide(id, category, alt) {
      if (!["keep", "manual", ...excluded].includes(category))
        reject(400, "Неизвестная категория.");
      // No automatic approval without a valid caption. A manual override wins
      // even if the request had already been sent when the operator intervened.
      const text = category === "manual" ? "" : caption(alt);
      return Boolean(
        db
          .prepare(
            `UPDATE lab_photos
        SET category=?,alt=CASE WHEN ?='manual' OR (approved=1 AND trim(alt)<>'') THEN alt ELSE ? END,
          approved=CASE WHEN ?='keep' THEN 1 ELSE 0 END, agent='done'
        WHERE id=? AND agent IN ('new','archive')`,
          )
          .run(category, category, text, category, id).changes,
      );
    },
    matchesApproved(photos) {
      return photos.every(
        (p) =>
          typeof p?.id === "string" &&
          typeof p.alt === "string" &&
          approvedCaption.get(p.id)?.alt === p.alt,
      );
    },
    canGenerate(count) {
      return usage() + count * MAX_BYTES <= limit;
    },
    addGenerated(bytes, alt) {
      const text = caption(alt);
      if (editorialCategory(text) !== "keep")
        reject(422, "Иллюстрация не прошла проверку.");
      db.exec("SAVEPOINT save_illustration");
      try {
        const { photo, duplicate } = this.add(bytes, "generated");
        // A duplicate may be a revoked or unreviewed original. Never reapprove it.
        if (duplicate) reject(409, "Повтор изображения.");
        db.prepare(
          "UPDATE lab_photos SET alt=?, approved=1, category='keep', agent='done' WHERE id=?",
        ).run(text, photo.id);
        db.exec("RELEASE save_illustration");
        return photo.id;
      } catch (error) {
        db.exec("ROLLBACK TO save_illustration; RELEASE save_illustration");
        throw error;
      }
    },
    add(bytes, source = "manual", batch = new Set(), imported = Date.now()) {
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
        "INSERT INTO lab_photos(id,alt,width,height,webp,source,protected,imported,agent) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        id,
        "",
        width,
        height,
        bytes,
        source,
        Number(source !== "mail"),
        imported,
        source === "mail" ? "new" : "local",
      );
      return { photo: find.get(id), duplicate: false };
    },
    confirmHistory(id) {
      return db
        .prepare(
          "UPDATE lab_photos SET source='verified', agent='new' WHERE id=? AND source='legacy' AND alt='' AND approved=0 AND category IN ('pending','checked')",
        )
        .run(id).changes;
    },
    // Revisit previous automatic decisions locally. Never alter an editor's work.
    revisit() {
      const rows = db
        .prepare(
          `SELECT id,alt,category FROM lab_photos
        WHERE source='mail' AND protected=0 AND approved=0 AND
        (category='keep' OR (category IN ('private','document') AND alt=''))`,
        )
        .all();
      const update = db.prepare(
        "UPDATE lab_photos SET category=?,alt=? WHERE id=?",
      );
      for (const p of rows) {
        if (p.category !== "keep")
          update.run(p.category, localCaptions[p.category], p.id);
        else {
          const category = editorialCategory(p.alt);
          if (category !== "keep") update.run(category, p.alt, p.id);
        }
      }
    },
    requestCaptions(ids) {
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 100 ||
        !ids.every((id) => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))
      )
        reject(400, "Выберите от 1 до 100 фотографий.");
      // Explicit permission covers only the selected unscreened frames.
      return db
        .prepare(
          `UPDATE lab_photos SET category='requested',agent='new'
        WHERE id IN (SELECT value FROM json_each(?)) AND alt='' AND approved=0
        AND category IN ('manual','pending','checked','keep')`,
        )
        .run(JSON.stringify(ids)).changes;
    },
    nextRequested(skip) {
      return (
        db
          .prepare(
            `SELECT id FROM lab_photos WHERE category='requested'
        AND approved=0 AND alt='' AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY rowid LIMIT 1`,
          )
          .get(JSON.stringify(skip))?.id || null
      );
    },
    nextForCheck(online = false, afterFailure = null, skip = []) {
      return (
        db
          .prepare(
            `SELECT id FROM lab_photos
        WHERE ((source='mail' AND protected=0) OR source='verified') AND approved=0 AND
        (category='pending' OR (?=1 AND (category='checked' OR (alt='' AND source='mail' AND category IN ('keep','unrelated','unclear','lamp','marking')))))
        AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY rowid <= coalesce((SELECT rowid FROM lab_photos WHERE id=?), 0),
        category='pending' DESC, category='checked' DESC,rowid LIMIT 1`,
          )
          .get(Number(online), JSON.stringify(skip), afterFailure)?.id || null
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
      if (!["keep", "checked", "manual", ...excluded].includes(category))
        reject(400, "Неизвестная категория.");
      const text = alt ? caption(alt) : "";
      const result = db
        .prepare(
          `UPDATE lab_photos SET category=?,alt=?
        WHERE id=? AND approved=0 AND (
          (category='requested' AND alt='') OR
          (((source='mail' AND protected=0) OR source='verified') AND category IN ('pending','checked')) OR
          (source='mail' AND protected=0 AND alt='' AND (?<>'' OR ?='manual') AND category IN ('keep','unrelated','unclear','lamp','marking'))
        )`,
        )
        .run(category, text, id, text, category);
      return Boolean(result.changes);
    },
    exclude(id) {
      if (
        !db
          .prepare(
            "UPDATE lab_photos SET category='unrelated', protected=1,agent='user' WHERE id=? AND approved=0",
          )
          .run(id).changes
      )
        reject(409, "Нельзя скрыть одобренный или удалённый снимок.");
    },
    protect(id) {
      if (
        !db
          .prepare(
            "UPDATE lab_photos SET protected=1,category='keep',agent='user' WHERE id=? AND approved=0",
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
        coalesce(sum(category IN ('document','private','unrelated','unclear','lamp','marking')),0) AS hidden,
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
      if (approved && excluded.includes(current.category))
        reject(409, "Сначала проверьте снимок и верните его из отсева.");
      const text = approved || alt ? caption(alt) : "";
      db.prepare(
        "UPDATE lab_photos SET alt=?,approved=?,protected=1,agent='user',category=CASE WHEN category IN ('pending','checked','manual','requested') THEN 'keep' ELSE category END WHERE id=?",
      ).run(text, Number(approved), id);
      return find.get(id);
    },
    remove(id) {
      if (!db.prepare("DELETE FROM lab_photos WHERE id=?").run(id).changes)
        reject(404, "Фото не найдено.");
    },
  };
}
