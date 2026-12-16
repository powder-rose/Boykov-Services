import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import multer from "multer";
import {
  registerVisitImport,
  visitSpreadsheetId,
  VISIT_SHEET_ID,
} from "./visit-import.js";

const bad = (message, status = 400) =>
  Object.assign(new Error(message), { status });

function integer(value, min, max) {
  if (
    !["number", "string"].includes(typeof value) ||
    !/^\d+$/.test(String(value))
  )
    throw bad("Некорректный параметр отчёта.");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw bad("Некорректный параметр отчёта.");
  return n;
}

const period = (data = {}) => ({
  month: integer(data?.month, 1, 12),
  year: integer(data?.year, 2000, 2100),
});
const id = (value) => integer(value, 1, Number.MAX_SAFE_INTEGER);

export function createVisitRoutes(store, worker, env = process.env) {
  const botToken = env.TECH_VISITS_BOT_TOKEN || "";
  const spreadsheetId = visitSpreadsheetId(env);
  const sourceSnapshot = () =>
    spreadsheetId ? store.visitSource(spreadsheetId, VISIT_SHEET_ID) : null;

  const authorizeBot = (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (botToken.length < 32)
      return res.status(404).json({ error: "Бот не подключён." });
    const given = Buffer.from(String(req.headers.authorization || ""));
    const expected = Buffer.from(`Bearer ${botToken}`);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return res.status(403).json({ error: "Доступ запрещён." });
    next();
  };

  async function json(res, route, options) {
    const response = await worker(route, options);
    res.json(await response.json());
  }

  async function download(res, route) {
    const response = await worker(route);
    res.set(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    res.set(
      "Content-Disposition",
      response.headers.get("content-disposition") ||
        'attachment; filename="report.docx"',
    );
    await pipeline(Readable.fromWeb(response.body), res);
  }

  function register(app, prefix, ...middleware) {
    app.get(`${prefix}/source`, ...middleware, (req, res) => {
      const source = sourceSnapshot();
      res.json({ capturedAt: source?.capturedAt || null });
    });
    app.post(`${prefix}/refresh`, ...middleware, async (req, res) => {
      const selected = period(req.body);
      const source = sourceSnapshot();
      if (!source)
        throw bad(
          "Нет снимка заданного реестра с цветами. Запустите boykovVisitsPushNow в Apps Script таблицы объездов.",
          503,
        );
      await json(res, "/visits/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...selected, ...source }),
      });
    });
    app.get(`${prefix}/history`, ...middleware, (req, res) =>
      json(res, `/visits/history?${new URLSearchParams(period(req.query))}`),
    );
    app.get(`${prefix}/snapshots/:id`, ...middleware, (req, res) =>
      json(res, `/visits/snapshots/${id(req.params.id)}`),
    );
    app.get(`${prefix}/snapshots/:id/docx`, ...middleware, (req, res) =>
      download(res, `/visits/snapshots/${id(req.params.id)}/docx`),
    );
    const compareQuery = (req) =>
      new URLSearchParams({
        first: id(req.query.first),
        last: id(req.query.last),
      });
    app.get(`${prefix}/compare`, ...middleware, (req, res) =>
      json(res, `/visits/compare?${compareQuery(req)}`),
    );
    app.get(`${prefix}/compare/docx`, ...middleware, (req, res) =>
      download(res, `/visits/compare/docx?${compareQuery(req)}`),
    );
  }

  return {
    registerImport: (app) => registerVisitImport(app, store, env),
    registerBot: (app) =>
      register(app, "/hooks/technical/visits", authorizeBot),
    registerWeb: (app) => {
      const prefix = "/api/technical/visits";
      register(app, prefix);
      const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 20_000_000, files: 1, fields: 2, fieldSize: 16 },
      });
      app.post(`${prefix}/upload`, upload.single("file"), async (req, res) => {
        const selected = period(req.body);
        if (!req.file || !req.file.originalname.toLowerCase().endsWith(".xlsx"))
          throw bad("Выберите файл XLSX.");
        const form = new FormData();
        form.set("month", String(selected.month));
        form.set("year", String(selected.year));
        form.set("file", new Blob([req.file.buffer]), "registry.xlsx");
        await json(res, "/visits/upload", { method: "POST", body: form });
      });
    },
  };
}
