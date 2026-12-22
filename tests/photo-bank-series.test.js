import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import sharp from "sharp";
import { photoStore } from "../server/modules/photo-bank/store.js";
import { createSeries } from "../server/modules/photo-bank/series.js";
import {
  measure,
  profile,
  similar,
} from "../server/modules/photo-bank/similarity.js";
import {
  registerPhotoBank,
  registerPhotoExchange,
} from "../server/modules/photo-bank/routes.js";

// Independent of the site repository and any real mail. Contrasting rails,
// switches and a cable trunk make compression and movement reproducible.
function cabinet() {
  const bars = Array.from(
    { length: 5 },
    (_, i) =>
      '<rect x="45" y="' +
      (35 + i * 72) +
      '" width="370" height="46" fill="#eceee7"/>' +
      Array.from(
        { length: 11 },
        (_, j) =>
          '<rect x="' +
          (51 + j * 32) +
          '" y="' +
          (45 + i * 72) +
          '" width="20" height="' +
          (10 + ((i * 7 + j * 3) % 23)) +
          '" fill="' +
          ((i + j) % 3 ? "#293542" : "#347dac") +
          '"/>',
      ).join(""),
  ).join("");
  return sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><rect width="640" height="420" fill="#b7c3c6"/><rect x="22" y="12" width="410" height="385" fill="#202c26"/>' +
        bars +
        '<path d="M470 0L490 250Q480 340 350 410" stroke="#dd6a28" stroke-width="24" fill="none"/></svg>',
    ),
  );
}
const webp = (im, quality = 87) =>
  im.removeAlpha().webp({ quality }).toBuffer();
async function identify(bytes) {
  const { width, height } = await sharp(bytes).metadata();
  return profile(await measure(bytes, width, height), width, height);
}
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const store = photoStore(db),
    engine = createSeries(db, store);
  t.after(() => {
    engine.stop();
    db.close();
  });
  const add = (bytes, alt) => {
    const { photo } = store.add(bytes, "mail");
    if (alt) store.decide(photo.id, "keep", alt);
    return photo.id;
  };
  const read = () => {
    const items = store.list().items;
    const stats = engine.annotate(items);
    return { items, stats };
  };
  return { db, store, engine, add, read };
}

test("recognizes mild edits and prefers a focused full-sized frame", async () => {
  const original = await identify(await webp(cabinet()));
  assert.ok(original);
  for (const version of [
    cabinet().resize(280),
    cabinet().blur(3),
    cabinet().modulate({ brightness: 0.8 }),
    cabinet().extract({ left: 11, top: 8, width: 616, height: 404 }),
  ]) {
    const variant = await identify(await webp(version));
    assert.ok(similar(original, variant));
    assert.ok(similar(variant, original));
  }
  assert.ok(
    original.quality > (await identify(await webp(cabinet().blur(3)))).quality,
  );
  assert.ok(
    original.quality >
      (await identify(await webp(cabinet().resize(280)))).quality,
  );
  const plain = sharp({
    create: { width: 320, height: 180, channels: 3, background: "#999999" },
  });
  for (const different of [
    plain,
    cabinet().flop(),
    cabinet().extract({ left: 40, top: 12, width: 320, height: 210 }),
    cabinet().resize(260, 400, { fit: "fill" }),
  ])
    assert.equal(
      similar(original, await identify(await webp(different))),
      false,
    );
});

test("series can replace and revoke the winner without touching ALT, status or originals", async (t) => {
  const { db, store, engine, add, read } = fixture(t);
  const soft = add(await webp(cabinet().blur(2.4)), "Электрический щит");
  const small = add(await webp(cabinet().resize(320)), "Общий вид щита");
  const hidden = add(await webp(cabinet(), 95));
  store.decide(hidden, "document", "Документ с текстом");
  await engine.sync();
  assert.equal(read().stats.alternatives, 1);
  const good = await webp(cabinet());
  const winner = add(good, "Открытый щит с автоматами");
  const next = engine.sync();
  assert.equal(read().stats.pending, 1);
  await next;
  let { items, stats } = read();
  assert.deepEqual(stats, {
    groups: 1,
    alternatives: 2,
    pending: 0,
    unavailable: 0,
  });
  assert.deepEqual(
    items.filter((x) => x.approved).map((x) => x.series),
    [winner, winner, winner],
  );
  assert.ok(
    items.every((x) => (x.id === hidden ? !x.series : x.seriesSize === 3)),
  );
  assert.deepEqual(store.get(winner, true), good);
  assert.equal(items.find((x) => x.id === soft).alt, "Электрический щит");
  assert.equal(
    db.prepare("SELECT visual FROM lab_photos WHERE id=?").get(hidden).visual,
    null,
  );
  // Simulate process restart. A warm cache must not reread any WebP.
  const restored = createSeries(db, {
    get: () => assert.fail("unexpected image decode"),
  });
  await restored.sync();
  const after = store.list(true).items;
  assert.deepEqual(restored.annotate(after), stats);
  assert.ok(after.every((x) => x.series === winner));
  restored.stop();
  store.review(winner, "Открытый щит с автоматами", false);
  await engine.sync();
  assert.equal(read().stats.alternatives, 1);
  assert.ok(read().items.every((x) => x.series !== winner));
  assert.ok(!read().items.find((x) => x.id === winner).series);
  store.remove(soft);
  await engine.sync();
  assert.equal(read().stats.groups, 0);
  assert.ok(!read().items.find((x) => x.id === small).series);
  assert.equal(store.list(true).items.length, 1);
});

test("an isolated unscorable image does not affect the rest of the archive", async (t) => {
  const { engine, add, read } = fixture(t);
  add(await webp(cabinet().resize(52)), "Миниатюра");
  add(await webp(cabinet()), "Один ракурс");
  add(await webp(cabinet().blur(1.7)), "Другой размер");
  await engine.sync();
  assert.equal(read().stats.unavailable, 1);
  assert.equal(read().items.filter((p) => p.visualUnavailable).length, 1);
  assert.equal(read().stats.alternatives, 1);
  assert.equal(read().items.length, 3);
  assert.equal(engine.issue(), "");
});

test("exchange and bank share grouping, restrict exports and exclude revoked pictures immediately", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = photoStore(db);
  const app = express(),
    token = "d".repeat(64);
  app.use(express.json());
  registerPhotoExchange(app, db, token);
  app.use((req, res, next) => {
    req.actor = { role: "admin" };
    next();
  });
  registerPhotoBank(app, db, "");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    app.locals.stopPhotoBank();
    server.close();
    db.close();
  });
  const base = "http://127.0.0.1:" + server.address().port + "/api/";
  const headers = { authorization: "Bearer " + token };
  async function patch(id, approved) {
    const response = await fetch(base + "photo-bank/" + id, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alt: "Одобрено " + id.slice(0, 4), approved }),
    });
    assert.equal(response.status, 200);
  }
  const first = store.add(await webp(cabinet())).photo.id;
  const other = store.add(await webp(cabinet().blur(2.5))).photo.id;
  const pending = store.add(await webp(cabinet(), 41)).photo.id;
  await patch(first, true);
  await patch(other, true);
  await app.locals.photoSeries.sync();
  const exported = () =>
    fetch(base + "photo-exchange", { headers }).then((r) => r.json());
  const result = await exported();
  assert.equal(result.items.length, 2);
  assert.ok(
    result.items.every((x) => x.series === first && x.seriesSize === 2),
  );
  assert.ok(!JSON.stringify(result).includes(pending));
  assert.ok(
    result.items.every(
      (x) =>
        Object.keys(x).sort().join(",") ===
        "alt,height,id,series,seriesSize,width",
    ),
  );
  const internal = await (await fetch(base + "photo-bank")).json();
  assert.equal(internal.comparison.groups, 1);
  assert.equal(internal.items.length, 3);
  assert.ok(internal.items.every((x) => !("visual" in x)));
  await patch(first, false);
  const last = await exported();
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].id, other);
  assert.equal(last.items[0].series, undefined);
  assert.ok(!JSON.stringify(last).includes(first));
});
