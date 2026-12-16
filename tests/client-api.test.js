import assert from "node:assert/strict";
import test from "node:test";
import { api, ApiError } from "../src/api.ts";

test("a successful HTTP status with a damaged body does not yield empty API data", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response('{"batches":', { status: 200 }),
  );
  await assert.rejects(api("/wordstat/batches"), /неполный ответ/);
  fetch.mock.mockImplementation(
    async () => new Response("<html>", { status: 200 }),
  );
  await assert.rejects(api("/dashboard"), /неполный ответ/);
});

test("the JSON response must contain the expected data when a check is supplied", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({}),
  );
  const containsBatches = (data) => Array.isArray(data?.batches);
  await assert.rejects(
    api("/wordstat/batches", {}, containsBatches),
    /неполный ответ/,
  );
  fetch.mock.mockImplementation(async () => Response.json({ batches: [] }));
  assert.deepEqual(await api("/wordstat/batches", {}, containsBatches), {
    batches: [],
  });
});

test("API error statuses and cancellation remain available to callers", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Сервис недоступен" }, { status: 503 }),
  );
  await assert.rejects(
    api("/system"),
    (error) =>
      error instanceof ApiError &&
      error.status === 503 &&
      error.message === "Сервис недоступен",
  );

  const controller = new AbortController();
  fetch.mock.mockImplementation(
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            controller.abort();
            stream.error(controller.signal.reason);
          },
        }),
      ),
  );
  await assert.rejects(api("/system", { signal: controller.signal }), {
    name: "AbortError",
  });
});
