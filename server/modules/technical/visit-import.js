import { normalizeRows, samePushToken, validRunId } from "./push.js";

export const VISIT_SHEET_ID = 723255987;
const MAX_ROWS = 25000;
const MAX_PARTS = 300;
const MAX_BYTES = 20 * 1024 * 1024;
const IMPORT_LIFETIME = 12 * 60 * 1000;
const fail = (message, status = 400) =>
  Object.assign(new Error(message), { status });

export function visitSpreadsheetId(env) {
  const id = env.TECH_VISITS_SOURCE_SPREADSHEET_ID?.trim();
  return id && /^[A-Za-z0-9_-]{20,100}$/.test(id) ? id : null;
}

export function registerVisitImport(app, store, env) {
  const spreadsheetId = visitSpreadsheetId(env);
  const token = env.TECH_VISITS_SOURCE_TOKEN || "";
  const configured =
    spreadsheetId &&
    token.length >= 32 &&
    token !== env.TECH_PUSH_IMPORT_TOKEN &&
    token !== env.TECH_VISITS_BOT_TOKEN;
  let active = null;
  let completed = null;

  function getRun(runId) {
    validRunId(runId);
    if (
      active?.runId !== runId ||
      Date.now() - active.started > IMPORT_LIFETIME
    )
      throw fail("Пакет реестра устарел. Запустите импорт заново.", 409);
    return active;
  }

  const handlers = {
    start(body) {
      const { runId, expectedParts, expectedRows, width } = body;
      validRunId(runId);
      if (
        body.spreadsheetId !== spreadsheetId ||
        body.sheetId !== VISIT_SHEET_ID
      )
        throw fail("Этот файл или лист не задан как источник объездов.", 403);
      if (
        !Number.isInteger(expectedParts) ||
        expectedParts < 1 ||
        expectedParts > MAX_PARTS ||
        !Number.isInteger(expectedRows) ||
        expectedRows < 2 ||
        expectedRows > MAX_ROWS ||
        !Number.isInteger(width) ||
        width < 1 ||
        width > 80
      )
        throw fail("Некорректные размеры реестра объездов.");
      if (
        active?.runId === runId &&
        Date.now() - active.started <= IMPORT_LIFETIME
      ) {
        if (
          active.expectedParts !== expectedParts ||
          active.expectedRows !== expectedRows ||
          active.width !== width
        )
          throw fail("Повторный запуск отличается от исходного.", 409);
      } else {
        active = {
          runId,
          expectedParts,
          expectedRows,
          width,
          started: Date.now(),
          parts: new Map(),
          rows: 0,
          bytes: 0,
        };
      }
      return { ok: true };
    },
    chunk({ runId, index, rows, fills }) {
      const run = getRun(runId);
      if (!Number.isInteger(index) || index < 0 || index >= run.expectedParts)
        throw fail("Некорректный номер части реестра.");
      const values = normalizeRows(rows);
      if (
        !Array.isArray(fills) ||
        fills.length !== values.length ||
        values.some(
          (row, i) =>
            row.length !== run.width ||
            !Array.isArray(fills[i]) ||
            fills[i].length !== run.width ||
            fills[i].some(
              (color) =>
                typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color),
            ),
        )
      )
        throw fail("Размеры значений и цветов реестра не совпадают.");
      const part = JSON.stringify({ rows: values, fills });
      if (run.parts.has(index)) {
        if (run.parts.get(index) !== part)
          throw fail("Повторная часть отличается от исходной.", 409);
        return { ok: true };
      }
      const bytes = Buffer.byteLength(part);
      if (
        run.rows + values.length > run.expectedRows ||
        run.bytes + bytes > MAX_BYTES
      )
        throw fail("Превышен допустимый размер реестра.", 413);
      run.parts.set(index, part);
      run.rows += values.length;
      run.bytes += bytes;
      return { ok: true };
    },
    commit({ runId }) {
      validRunId(runId);
      if (completed?.runId === runId) return completed.result;
      const run = getRun(runId);
      if (run.parts.size !== run.expectedParts || run.rows !== run.expectedRows)
        throw fail(
          "Реестр передан не полностью. Предыдущий снимок сохранён.",
          422,
        );
      const rows = [];
      const fills = [];
      for (let i = 0; i < run.expectedParts; i++) {
        const part = JSON.parse(run.parts.get(i));
        rows.push(...part.rows);
        fills.push(...part.fills);
      }
      const capturedAt = new Date().toISOString();
      store.saveVisitSource({
        spreadsheetId,
        sheetId: VISIT_SHEET_ID,
        capturedAt,
        rows,
        fills,
      });
      const result = { ok: true, rows: rows.length, capturedAt };
      completed = { runId, result };
      active = null;
      return result;
    },
  };

  for (const [action, handle] of Object.entries(handlers)) {
    app.post(`/hooks/technical/visits/import/${action}`, (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!configured)
        return res.status(404).json({ error: "Импорт объездов не подключён." });
      const authorization = req.get("Authorization") || "";
      if (
        !authorization.startsWith("Bearer ") ||
        !samePushToken(authorization.slice(7), token)
      )
        return res.status(403).json({ error: "Доступ запрещён." });
      if (!req.is("application/json"))
        return res.status(415).json({ error: "Ожидается JSON." });
      return res.json(handle(req.body || {}));
    });
  }
}
