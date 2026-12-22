import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import {
  registerPhotoBank,
  registerPhotoExchange,
} from "../server/modules/photo-bank/routes.js";
import sharp from "sharp";
import {
  createPace,
  createEstimate,
} from "../server/modules/photo-bank/pace.js";
import { startScreening } from "../server/modules/photo-bank/screen.js";
import { photoStore } from "../server/modules/photo-bank/store.js";
import { reportInbox } from "../server/modules/photo-bank/inbox.js";

async function webp(n) {
  const width = 90 + n;
  const pixels = Buffer.alloc(width * 96, 42);
  pixels.fill(214, width * 48);
  return sharp(pixels, { raw: { width, height: 96, channels: 1 } })
    .webp()
    .toBuffer();
}
function fixture(t, limit) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { db, store: photoStore(db, limit) };
}
async function until(ready) {
  for (let count = 0; count < 500; count++) {
    if (ready()) return;
    await sleep(2);
  }
  assert.fail("Queue did not reach expected state");
}
const accepted = { review: false, alt: "Щит с автоматическими выключателями" };

test("slow calls borrow only spare capacity and respect network and gateway holds", () => {
  const p = createPace();
  const starts = [0, 1000, 2000];
  assert.deepEqual(p.capacity(5999, starts), { limit: 3, wakeAt: 6000 });
  assert.equal(p.capacity(6000, starts).limit, 4);
  assert.equal(p.capacity(9000, []).limit, 3);
  const old = p.begin();
  p.throttle(10000);
  assert.equal(p.capacity(20000, starts).limit, 2);
  p.observe(old, 5000, "HTTP_503", 600000);
  p.resume(610001);
  assert.equal(p.capacity(640000, starts).limit, 3);
  assert.equal(p.capacity(660001, starts).limit, 4);
  assert.equal(createPace(1).capacity(99000, starts).limit, 1);
});

test("a fresh packet gets the next free slot, the oldest still progresses, no duplicate work", async (t) => {
  const { db, store } = fixture(t);
  const ids = [];
  for (let i = 0; i < 7; i++)
    ids.push(store.add(await webp(i), "mail").photo.id);
  db.prepare("UPDATE lab_photos SET agent='archive' WHERE id=?").run(ids[0]);
  const incoming = await Promise.all([webp(7), webp(8), webp(9)]);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const gates = [];
  const worker = startScreening(store, () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  });
  try {
    worker.wake();
    await until(() => gates.length === 3);
    assert.deepEqual(worker.active(), ids.slice(1, 4));
    store.add(incoming[0], "mail");
    t.mock.timers.tick(5999);
    const fresh = incoming.slice(1).map((b) => store.add(b, "mail").photo.id);
    worker.wake();
    assert.equal(worker.active().length, 3);
    t.mock.timers.tick(1);
    await until(() => gates.length === 4);
    assert.equal(worker.active().at(-1), fresh[0]);
    assert.deepEqual(worker.pace(), { limit: 4, reason: "slowCall" });
    assert.equal(worker.priority(fresh[0]), worker.priority(fresh[0]));
    gates[3].resolve(accepted);
    await until(() => gates.length === 5);
    assert.equal(worker.active().at(-1), ids[0]);
    gates[4].resolve(accepted);
    await until(() => gates.length === 6);
    assert.equal(worker.active().at(-1), fresh[1]);
    for (let i = 0; i < 10; i++) {
      await until(() => gates.length > i);
      gates[i].resolve(accepted);
    }
    await until(() => !worker.active().length);
    assert.equal(gates.length, 10);
    assert.equal(store.list(true).items.length, 10);
    assert.equal(worker.estimate(0), undefined);
    assert.deepEqual(worker.estimate(3), {});
  } finally {
    worker.stop();
    for (const g of gates) g.resolve(accepted);
  }
});

test("time estimate starts after four completions, reflects a pause and resets between runs", () => {
  const e = createEstimate();
  e.start(1000);
  for (let n = 2; n <= 4; n++) e.complete(n * 1000);
  assert.deepEqual(e.remaining(8, 4000, 0), {});
  e.complete(5000);
  assert.deepEqual(e.remaining(8, 5000, 0), { remainingMs: 8000 });
  assert.deepEqual(e.remaining(8, 5000, 65000), { waitMs: 60000 });
  e.reset();
  assert.deepEqual(e.remaining(8, 90000, 0), {});
});

test("retry only the failed frame promptly, using a concise prompt only on invalid replies", async (t) => {
  const { store } = fixture(t);
  const bad = await webp(1),
    slow = await webp(2);
  for (const b of [bad, slow, await webp(3)]) store.add(b, "mail");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const attempts = { bad: [], slow: [], ok: [] };
  const worker = startScreening(store, async (bytes, { concise }) => {
    const key = bytes.equals(bad) ? "bad" : bytes.equals(slow) ? "slow" : "ok";
    if (attempts[key].push(concise) === 1 && key !== "ok")
      throw Object.assign(Error(), {
        code: key === "bad" ? "INVALID_ALT" : "TIMEOUT",
      });
    return accepted;
  });
  try {
    worker.wake();
    await until(() => !worker.active().length);
    assert.deepEqual(worker.estimate(2), { waitMs: 1000 });
    t.mock.timers.tick(999);
    assert.equal(worker.active().length, 0);
    t.mock.timers.tick(1);
    await until(() => store.stats().approved === 2);
    t.mock.timers.tick(1000);
    await until(() => store.stats().approved === 3);
    assert.deepEqual(attempts, {
      bad: [false, true],
      slow: [false, false],
      ok: [false],
    });
    assert.equal(worker.issue(), "");
  } finally {
    worker.stop();
  }
});

test("quota pressure keeps active, queued and approved photos intact and retries the entire packet", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "photo-auto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const frames = await Promise.all([1, 2, 3, 4, 5, 6].map(webp));
  const { db, store } = fixture(
    t,
    frames.slice(0, 5).reduce((sum, b) => sum + b.length, 0),
  );
  const inbox = reportInbox(db, store, dir);
  const ids = frames.slice(0, 5).map((b) => store.add(b, "mail").photo.id);
  db.prepare("UPDATE lab_photos SET agent='archive' WHERE id=?").run(ids[4]);
  const gate = Promise.withResolvers();
  const worker = startScreening(store, async (bytes) => {
    await gate.promise;
    return bytes.equals(frames[0]) || bytes.equals(frames[1])
      ? { review: true, category: "lamp", alt: "Лампа без окружения" }
      : accepted;
  });
  try {
    worker.wake();
    const id = "b".repeat(64);
    await writeFile(
      join(dir, id + ".json"),
      JSON.stringify({
        id,
        mailbox: true,
        photos: [{ content: frames[5].toString("base64") }],
      }),
    );
    await inbox.sync();
    assert.match(inbox.issue(), /остаётся в очереди/);
    assert.equal((await readdir(dir)).length, 1);
    assert.equal(store.stats().removed, 0);
    ids.forEach((key, i) => assert.deepEqual(store.get(key), frames[i]));
    gate.resolve();
    await until(() => !worker.active().length);
    await inbox.sync();
    assert.equal(inbox.issue(), "");
    assert.equal((await readdir(dir)).length, 0);
    worker.wake();
    await until(() => !worker.active().length);
    assert.equal(store.stats().approved, 4);
    for (const key of ids.slice(2)) assert.ok(store.get(key, true));
    assert.equal(store.stats().removed + store.stats().total, 6);
    assert.equal(inbox.overview().reports[0].added, 1);
  } finally {
    worker.stop();
    gate.resolve();
  }
});

// Only successful response durations from the 100-photo run. Replay them in
// recorded order as service times with all photos ready at t=0. No user data,
// network, time spent fetching mail or failed calls are part of this benchmark.
test("100 real WebP inputs with replayed gateway delays finish once each within the four-slot cap", async (t) => {
  const ms = [
    1963, 2358, 4419, 41083, 2062, 2220, 2345, 47350, 2291, 2252, 2540, 2498,
    3585, 2179, 9312, 4027, 15872, 67211, 11577, 28208, 34043, 2453, 2205, 2007,
    2113, 3206, 30232, 33936, 3116, 12610, 19094, 12582, 5490, 27572, 2382,
    1971, 36406, 2206, 1981, 2250, 2287, 2128, 2261, 2282, 6164, 2295, 2251,
    2165, 1962, 5566, 14865, 33116, 20851, 1799, 2530, 23047, 3880, 2883, 4508,
    4460, 7630, 4827, 4389, 3487, 6023, 20535, 8261, 2277, 33309, 2417, 2234,
    2109, 2263, 3074, 3860, 2200, 2194, 3418, 1957, 4136, 2601, 4138, 4402,
    5695, 26833, 2889, 3976, 2395, 2047, 41115, 2123, 2266, 2127, 2090, 1848,
    2076, 2052, 3858, 4179, 4788,
  ];
  const { store } = fixture(t);
  const items = new Map();
  for (let i = 0; i < ms.length; i++) {
    const bytes = await webp(i);
    const id = store.add(bytes, "mail").photo.id;
    items.set(bytes.toString("base64"), id);
  }
  assert.equal(items.size, 100);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  t.mock.method(performance, "now", () => Date.now() - start);
  const live = new Set(),
    seen = new Set(),
    wait = [];
  let peak = 0;
  const worker = startScreening(store, (bytes) => {
    const id = items.get(bytes.toString("base64"));
    const index = wait.length;
    const job = {
      ...Promise.withResolvers(),
      slow: Date.now() + 6000,
      end: Date.now() + ms[index],
      index,
    };
    wait.push(Date.now() - start);
    seen.add(id);
    live.add(job);
    peak = Math.max(peak, live.size);
    return job.promise;
  });
  try {
    t.mock.timers.tick(0);
    for (let i = 0; i < ms.length; ) {
      await until(() => live.size && worker.active().length === live.size);
      const job = [...live].sort((a, b) => a.end - b.end)[0];
      // Exercise the scheduled wake even when all calls are still pending.
      const slow = [...live].map((j) => j.slow).filter((at) => at > Date.now());
      t.mock.timers.tick(Math.min(job.end, ...slow) - Date.now());
      if (Date.now() !== job.end) continue;
      live.delete(job);
      job.resolve(
        job.index % 6 === 5
          ? { review: true, category: "marking", alt: "Печать на дверце щита" }
          : accepted,
      );
      i++;
    }
    await until(() => !worker.active().length);
    const elapsed = Date.now() - start;
    t.diagnostic(
      JSON.stringify({
        elapsed,
        medianWait: wait[49],
        p95Wait: wait[94],
        peak,
      }),
    );
    assert.equal(wait.length, 100);
    assert.deepEqual(seen, new Set(items.values()));
    assert.equal(peak, 4);
    assert.ok(elapsed < 280000); // Pre-change baseline with this trace was ~350 s.
    assert.equal(store.stats().total, 100);
    assert.equal(store.stats().approved, 84);
    assert.equal(store.stats().hidden, 16);
    assert.ok(store.list().items.every((p) => p.alt && p.agent === "done"));
    assert.equal(store.nextAutomatic([]), null);
    assert.equal(worker.issue(), "");
  } finally {
    worker.stop();
    for (const job of live) job.resolve(accepted);
  }
});

test("the admin catalog shows progress, the NWD catalog gets only approved photos without queue data", async (t) => {
  const { db, store } = fixture(t);
  for (let n = 1; n <= 8; n++) store.add(await webp(n), "mail");
  const app = express();
  const token = "b".repeat(64);
  const gate = Promise.withResolvers();
  let calls = 0;
  const gateway = {
    enabled: async () => true,
    describe: async () => {
      if (++calls > 4) await gate.promise;
      return accepted;
    },
  };
  registerPhotoExchange(app, db, token, gateway);
  app.use((req, _res, next) => {
    req.actor = { role: "admin", id: 1 };
    next();
  });
  registerPhotoBank(app, db, "", gateway, true);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((ok, fail) =>
      server.once("listening", ok).once("error", fail),
    );
    const base = "http://127.0.0.1:" + server.address().port + "/api/";
    const get = async (path, headers) => {
      const response = await fetch(base + path, { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    await until(() => store.stats().approved === 4 && calls === 7);
    const admin = await get("photo-bank");
    assert.ok(admin.estimate.remainingMs > 0);
    assert.equal(admin.processing.length, 3);
    assert.equal(admin.items.length, 8);
    const nwd = await get("photo-exchange", {
      authorization: "Bearer " + token,
    });
    const approved = await get("photo-bank?approved=1");
    for (const entry of [approved, nwd]) {
      assert.equal(entry.items.length, 4);
      assert.ok(entry.items.every((p) => p.alt === accepted.alt));
      for (const key of [
        "estimate",
        "pace",
        "processing",
        "events",
        "activity",
      ])
        assert.ok(!(key in entry));
    }
    gate.resolve();
    await until(() => store.stats().approved === 8);
    assert.equal((await get("photo-bank")).estimate, undefined);
    assert.equal(calls, 8);
  } finally {
    app.locals.stopPhotoBank();
    gate.resolve();
    await new Promise((ok) => server.close(ok));
  }
});
