import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTechnicalStore } from "../server/modules/technical/store.js";
import {
  createTechnicalPushReceiver,
  technicalSourceKeys,
} from "../server/modules/technical/push.js";
import { createApp } from "../server/app.js";

const token = "t".repeat(48);
const main = "workbook:723255987";
const mainRows = [
  ["КОД", "город", "электрики", "КОММЕНТАРИЙ", "Объект", "Адрес", "ноябрь"],
  ["D1", "Москва", "Тест", "", "Объект", "Адрес", "1"],
];
const fills = [
  mainRows[0].map(() => "#ffffff"),
  mainRows[1].map((_, i) => (i === 6 ? "#ffff00" : "#ffffff")),
];
const allSources = Object.fromEntries(
  technicalSourceKeys().map((k) => [
    k,
    k === main ? mainRows : [["Заголовок"], ["строка"]],
  ]),
);

function importSource(receiver, backgrounds = undefined, split = false) {
  const runId = randomUUID();
  receiver.start({
    runId,
    expected: Object.fromEntries(
      Object.keys(allSources).map((k) => [k, k === main && split ? 2 : 1]),
    ),
  });
  for (const [key, rows] of Object.entries(allSources)) {
    if (key === main && split) {
      receiver.chunk({
        runId,
        key,
        index: 0,
        rows: [rows[0]],
        fills: backgrounds && [backgrounds[0]],
      });
      receiver.chunk({ runId, key, index: 1, rows: [rows[1]] });
    } else
      receiver.chunk({
        runId,
        key,
        index: 0,
        rows,
        ...(key === main && backgrounds ? { fills: backgrounds } : {}),
      });
  }
  return receiver.commit({ runId });
}

test("Google colors are captured atomically, never from local decorative colors", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = createTechnicalStore(db);
    const receiver = createTechnicalPushReceiver(store);
    importSource(receiver);
    assert.equal(store.visitSource(), null);
    importSource(receiver, fills);
    const source = store.visitSource();
    assert.deepEqual(source.rows, mainRows);
    assert.deepEqual(source.fills, fills);
    assert.throws(
      () => importSource(receiver, fills, true),
      (e) => e.status === 422,
    );
    assert.deepEqual(store.visitSource(), source);
    importSource(receiver);
    assert.deepEqual(store.visitSource(), source);
  } finally {
    db.close();
  }
});

test("bot API has an independent bearer token; workspace APIs require sessions", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "boykov-visits-"));
  const calls = [];
  const app = await createApp({
    dataDir,
    allowedOrigins: [],
    secureCookies: false,
    technicalEnv: { TECH_VISITS_BOT_TOKEN: token },
    disableTechnicalTimer: true,
    disableTechnicalStartupSync: true,
    worker: async (route, options) => {
      calls.push({ route, options });
      return Response.json({ ok: true });
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(async () => {
    app.locals.technical.stop();
    app.locals.dzen.stop();
    await new Promise((r) => server.close(r));
    app.locals.db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const hook = url + "/hooks/technical/visits";
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  assert.equal((await fetch(hook + "/source")).status, 403);
  assert.equal(
    (await fetch(url + "/api/technical/visits/source", { headers })).status,
    401,
  );
  assert.equal((await fetch(hook + "/source", { headers })).status, 200);
  assert.equal(
    (
      await fetch(hook + "/refresh", {
        method: "POST",
        headers,
        body: JSON.stringify({ month: 11, year: 2026 }),
      })
    ).status,
    503,
  );
  importSource(createTechnicalPushReceiver(app.locals.technical.store), fills);
  assert.equal(
    (
      await fetch(hook + "/refresh", {
        method: "POST",
        headers,
        body: JSON.stringify({ month: 11, year: 2026 }),
      })
    ).status,
    200,
  );
  assert.equal(calls.at(-1).route, "/visits/capture");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body).fills, fills);
  assert.equal(
    (await fetch(hook + "/history?month=11&year=2026", { headers })).status,
    200,
  );
  assert.equal(
    (await fetch(hook + "/history?month=13&year=2026", { headers })).status,
    400,
  );
});
