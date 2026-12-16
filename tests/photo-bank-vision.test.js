import { test } from "node:test";
import assert from "node:assert/strict";
import { createVision } from "../server/modules/photo-bank/vision.js";
const pixel = Buffer.from(
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  "base64",
);
const key = "fake-local-test";
const model = "mock-vision";
const respond = (value) =>
  Response.json({
    choices: [
      { finish_reason: "stop", message: { content: JSON.stringify(value) } },
    ],
  });

test("no model or secret means no connector", () => {
  assert.equal(createVision({ key }), null);
  assert.equal(createVision({ model }), null);
});

test("one photo per independent request with no mail, user ID or chat history", async () => {
  let calls = 0;
  const expected = { alt: "Открытый распределительный щит", review: false };
  const suggest = createVision({
    key,
    model,
    transport: async (url, request) => {
      calls++;
      assert.equal(url, "https://ai.d1n0tf.ru/v1/chat/completions");
      assert.equal(request.headers.Authorization, "Bearer " + key);
      assert.equal(request.redirect, "error");
      const payload = JSON.parse(request.body);
      assert.deepEqual(Object.keys(payload).sort(), [
        "max_tokens",
        "messages",
        "model",
        "stream",
      ]);
      assert.equal(payload.messages.length, 1);
      assert.equal(payload.messages[0].content.length, 2);
      assert.equal(
        payload.messages[0].content[1].image_url.url,
        "data:image/webp;base64," + pixel.toString("base64"),
      );
      return respond(expected);
    },
  });
  assert.deepEqual(await suggest(pixel), expected);
  assert.deepEqual(await suggest(pixel), expected);
  assert.equal(calls, 2);
});

test("manual and automatic analysis have independent limits and recover after errors", async () => {
  const screening = Promise.withResolvers();
  const editor = Promise.withResolvers();
  const reply = { review: false, alt: "Осмотр щита" };
  let calls = 0;
  const suggest = createVision({
    key,
    model,
    transport: async () => {
      calls++;
      if (calls === 1) return editor.promise;
      if (calls === 2) return screening.promise;
      return respond(reply);
    },
  });
  const manual = () => suggest(pixel, { manual: true });
  const first = manual();
  const second = suggest(pixel);
  await assert.rejects(manual(), { status: 429 });
  await assert.rejects(suggest(pixel), { status: 429 });
  assert.equal(calls, 2);
  editor.resolve(new Response("", { status: 503 }));
  await assert.rejects(first, { code: "HTTP_503" });
  assert.deepEqual(await manual(), reply);
  await assert.rejects(suggest(pixel), { status: 429 });
  screening.resolve(respond(reply));
  assert.deepEqual(await second, reply);
  assert.deepEqual(await suggest(pixel), reply);
  assert.equal(calls, 4);
});

test("people at work are allowed and a face alone does not suppress valid ALT", async () => {
  const alt = "Специалист осматривает распределительный щит";
  for (const reply of [
    { review: false, alt },
    { review: true, reason: "face", alt },
  ]) {
    const suggest = createVision({
      key,
      model,
      transport: async (_, req) => {
        const prompt = JSON.parse(req.body).messages[0].content[0].text;
        assert.match(prompt, /лица сотрудников в кадре допустимы/);
        assert.doesNotMatch(prompt, /face —/);
        return respond(reply);
      },
    });
    assert.deepEqual(await suggest(pixel), { review: false, alt });
  }
});

test("a legacy face flag cannot bypass ALT validation or produce a made-up caption", async () => {
  for (const alt of ["", "Подпись <script>", "Щит 123456", null]) {
    const suggest = createVision({
      key,
      model,
      transport: async () => respond({ review: true, reason: "face", alt }),
    });
    const reply = await suggest(pixel);
    assert.equal(reply.review, true);
    assert.equal(reply.alt, "");
    assert.doesNotMatch(reply.reason, /лицо/);
  }
});

test("review reasons are local messages, never text or identifiers from the image", async () => {
  for (const [reason, match] of [
    ["document", /документ/],
    ["private", /адрес/],
    ["unclear", /определить/],
    ["unrelated", /не распознала/],
  ]) {
    const suggest = createVision({
      key,
      model,
      transport: async () => respond({ review: true, reason, alt: key }),
    });
    const reply = await suggest(pixel);
    assert.equal(reply.review, true);
    assert.equal(reply.alt, "");
    assert.match(reply.reason, match);
    assert.ok(!JSON.stringify(reply).includes(key));
  }
  for (const reason of [key, "constructor", "__proto__", ["private"]]) {
    const suggest = createVision({
      key,
      model,
      transport: async () => respond({ review: true, reason, alt: key }),
    });
    assert.deepEqual(await suggest(pixel), { review: true, alt: "" });
  }
});

test("a sensitive reason overrides a contradictory suggestion", async () => {
  const suggest = createVision({
    key,
    model,
    transport: async () =>
      respond({ review: false, alt: "Щит", reason: "private" }),
  });
  const reply = await suggest(pixel);
  assert.equal(reply.review, true);
  assert.equal(reply.alt, "");
});

test("distinguish gateway timeout and output limit from manual review", async () => {
  for (const code of ["TIMEOUT", "OUTPUT_LIMIT"]) {
    const suggest = createVision({
      key,
      model,
      transport: async () => {
        if (code === "TIMEOUT") throw new DOMException(key, "TimeoutError");
        return Response.json({ choices: [{ finish_reason: "length" }] });
      },
    });
    await assert.rejects(
      suggest(pixel),
      (e) => e.code === code && !e.message.includes(key),
    );
  }
});

test("discard sensitive, malformed, oversized and failed responses without surfacing secrets", async () => {
  const mock = (transport) => createVision({ key, model, transport });
  assert.deepEqual(
    await mock(async () => respond({ alt: "человек", review: true }))(pixel),
    { alt: "", review: true },
  );
  for (const transport of [
    async () => respond({ review: false, alt: "<script>текст</script>" }),
    async () => new Response(key, { status: 500 }),
    async () => {
      throw Error(key);
    },
    async () => new Response("x".repeat(65537)),
    async () => respond({ alt: "текст" }),
  ]) {
    await assert.rejects(
      mock(transport)(pixel),
      (e) => e.status === 503 && !e.message.includes(key),
    );
  }
});

import {
  probe,
  modelId,
  checkPairs,
} from "../server/modules/photo-bank/gateway.js";
import { services } from "../server/modules/photo-bank/ai-service.js";
import { aiClient } from "../server/modules/photo-bank/ai-client.js";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const textOK = () =>
  Response.json({
    choices: [{ finish_reason: "stop", message: { content: "OK" } }],
  });

test("probe sends only text and requests the exact model, without following redirects", async () => {
  let calls = 0;
  await probe(key, async (url, request) => {
    assert.equal(url, "https://ai.d1n0tf.ru/v1/chat/completions");
    assert.equal(request.redirect, "error");
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, "gpt-6.2-sol");
    assert.deepEqual(payload.messages, [
      { role: "user", content: "Reply with the single word OK." },
    ]);
    calls++;
    if (calls === 1)
      return new Response("max_tokens unsupported, use max_completion_tokens", {
        status: 400,
      });
    assert.equal(payload.max_completion_tokens, 256);
    return textOK();
  });
  assert.equal(calls, 2);
});
test("connector stays locked on rejection and shares no credentials with its client", async (t) => {
  const calls = [];
  const { setup, api } = services(async (_url, req) => {
    if (req.headers.Authorization !== "Bearer " + key)
      return new Response("Rejected " + key, { status: 401 });
    const body = JSON.parse(req.body);
    assert.equal(body.model, modelId);
    const input = body.messages[0].content;
    calls.push(input);
    if (calls.length === 1) return textOK();
    if (Array.isArray(input))
      return respond({ review: false, alt: "Распределительный щит" });
    return respond({ pairs: [{ section: 0, photo: 0 }] });
  });
  const name = "photo-" + randomUUID();
  const socket =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + name
      : join(tmpdir(), name + ".sock");
  await new Promise((ok, fail) => api.once("error", fail).listen(socket, ok));
  await new Promise((ok, fail) =>
    setup.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(() => {
    setup.close();
    api.close();
  });
  const client = aiClient(socket);
  const connect = async (body) =>
    (
      await fetch("http://127.0.0.1:" + setup.address().port + "/connect", {
        method: "POST",
        body,
      })
    ).json();
  assert.equal(await client.enabled(), false);
  assert.deepEqual(await connect("wrong-placeholder"), { code: "HTTP_401" });
  assert.equal(await client.enabled(), false);
  assert.deepEqual(await connect(key), { model: modelId, ok: true });
  assert.equal(await client.enabled(), true);
  assert.equal((await client.describe(pixel)).review, false);
  const task = {
    sections: [
      {
        heading: "Проверка",
        excerpt: "Распределительный щит",
        extra: "private",
      },
    ],
    captions: ["Осмотр щита"],
  };
  assert.deepEqual((await client.select(task)).pairs, [
    { section: 0, photo: 0 },
  ]);
  assert.equal(calls.length, 3);
  assert.ok(
    !calls[2].includes("private") &&
      !calls[2].includes("base64") &&
      !calls[2].includes(key),
  );
  assert.throws(() => checkPairs({ pairs: [{ section: 1, photo: 0 }] }, task));
  assert.throws(() =>
    checkPairs(
      {
        pairs: [
          { section: 0, photo: 0 },
          { section: 0, photo: 0 },
        ],
      },
      task,
    ),
  );
});
