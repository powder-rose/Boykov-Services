import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { createTechnicalStore } from "../server/modules/technical/store.js";
import { VISIT_SHEET_ID } from "../server/modules/technical/visit-import.js";
import {
  createTechnicalPushReceiver,
  technicalSourceKeys,
} from "../server/modules/technical/push.js";
import { createApp } from "../server/app.js";

const token = "t".repeat(48);
const sourceToken = "s".repeat(48);
const spreadsheetId = "sample-visit-spreadsheet-id-for-test";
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

test("visit import includes the servicing status from the registry", async () => {
  const script = await readFile(new URL("../apps-script/BoykovVisitPush.gs", import.meta.url), "utf8");
  const rows = [
    ["КОД", "Город", "Электрики", "КОММЕНТАРИЙ", "декабрь", "Статус обслуживания"],
    ["D1", "Москва", "Электрик", "", "1", "Архив"],
  ];
  const sheet = {
    getLastRow: () => rows.length,
    getLastColumn: () => rows[0].length,
    getRange: () => ({
      getDisplayValues: () => rows,
      getBackgrounds: () => rows.map((row) => row.map(() => "#ffff00")),
    }),
  };
  const result = runInNewContext(`${script}\nboykovVisitsRead_(sheet)`, { sheet });
  assert.equal(result.rows[0][5], "Статус обслуживания");
  assert.equal(result.rows[1][5], "Архив");
  assert.equal(result.fills[1][4], "#ffff00");
});

function importLegacySource(receiver) {
  const runId = randomUUID();
  receiver.start({
    runId,
    expected: Object.fromEntries(Object.keys(allSources).map((k) => [k, 1])),
  });
  for (const [key, rows] of Object.entries(allSources)) {
    receiver.chunk({
      runId,
      key,
      index: 0,
      rows,
      ...(key === main ? { fills } : {}),
    });
  }
  return receiver.commit({ runId });
}

test("technical and legacy snapshots cannot become the linked registry", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = createTechnicalStore(db);
    db.exec(`CREATE TABLE technical_visit_source (id, captured_at, rows_json, fills_json);
      INSERT INTO technical_visit_source VALUES (1, 'old', '[]', '[]');`);
    importLegacySource(createTechnicalPushReceiver(store));
    assert.equal(store.visitSource(spreadsheetId, VISIT_SHEET_ID), null);
    assert.equal(
      db.prepare("SELECT captured_at FROM technical_visit_source").get()
        .captured_at,
      "old",
    );
  } finally {
    db.close();
  }
});

test("only a complete import from the configured workbook and tab feeds the bot and workspace", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "boykov-visits-"));
  const calls = [];
  const app = await createApp({
    dataDir,
    allowedOrigins: [],
    secureCookies: false,
    technicalEnv: {
      TECH_VISITS_BOT_TOKEN: token,
      TECH_VISITS_SOURCE_TOKEN: sourceToken,
      TECH_VISITS_SOURCE_SPREADSHEET_ID: spreadsheetId,
    },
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
  const postImport = (action, data, bearer = sourceToken) =>
    fetch(`${hook}/import/${action}`, {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(data),
    });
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
  const runId = randomUUID();
  const start = {
    runId,
    spreadsheetId,
    sheetId: VISIT_SHEET_ID,
    expectedRows: 2,
    expectedParts: 2,
    width: mainRows[0].length,
  };
  assert.equal((await postImport("start", start, token)).status, 403);
  assert.equal(
    (await postImport("start", { ...start, sheetId: 0 })).status,
    403,
  );
  assert.equal(
    (await postImport("start", { ...start, spreadsheetId: "another-book" }))
      .status,
    403,
  );
  assert.equal((await postImport("start", start)).status, 200);
  assert.equal(
    (
      await postImport("chunk", {
        runId,
        index: 1,
        rows: [mainRows[1]],
        fills: [fills[1]],
      })
    ).status,
    200,
  );
  assert.equal((await postImport("commit", { runId })).status, 422);
  assert.equal(
    app.locals.technical.store.visitSource(spreadsheetId, VISIT_SHEET_ID),
    null,
  );
  assert.equal(
    (
      await postImport("chunk", {
        runId,
        index: 0,
        rows: [mainRows[0]],
        fills: [fills[0]],
      })
    ).status,
    200,
  );
  assert.equal((await postImport("commit", { runId })).status, 200);
  importLegacySource(createTechnicalPushReceiver(app.locals.technical.store));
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
