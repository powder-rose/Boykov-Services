import { test } from "node:test";
import { initialConcurrency } from "../server/modules/photo-bank/pace.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import express from "express";
import { photoStore } from "../server/modules/photo-bank/store.js";
import {
  startScreening,
  inspectMailPhoto,
  previewWebp,
} from "../server/modules/photo-bank/screen.js";
import {
  createVision,
  mailConcurrency,
} from "../server/modules/photo-bank/vision.js";
import {
  registerPhotoBank,
  registerPhotoExchange,
} from "../server/modules/photo-bank/routes.js";
import { selectPhotos } from "../server/modules/photo-bank/gateway.js";
import { editorialCategory } from "../server/modules/photo-bank/editorial.js";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const store = photoStore(db);
  t.after(() => db.close());
  return { db, store };
}
async function webp(n = 1) {
  const raw = Buffer.alloc(800 * 480, n * 12);
  raw.fill(190, 800 * 240);
  return sharp(raw, { raw: { width: 800, height: 480, channels: 1 } })
    .webp()
    .toBuffer();
}
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await sleep(12);
  }
  assert.fail("condition not met");
}
const mockVision = (transport) =>
  createVision({
    key: "local-test",
    model: "mock",
    concurrency: mailConcurrency,
    transport: async (_, request) => {
      const payload = JSON.parse(request.body).messages[0].content;
      assert.match(payload[0].text, /NWDElectricity/);
      const bytes = Buffer.from(
        payload[1].image_url.url.split(",")[1],
        "base64",
      );
      assert.ok((await sharp(bytes).metadata()).width <= 640);
      const result = await transport(bytes);
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(result) },
          },
        ],
      });
    },
  });

test("stamp and lamp close-ups stay separate from useful installation and inspection pictures", () => {
  for (const [alt, expected] of [
    ["Круглая печать на дверце электрощита", "marking"],
    ["Пломба на корпусе щита", "marking"],
    ["Наклейка на металлическом шкафу", "marking"],
    ["Пустой патрон без лампы", "lamp"],
    ["Светодиодная лампа на столе", "lamp"],
    ["Светильник на потолке", "lamp"],
    ["Открытый щит с наклейкой и рядом автоматических выключателей", "keep"],
    ["Измерение освещённости люксметром под светильником", "keep"],
    ["Аварийный светильник с аккумулятором", "keep"],
    ["Специалист меняет лампу", "keep"],
    ["Проводники на шине PE с маркировкой", "keep"],
    ["Закрытая папка на столе", "keep"],
  ])
    assert.equal(editorialCategory(alt), expected, alt);
});

test("every outcome has ALT, face tags are ignored and sensitive details stay out", async () => {
  const data = await webp();
  for (const [category, alt, expected] of [
    ["keep", "Печать на дверце щита", "marking"],
    ["lamp", "Потолочный светильник", "lamp"],
    ["face", "Специалист рядом со щитом", "keep"],
    ["keep", "Специалист осматривает кабельный ввод", "keep"],
    ["private", "Номер 783491239", "private"],
    ["document", "Договор 783491239", "document"],
    ["unrelated", "Стул в коридоре", "unrelated"],
    ["unclear", "Размытый силуэт шкафа", "unclear"],
  ]) {
    const shot = await inspectMailPhoto(
      data,
      mockVision(() => ({ category, alt })),
    );
    assert.equal(shot.category, expected);
    assert.ok(shot.alt.length);
    assert.doesNotMatch(shot.alt, /783491239/);
    if (!["document", "private"].includes(category))
      assert.equal(shot.alt, alt);
  }
});

test("mail starts with three independent slots, no duplicate work and manual priority bypasses a stalled photo", async (t) => {
  const { store } = fixture(t);
  const photos = await Promise.all([1, 2, 3, 4, 5, 6].map(webp));
  const ids = photos.map((data) => store.add(data, "mail").photo.id);
  const gate = Promise.withResolvers();
  let active = 0,
    peak = 0,
    calls = 0;
  const seen = new Set();
  const worker = startScreening(
    store,
    mockVision(async (data) => {
      const key = data.toString("base64");
      assert.ok(!seen.has(key));
      seen.add(key);
      const index = ++calls;
      peak = Math.max(peak, ++active);
      if (index <= initialConcurrency) await gate.promise;
      active--;
      return { category: "keep", alt: "Клеммы и автоматы в щите" };
    }),
  );
  try {
    worker.wake();
    worker.wake();
    await until(() => calls >= initialConcurrency);
    assert.equal(calls, 3);
    assert.deepEqual(worker.active(), ids.slice(0, initialConcurrency));
    const same = worker.priority(ids[0]);
    assert.equal(same, worker.priority(ids[0]));
    assert.equal((await worker.priority(ids[5])).category, "keep");
    assert.equal(peak, initialConcurrency + 1);
    store.review(ids[0], "Подпись редактора", true);
    store.protect(ids[1]);
    store.remove(ids[2]);
    gate.resolve();
    await until(() => !worker.active().length && calls === 6);
    assert.equal(seen.size, 6);
    assert.equal(
      store.list(true).items.find((p) => p.id === ids[0]).alt,
      "Подпись редактора",
    );
    assert.equal(store.list(true).items.length, 4);
    assert.equal(store.list().items.find((p) => p.id === ids[1]).alt, "");
    assert.equal(store.list().items.length, 5);
    assert.equal(store.nextForCheck(true), null);
  } finally {
    worker.stop();
    gate.resolve();
  }
});

test("an isolated failure does not block the rest, rate limiting pauses new requests", async (t) => {
  const { store } = fixture(t);
  for (let n = 1; n < 7; n++) store.add(await webp(n), "mail");
  let calls = 0;
  const worker = startScreening(store, async () => {
    if (++calls === 1) throw Object.assign(Error(), { code: "TIMEOUT" });
    return { review: false, alt: "Тепловизор на штативе" };
  });
  try {
    await until(() => store.stats().pending === 1 && !worker.active().length);
    assert.equal(calls, 6);
    assert.match(worker.issue(), /повтора/);
  } finally {
    worker.stop();
  }
  for (let n = 8; n < 13; n++) store.add(await webp(n), "mail");
  let limited = 0;
  const again = startScreening(store, async () => {
    limited++;
    throw Object.assign(Error(), { code: "HTTP_429" });
  });
  try {
    await until(() => limited === initialConcurrency && !again.active().length);
    again.wake();
    assert.equal(again.active().length, 0);
    assert.match(again.issue(), /ограничил/);
  } finally {
    again.stop();
  }
});

test("historical filter is idempotent and keeps protected, approved and manually uploaded work", async (t) => {
  const { store } = fixture(t);
  const ids = [];
  const alt = "Пломба на дверце щита";
  for (let n = 1; n <= 4; n++) {
    const id = store.add(await webp(n), n === 4 ? "manual" : "mail").photo.id;
    ids.push(id);
    if (n === 4) store.review(id, alt, false);
    else store.classify(id, "keep", alt);
  }
  store.protect(ids[1]);
  store.review(ids[2], alt, true);
  store.revisit();
  store.revisit();
  assert.equal(store.stats().hidden, 1);
  assert.throws(() => store.review(ids[0], alt, true), { status: 409 });
  assert.equal(store.list().items.find((x) => x.id === ids[0]).alt, alt);
  assert.equal(store.requestCaptions(ids), 0);
  store.protect(ids[0]);
  store.revisit();
  assert.equal(store.stats().hidden, 0);
  assert.equal(store.list(true).items.length, 1);
});

test("mail packet to review and opted-in batch to persistent ALT, with no external network", async (t) => {
  const { db, store } = fixture(t);
  const dir = await mkdtemp(join(tmpdir(), "photo-queue-"));
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.actor = { role: "admin" };
    next();
  });
  let calls = 0;
  const describe = mockVision(async () => {
    calls++;
    return { category: "keep", alt: "Пломба на дверце электрощита" };
  });
  registerPhotoBank(
    app,
    db,
    dir,
    { enabled: async () => true, describe },
    true,
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const base = "http://127.0.0.1:" + server.address().port + "/api/photo-bank";
  const post = async (path, data = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  try {
    const manual = store.add(await webp(1)).photo;
    const id = "a".repeat(64),
      content = (await webp(2)).toString("base64");
    await writeFile(
      join(dir, id + ".json"),
      JSON.stringify({ id, mailbox: true, photos: [{ content }, { content }] }),
    );
    await post("/sync");
    await until(() => store.stats().hidden === 1);
    assert.equal(calls, 1);
    const ids = [manual.id];
    assert.equal((await post("/prepare", { ids })).status, 400);
    assert.equal(
      (await (await post("/prepare", { ids, confirmPreviews: true })).json())
        .queued,
      1,
    );
    await until(() => store.stats().hidden === 2);
    assert.equal(
      photoStore(db)
        .list()
        .items.filter((p) => p.alt).length,
      2,
    );
    assert.equal(
      (await (await post("/prepare", { ids, confirmPreviews: true })).json())
        .queued,
      0,
    );
    await post("/" + manual.id + "/protect");
    assert.equal(store.stats().hidden, 1);
    assert.equal(store.list(true).items.length, 0);
    assert.equal(calls, 2);
  } finally {
    app.locals.stopPhotoBank();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("new mail wakes a waiting catalog and only sends a revision to a signed-in client", async (t) => {
  const { db } = fixture(t);
  const dir = await mkdtemp(join(tmpdir(), "photo-notify-"));
  const app = express();
  app.use(express.json(), (req, res, next) => {
    if (req.get("x-test-user")) req.actor = { role: "shared" };
    next();
  });
  const held = Promise.withResolvers();
  let calls = 0;
  registerPhotoBank(
    app,
    db,
    dir,
    {
      enabled: async () => true,
      describe: async () => {
        calls++;
        await held.promise;
        return { review: false, alt: "Специалист у шкафа АВР" };
      },
    },
    true,
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const base = "http://127.0.0.1:" + server.address().port + "/api/photo-bank";
  const get = async (path = "") =>
    (
      await fetch(base + path, {
        headers: { "x-test-user": "1" },
        signal: AbortSignal.timeout(6000),
      })
    ).json();
  const after = (revision) =>
    get("/changes?since=" + encodeURIComponent(revision));
  try {
    assert.equal((await fetch(base + "/changes")).status, 403);
    const first = await get();
    const waiting = after(first.revision);
    const id = "c".repeat(64),
      content = (await webp(3)).toString("base64");
    const { rename } = await import("node:fs/promises");
    await writeFile(
      join(dir, "incoming.tmp"),
      JSON.stringify({ id, mailbox: true, photos: [{ content }] }),
    );
    await rename(join(dir, "incoming.tmp"), join(dir, id + ".json"));
    const note = await waiting;
    assert.deepEqual(Object.keys(note), ["revision"]);
    assert.notEqual(note.revision, first.revision);
    await until(() => calls === 1);
    const during = await get();
    assert.equal(during.processing.length, 1);
    const completion = after(during.revision);
    held.resolve();
    await completion;
    const final = await get();
    assert.equal(final.items[0].alt, "Специалист у шкафа АВР");
    assert.equal(final.items[0].approved, 1);
    assert.equal(final.events[0].event, "keep");
    assert.equal(final.events[0].photo, final.items[0].id);
    assert.ok(final.events[0].duration >= 0);
    assert.equal(calls, 1);
    assert.equal((await after(first.revision)).revision, final.revision);
  } finally {
    held.resolve();
    app.locals.stopPhotoBank();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("opted-in upload starts immediately, duplicates and unchecked uploads do not send previews", async (t) => {
  const { db, store } = fixture(t);
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.actor = { role: "admin", id: req.get("x-test-user") || "first" };
    next();
  });
  const held = Promise.withResolvers();
  let calls = 0;
  registerPhotoBank(app, db, null, {
    enabled: async () => true,
    describe: async () => {
      if (++calls === 2) await held.promise;
      return { review: false, alt: "Распределительный щит в электрощитовой" };
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const base = "http://127.0.0.1:" + server.address().port + "/api/photo-bank";
  const upload = async (n, confirm) =>
    (
      await fetch(base, {
        method: "POST",
        body: await webp(n),
        headers: {
          "Content-Type": "image/webp",
          ...(confirm ? { "X-Prepare-ALT": "1" } : {}),
        },
      })
    ).json();
  try {
    const plain = await upload(1, false);
    assert.ok(!plain.queued);
    assert.ok((await upload(1, true)).duplicate);
    assert.equal(calls, 0);
    const auto = await upload(2, true);
    assert.equal(auto.queued, 1);
    await until(() =>
      store.list().items.some((p) => p.id === auto.photo.id && p.alt),
    );
    assert.ok((await upload(2, true)).duplicate);
    assert.equal(calls, 1);
    assert.equal(
      store.list().items.find((p) => p.id === plain.photo.id).alt,
      "",
    );
    const describe = base + "/" + plain.photo.id + "/describe";
    const start = await fetch(describe, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmPhoto: plain.photo.id, defer: true }),
    });
    const poll = describe + "/" + (await start.json()).ticket;
    await until(() => calls === 2);
    assert.equal((await fetch(poll)).status, 202);
    const wait = poll + "?wait=1";
    assert.equal(
      (await fetch(wait, { headers: { "x-test-user": "second" } })).status,
      404,
    );
    const result = fetch(wait, { signal: AbortSignal.timeout(3000) });
    await sleep(60);
    held.resolve();
    const response = await result;
    assert.equal(response.status, 200);
    assert.match((await response.json()).alt, /Распределительный/);
    assert.equal(calls, 2);
    assert.equal(store.list(true).items.length, 0);
  } finally {
    held.resolve();
    app.locals.stopPhotoBank();
    server.close();
  }
});

test("NWD exchange validates direct gateway pairs, shares identical requests and rechecks approvals", async (t) => {
  const { db, store } = fixture(t);
  const app = express();
  app.use(express.json());
  const token = "b".repeat(64);
  const pairs = [{ section: 0, photo: 0 }];
  const gate = Promise.withResolvers();
  let calls = 0;
  let delay = null;
  const gateway = async () => {
    calls++;
    if (delay) await delay.promise;
    return Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: { content: JSON.stringify({ pairs }) },
        },
      ],
    });
  };
  registerPhotoExchange(app, db, token, {
    enabled: async () => true,
    select: (task) => selectPhotos("test", task, gateway),
  });
  app.use((err, req, res, next) => res.status(502).json({ error: err.code }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const url =
    "http://127.0.0.1:" + server.address().port + "/api/photo-exchange/select";
  const id = store.add(await webp()).photo.id;
  const alt = "Электрический щит с шиной заземления";
  store.review(id, alt, true);
  const post = async (excerpt = "Проверка заземления", caption = alt) =>
    fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        confirmText: true,
        sections: [{ heading: "Осмотр", excerpt }],
        photos: [{ id, alt: caption }],
      }),
    });
  try {
    assert.deepEqual(await (await post()).json(), { pairs });
    assert.deepEqual(await (await post()).json(), { pairs });
    assert.equal(calls, 1);
    delay = gate;
    const pending = Promise.all([post("Проверка шины"), post("Проверка шины")]);
    await until(() => calls >= 2);
    await sleep(40);
    gate.resolve();
    for (const result of await pending) assert.equal(result.status, 200);
    assert.equal(calls, 2);
    const changed = "Открытый щит";
    store.review(id, changed, true);
    assert.equal((await post()).status, 409);
    assert.equal((await post(undefined, changed)).status, 200);
    assert.equal(calls, 3);
    delay = Promise.withResolvers();
    const request = post("Другая проверка", changed);
    await until(() => calls === 4);
    store.review(id, changed, false);
    delay.resolve();
    assert.equal((await request).status, 409);
    assert.equal((await post(undefined, changed)).status, 409);
    assert.equal(calls, 4);
  } finally {
    gate.resolve();
    delay?.resolve();
    server.close();
  }
});

test("update processes the old bank once, keeps human decisions and resumes an interrupted archive", async (t) => {
  const { db, store } = fixture(t);
  const old = [];
  for (const [i, source] of [
    "legacy",
    "manual",
    "mail",
    "mail",
    "demo",
    "mail",
  ].entries())
    old.push(store.add(await webp(i + 1), source).photo.id);
  store.review(old[2], "Проверенное описание редактора", true);
  store.review(old[3], "Отозванный кадр", false);
  store.review(old[4], "Учебная иллюстрация", false);
  store.classify(old[5], "keep", "Пломба на щите");
  db.exec("ALTER TABLE lab_photos DROP COLUMN agent");
  const migrated = photoStore(db);
  const fresh = migrated.add(await webp(7), "mail").photo.id;
  const local = migrated.add(await webp(8)).photo.id;
  assert.equal(migrated.nextAutomatic([]), fresh);
  const gate = Promise.withResolvers();
  let active = 0;
  const stopped = startScreening(migrated, async () => {
    active++;
    await gate.promise;
    return { review: false, alt: "Старый ответ" };
  });
  await until(() => active === initialConcurrency);
  stopped.stop();
  gate.resolve();
  await until(() => !stopped.active().length);
  assert.equal(migrated.nextAutomatic([]), fresh);
  const mapping = new Map();
  for (const id of old)
    mapping.set(
      (await previewWebp(migrated.get(id, false))).toString("base64"),
      id,
    );
  const resumed = photoStore(db);
  let calls = 0;
  const describe = async (bytes) => {
    calls++;
    const id = mapping.get(bytes.toString("base64"));
    if (id === old[5])
      return { review: true, category: "marking", alt: "Пломба на дверце" };
    return { review: false, alt: "Распределительный щит" };
  };
  const worker = startScreening(resumed, describe);
  try {
    await until(() => !resumed.nextAutomatic([]) && !worker.active().length);
    assert.equal(calls, 5);
    const items = new Map(resumed.list().items.map((p) => [p.id, p]));
    for (const id of [old[0], old[1], old[2], fresh])
      assert.equal(items.get(id).approved, 1);
    assert.equal(items.get(old[2]).alt, "Проверенное описание редактора");
    for (const id of [old[3], old[4], old[5], local])
      assert.equal(items.get(id).approved, 0);
    assert.equal(items.get(old[5]).category, "marking");
    assert.equal(items.get(old[5]).alt, "Пломба на дверце");
    assert.equal(items.get(local).alt, "");
    assert.equal(resumed.activity().length, 5);
    assert.ok(!JSON.stringify(resumed.activity()).includes("Пломба"));
    resumed.review(fresh, "Снять с одобрения", false);
  } finally {
    worker.stop();
  }
  const reopened = photoStore(db);
  assert.equal(reopened.nextAutomatic([]), null);
  assert.equal(reopened.list(true).items.length, 3);
  assert.equal(reopened.activity().length, 5);
  for (let i = 0; i < 110; i++) reopened.note(fresh, "retry", Date.now());
  assert.equal(reopened.activity().length, 30);
  assert.equal(
    db.prepare("SELECT count(*) n FROM photo_agent_log").get().n,
    100,
  );
});

test("one throttled burst lowers the next batch from three to two, without blocking forever", async (t) => {
  const { store } = fixture(t);
  for (let i = 1; i <= 8; i++) store.add(await webp(i), "mail");
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  let calls = 0;
  const gate = Promise.withResolvers();
  const worker = startScreening(store, async () => {
    if (++calls <= initialConcurrency)
      throw Object.assign(Error(), { code: "HTTP_429" });
    await gate.promise;
    return { review: false, alt: "Щит" };
  });
  try {
    await until(() => calls === initialConcurrency && !worker.active().length);
    assert.equal(store.activity()[0].retry, time + 60000);
    time += 59000;
    worker.wake();
    assert.equal(worker.active().length, 0);
    time += 1100;
    worker.wake();
    await until(() => calls >= 5);
    assert.equal(worker.active().length, 2);
    time += 600000;
    worker.wake();
    assert.equal(worker.active().length, 3);
    gate.resolve();
    await until(
      () => store.list(true).items.length === 8 && !worker.active().length,
    );
  } finally {
    gate.resolve();
    worker.stop();
  }
});
