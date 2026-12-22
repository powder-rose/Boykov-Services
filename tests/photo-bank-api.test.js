import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { installAuth, hashPassword } from "../server/auth.js";
import {
  registerPhotoBank,
  registerPhotoExchange,
} from "../server/modules/photo-bank/routes.js";
import { reportInbox } from "../server/modules/photo-bank/inbox.js";
import { photoStore } from "../server/modules/photo-bank/store.js";
import { createVision } from "../server/modules/photo-bank/vision.js";

const content = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const pixel = Buffer.from(content, "base64");
const id = "a".repeat(64);

test("mail quota evicts rejects first, protects prior reviews, manual and legacy data, and rolls back oversized batches", async (t) => {
  const { db, dir } = await fixture(t);
  const img = (n) => Buffer.from(pixel).fill(n, 41);
  const s = photoStore(db, pixel.length * 6);
  const inbox = reportInbox(db, s, dir);
  const manual = s.add(img(1)).photo;
  const approved = s.add(img(2), "mail").photo;
  s.review(approved.id, "Щит", true);
  s.review(approved.id, "", false);
  const pinned = s.add(img(3), "mail").photo;
  s.protect(pinned.id);
  const old = s.add(img(4), "mail").photo;
  const scan = s.add(img(5), "mail").photo;
  s.classify(scan.id, "document");
  assert.throws(() => s.review(scan.id, "Договор", true), /проверьте/);
  const legacy = s.add(img(6), "legacy").photo;
  assert.equal(s.nextForCheck(false), old.id);
  assert.equal(s.eligible(legacy.id), false);
  assert.equal(s.classify(legacy.id, "document"), false);
  const enqueue = async (key, nums) => {
    const id = key.repeat(64);
    await writeFile(
      join(dir, id + ".json"),
      JSON.stringify({
        id,
        mailbox: true,
        photos: nums.map((n) => ({ content: img(n).toString("base64") })),
      }),
    );
    await inbox.sync();
  };
  await enqueue("b", [7]);
  assert.equal(s.stats().removed, 1);
  assert.throws(() => s.get(scan.id), /недоступно/);
  assert.deepEqual(s.get(old.id), img(4));
  assert.equal(s.add(img(5), "mail").duplicate, true);
  await enqueue("c", [8, 9, 10]);
  assert.ok(inbox.overview().issue);
  assert.equal((await readdir(dir)).length, 1);
  assert.equal(s.stats().removed, 1);
  assert.deepEqual(s.get(old.id), img(4));
  await enqueue("c", [8]);
  assert.equal(s.stats().removed, 2);
  assert.throws(() => s.get(old.id));
  for (const p of [manual, approved, pinned, legacy]) assert.ok(s.get(p.id));
  assert.equal(s.stats().used, pixel.length * 6);
});

test("previously imported WebP requires an existing message and matching image hash", async (t) => {
  const { db, dir, send } = await fixture(t);
  const s = photoStore(db);
  const inbox = reportInbox(db, s, dir);
  await send([{ content }]);
  await inbox.sync();
  const [p] = s.list().items;
  const manual = s.add(Buffer.from(pixel).fill(2, 41)).photo;
  assert.equal(s.nextForCheck(true), null);
  const match = async (key) => {
    await writeFile(
      join(dir, key + ".match"),
      JSON.stringify([p.id, manual.id]),
    );
    await inbox.sync();
  };
  await match("b".repeat(64));
  assert.equal(s.nextForCheck(true), null);
  await match(id);
  assert.equal(s.nextForCheck(true), p.id);
  assert.ok(s.eligible(p.id));
  assert.ok(s.classify(p.id, "keep", "Закрытая папка"));
  assert.equal(s.nextForCheck(true), null);
  assert.equal(s.list(true).items.length, 0);
  assert.equal(s.eligible(manual.id), false);
  assert.equal(s.list().items.find((i) => i.id === p.id).protected, 1);
});

test("exchange requires its own token and re-checks approval for every download", async (t) => {
  const { db } = await fixture(t);
  const store = photoStore(db);
  const { photo } = store.add(pixel);
  const token = randomBytes(32).toString("hex");
  const headers = { authorization: "Bearer " + token };
  const app = express();
  registerPhotoExchange(app, db, token);
  app.use((err, req, res, next) => res.sendStatus(err.status || 500));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  t.after(() => server.close());
  const path =
    "http://127.0.0.1:" + server.address().port + "/api/photo-exchange";
  const download = () => fetch(path + "/" + photo.id, { headers });
  assert.equal((await fetch(path)).status, 401);
  assert.equal(
    (
      await fetch(path, {
        headers: { authorization: "Bearer " + "z".repeat(64) },
      })
    ).status,
    401,
  );
  assert.equal((await download()).status, 404);
  assert.deepEqual((await (await fetch(path, { headers })).json()).items, []);
  store.review(photo.id, "Щит", true);
  assert.equal((await (await fetch(path, { headers })).json()).items.length, 1);
  assert.deepEqual(Buffer.from(await (await download()).arrayBuffer()), pixel);
  assert.equal(
    (await fetch(path + "/" + photo.id, { headers, method: "DELETE" })).status,
    404,
  );
  store.review(photo.id, "Щит", false);
  assert.equal((await download()).status, 404);
});

async function fixture(t) {
  const db = new DatabaseSync(":memory:");
  const dir = await mkdtemp(join(tmpdir(), "photo-lab-"));
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    db,
    dir,
    send: (photos) =>
      writeFile(join(dir, id + ".json"), JSON.stringify({ id, photos })),
  };
}

test("import commits atomically, is replay-safe and never auto-approves mail", async (t) => {
  const { db, dir, send } = await fixture(t);
  const store = photoStore(db);
  const inbox = reportInbox(db, store, dir);
  await send([{ content }, { content: "eA==" }]);
  await inbox.sync();
  assert.ok(inbox.overview().issue);
  assert.equal(store.list().items.length, 0);
  assert.equal((await readdir(dir)).length, 1);
  await send([{ content, alt: "untrusted" }, { content }]);
  await Promise.all([inbox.sync(), inbox.sync()]);
  assert.equal(inbox.overview().reports[0].duplicates, 1);
  assert.equal(store.list().items[0].alt, "");
  assert.equal(store.list(true).items.length, 0);
  assert.equal((await readdir(dir)).length, 0);
  store.remove(store.list().items[0].id);
  await send([{ content }]);
  await inbox.sync();
  assert.equal(store.list().items.length, 0);
  assert.equal(inbox.overview().reports.length, 1);
});

test("split mail keeps one total across out-of-order parts, restarts and retries", async (t) => {
  const { db, dir, send } = await fixture(t);
  const store = photoStore(db);
  let inbox = reportInbox(db, store, dir);
  await send([]);
  await inbox.sync();
  assert.equal(inbox.overview().reports[0].skipped, 1);
  const part = async (number, photos, stats = {}) => {
    const key = createHash("sha256")
      .update(`photo-part:${id}:${number}:2`)
      .digest("hex");
    const packet = {
      id: key,
      split: { report: id, number, total: 2 },
      photos,
      mailbox: true,
      stats,
    };
    await writeFile(join(dir, key + ".json"), JSON.stringify(packet));
    await inbox.sync();
  };
  await part(2, [], { duplicates: 2 });
  assert.equal(inbox.overview().reports[0].skipped, 0);
  await part(1, [{ content }, { content: "eA==" }]);
  assert.ok(inbox.issue());
  assert.equal(store.list().items.length, 0);
  const photos = Array.from({ length: 35 }, (_, i) => ({
    content: Buffer.from(pixel)
      .fill(i + 1, 41)
      .toString("base64"),
  }));
  await part(1, [...photos, { content }]);
  assert.ok(inbox.issue());
  await part(1, photos, { before: 1234 });
  inbox = reportInbox(db, store, dir);
  await part(1, photos);
  await part(2, [], { duplicates: 2 });
  assert.equal(inbox.issue(), "");
  assert.equal(store.list().items.length, 35);
  assert.equal(store.list(true).items.length, 0);
  const reports = inbox.overview().reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].id, id);
  assert.equal(reports[0].added, 35);
  assert.equal(reports[0].original, 1234);
  assert.equal(reports[0].duplicates, 2);
  assert.equal(reports[0].skipped, 0);
  assert.deepEqual(await readdir(dir), []);
});

test("mail skips have bounded anonymous reasons and survive split retries", async (t) => {
  const { db, dir } = await fixture(t);
  const store = photoStore(db);
  const inbox = reportInbox(db, store, dir);
  const send = async (number, stats) => {
    const key = createHash("sha256")
      .update(`photo-part:${id}:${number}:2`)
      .digest("hex");
    const packet = {
      id: key,
      split: { report: id, number, total: 2 },
      photos: [],
      mailbox: true,
      stats,
    };
    await writeFile(join(dir, key + ".json"), JSON.stringify(packet));
    await inbox.sync();
  };
  await send(2, {
    skipped: 2,
    skip_small: 1,
    skip_encoding: 1,
    skip_format: 400,
    skip_private_name: 1,
  });
  await send(1, { skipped: 35, skip_small: 35 });
  await send(1, { skipped: 35, skip_small: 35 });
  const [report] = reportInbox(db, store, dir).overview().reports;
  assert.equal(report.skipped, 37);
  assert.deepEqual(report.skipReasons, { small: 36, encoding: 1 });
  assert.equal(inbox.issue(), "");
});

test("photo HTTP routes require login, check origin, and keep unapproved files out of the editor", async (t) => {
  const { db } = await fixture(t);
  const app = express();
  app.use(express.json());
  const password = randomBytes(18).toString("hex");
  const allowedOrigins = [];
  installAuth(app, {
    db,
    passwordHash: await hashPassword(password),
    allowedOrigins,
    secureCookies: false,
  });
  registerPhotoBank(app, db, "");
  app.use((err, req, res, next) => res.sendStatus(err.status || 500));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((ok, fail) => {
    server.once("listening", ok);
    server.once("error", fail);
  });
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  allowedOrigins.push(origin);
  const path = origin + "/api/photo-bank";
  assert.equal((await fetch(path)).status, 401);
  const headers = {
    "Content-Type": "application/json",
    "X-Boykov-Request": "1",
    origin,
  };
  const login = await fetch(origin + "/api/auth/login", {
    method: "POST",
    headers,
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  headers.cookie = login.headers.get("set-cookie").split(";")[0];
  const upload = {
    method: "POST",
    headers: { ...headers, "Content-Type": "image/webp" },
    body: pixel,
  };
  assert.equal(
    (
      await fetch(path, {
        ...upload,
        headers: { ...upload.headers, origin: "https://other.invalid" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(path, {
        ...upload,
        headers: { ...upload.headers, "Content-Type": "image/jpeg" },
      })
    ).status,
    415,
  );
  const result = await (await fetch(path, upload)).json();
  assert.equal(result.duplicate, false);
  assert.equal((await (await fetch(path, upload)).json()).duplicate, true);
  const link = path + "/" + result.photo.id;
  const approved = link + "?approved=1";
  assert.equal((await fetch(approved, { headers })).status, 404);
  assert.equal(
    (
      await fetch(link, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ alt: "Тепловизор", approved: true }),
      })
    ).status,
    200,
  );
  const file = await fetch(approved, { headers });
  assert.equal(file.headers.get("content-type"), "image/webp");
  assert.equal(file.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pixel);
  assert.equal((await fetch(link, { method: "DELETE", headers })).status, 200);
  assert.equal((await fetch(approved, { headers })).status, 404);
});

test("a failed mail item remains pending behind the rest of the queue", async (t) => {
  const { db } = await fixture(t);
  const store = photoStore(db);
  const first = store.add(pixel, "mail").photo.id;
  const second = store.add(Buffer.from(pixel).fill(2, 41), "mail").photo.id;
  assert.equal(store.nextForCheck(true), first);
  assert.equal(store.nextForCheck(true, first), second);
  assert.equal(store.nextForCheck(true, second), first);
  store.classify(second, "keep", "Электрощит");
  assert.equal(store.nextForCheck(true, first), first);
  assert.equal(store.stats().pending, 1);
});

test("manual ALT completes while the mail screener is still waiting for the model", async (t) => {
  const { db } = await fixture(t);
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.actor = { role: "shared" };
    next();
  });
  const hold = Promise.withResolvers();
  let calls = 0;
  const describe = createVision({
    key: "fake-local-test",
    model: "mock-vision",
    transport: async () => {
      const first = ++calls === 1;
      if (first) await hold.promise;
      const alt = first ? "Кабель" : "Розетка";
      const content = JSON.stringify({ review: false, alt });
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content } }],
      });
    },
  });
  registerPhotoBank(app, db, "", { describe });
  app.use((err, req, res, next) => res.sendStatus(err.status || 500));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((ok, fail) =>
    server.once("listening", ok).once("error", fail),
  );
  const store = photoStore(db);
  const { id } = store.add(pixel).photo;
  const background = describe(Buffer.from(pixel).fill(1, 41));
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const res = await fetch(url + "/api/photo-bank/" + id + "/describe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmPhoto: id }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { review: false, alt: "Розетка" });
    assert.equal(store.list().items[0].alt, "");
    assert.equal(store.list(true).items.length, 0);
    assert.equal(calls, 2);
  } finally {
    hold.resolve();
    assert.equal((await background).alt, "Кабель");
  }
});

test("polling a slow ALT request never resends the image or exposes a result to another account", async (t) => {
  const { db } = await fixture(t);
  const app = express();
  let actor = 1;
  app.use(express.json(), (req, res, next) => {
    req.actor = { role: "admin", id: actor };
    next();
  });
  let calls = 0;
  const hold = Promise.withResolvers();
  registerPhotoBank(app, db, "", {
    describe: async (_, options) => {
      assert.equal(options.manual, true);
      if (++calls === 1) return hold.promise;
      throw Object.assign(new Error("private response"), { code: "TIMEOUT" });
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((ok, fail) =>
    server.once("listening", ok).once("error", fail),
  );
  const store = photoStore(db);
  const { id } = store.add(pixel).photo;
  const url =
    "http://127.0.0.1:" +
    server.address().port +
    "/api/photo-bank/" +
    id +
    "/describe";
  async function start() {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmPhoto: id, defer: true }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(r.status, 202);
    return url + "/" + (await r.json()).ticket;
  }
  const poll = await start();
  assert.equal(await start(), poll);
  assert.equal((await fetch(poll)).status, 202);
  actor = 2;
  assert.equal((await fetch(poll)).status, 404);
  actor = 1;
  assert.equal((await fetch(poll.replace(id, "other"))).status, 404);
  const result = { review: false, alt: "Щит в сборе" };
  hold.resolve(result);
  assert.deepEqual(await (await fetch(poll)).json(), result);
  assert.equal(calls, 1);
  const failed = await fetch(await start());
  assert.equal(failed.status, 503);
  const { error } = await failed.json();
  assert.match(error, /время ожидания/);
  assert.doesNotMatch(error, /private/);
  assert.equal(store.list().items[0].alt, "");
});

test("AI endpoints require explicit confirmation and matching approved ALT for ranking", async (t) => {
  const { db } = await fixture(t);
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.actor = { role: "shared" };
    next();
  });
  const requests = [];
  registerPhotoBank(app, db, "", {
    enabled: async () => true,
    describe: async (data) => {
      requests.push(data);
      return { review: true, alt: "", reason: "Проверьте снимок." };
    },
    select: async (task) => {
      requests.push(task);
      return { pairs: [{ section: 0, photo: 0 }] };
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((ok, fail) =>
    server.once("listening", ok).once("error", fail),
  );
  const path = "http://127.0.0.1:" + server.address().port + "/api/photo-bank";
  const store = photoStore(db);
  const id = store.add(pixel).photo.id;
  const alt = "Электрощит";
  const post = async (route, data) =>
    fetch(path + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  const body = {
    sections: [{ heading: "Осмотр", excerpt: "Ввод" }],
    photos: [{ id, alt }],
  };
  assert.equal((await post("/" + id + "/describe", {})).status, 400);
  assert.equal((await post("/select", body)).status, 400);
  body.confirmText = true;
  assert.equal((await post("/select", body)).status, 409);
  store.review(id, "Другое", true);
  assert.equal((await post("/select", body)).status, 409);
  assert.equal(requests.length, 0);
  store.review(id, alt, true);
  assert.equal((await post("/select", body)).status, 200);
  assert.deepEqual(requests[0], { sections: body.sections, captions: [alt] });
  const result = await post("/" + id + "/describe", { confirmPhoto: id });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    review: true,
    alt: "",
    reason: "Проверьте снимок.",
  });
  assert.equal(store.list(true).items[0].alt, alt);
  assert.equal(store.list(true).items[0].approved, 1);
  assert.deepEqual(requests[1], pixel);
});
