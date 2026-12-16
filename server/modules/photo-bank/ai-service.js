import { createServer } from "node:http";
import { unlinkSync } from "node:fs";
import { modelId, probe, selectPhotos, gatewayError } from "./gateway.js";
import { createVision } from "./vision.js";
import { MAX_BYTES } from "./store.js";

async function read(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) throw gatewayError("BAD_INPUT");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}
function safeCode(err) {
  return /^(HTTP_\d{3}|INVALID_KEY_FORMAT|BAD_RESPONSE|BAD_INPUT|OUTPUT_LIMIT|TIMEOUT|UNEXPECTED_REPLY)$/.test(
    err?.code,
  )
    ? err.code
    : err?.name === "TimeoutError"
      ? "TIMEOUT"
      : err?.status === 503
        ? "BAD_RESPONSE"
        : "CONNECTION_FAILED";
}
export function services(transport = fetch) {
  let active = null,
    busy = false;
  // Only processes in this container can set the key. Never serialize it back.
  const setup = createServer(async (req, res) => {
    if (req.url !== "/connect" || req.method !== "POST")
      return send(res, 404, {});
    if (busy) return send(res, 409, { code: "BUSY" });
    busy = true;
    try {
      const key = (await read(req, 4100)).toString("utf8").trim();
      await probe(key, transport);
      active = {
        describe: createVision({ key, model: modelId, transport }),
        select: (task) => selectPhotos(key, task, transport),
      };
      send(res, 200, { ok: true, model: modelId });
    } catch (error) {
      send(res, 503, { code: safeCode(error) });
    } finally {
      busy = false;
    }
  });
  const api = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/status")
      return send(res, 200, { model: active ? modelId : null });
    if (!active) return send(res, 503, { code: "NO_KEY" });
    if (req.method !== "POST" || !["/select", "/describe"].includes(req.url))
      return send(res, 404, {});
    if (busy) return send(res, 429, { code: "BUSY" });
    busy = true;
    try {
      if (req.url === "/describe")
        return send(
          res,
          200,
          await active.describe(await read(req, MAX_BYTES)),
        );
      const task = JSON.parse((await read(req, 131072)).toString("utf8"));
      return send(res, 200, { pairs: await active.select(task) });
    } catch (error) {
      send(res, 503, { code: safeCode(error) });
    } finally {
      busy = false;
    }
  });
  return { api, setup };
}

if (import.meta.main) {
  const socket = "/bridge/ai.sock";
  try {
    unlinkSync(socket);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const { api, setup } = services();
  process.umask(0o077);
  api.listen(socket);
  setup.listen(8792, "127.0.0.1");
}
