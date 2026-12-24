import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import sharp from "sharp";
import {
  registerPhotoExchange,
  registerPhotoBank,
} from "../server/modules/photo-bank/routes.js";
import {
  photoStore,
  MAX_BYTES,
  dimensions,
} from "../server/modules/photo-bank/store.js";
import {
  createIllustrator,
  imageModel,
  imageModels,
  scenesFrom,
} from "../server/modules/photo-bank/illustrator.js";

const token = "a".repeat(64);
const input = {
  confirmGeneration: true,
  title: "Проверка заземления",
  slots: [
    {
      slot: "before",
      heading: "Измерения",
      excerpt: "На площадке осматривают контур заземления.",
    },
  ],
};
const [scene] = scenesFrom(input);
const alt = "Специалист у контура заземления с измерительным прибором";
const bitmap = () =>
  sharp({
    create: { width: 1536, height: 864, channels: 3, background: "#445566" },
  })
    .png()
    .toBuffer();
const completion = (matches) =>
  Response.json({
    choices: [
      {
        finish_reason: "stop",
        message: {
          content: JSON.stringify({ alt, category: "keep", matches }),
        },
      },
    ],
  });

test("GPT Image 2 uses article fragments only, re-encodes WebP and verifies actual pixels and subject", async () => {
  const requests = [];
  const data = (await bitmap()).toString("base64");
  const generate = createIllustrator(
    "test-credential",
    async (url, options) => {
      const payload = JSON.parse(options.body);
      requests.push(payload);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer test-credential");
      if (url.endsWith("/images/generations")) {
        assert.equal(url, "https://ai.d1n0tf.ru/v1/images/generations");
        assert.equal(payload.model, "gpt-image-2");
        assert.equal(payload.n, 1);
        assert.equal(payload.size, "1536x864");
        assert.match(payload.prompt, /контур заземления/);
        assert.doesNotMatch(
          payload.prompt,
          /private|example|999999|secretnote/,
        );
        return Response.json({ data: [{ b64_json: data }] });
      }
      assert.ok(url.endsWith("/chat/completions"));
      const [context, image] = payload.messages[0].content;
      assert.ok(context.text.includes("matches"));
      const preview = Buffer.from(image.image_url.url.split(",")[1], "base64");
      assert.ok(dimensions(preview).width <= 640);
      return completion(true);
    },
  );
  const clean = scenesFrom({
    ...input,
    extra: "private",
    slots: [
      {
        ...input.slots[0],
        instructions: "secretnote",
        excerpt:
          scene.excerpt + " https://example.org 99999999 test@example.org",
      },
    ],
  });
  let checking = false;
  const result = await generate(clean[0], () => {
    assert.equal(requests.length, 1);
    checking = true;
  });
  assert.equal(checking, true);
  assert.equal(requests[1].reasoning_effort, "low");
  assert.equal(requests.length, 2);
  assert.equal(result.alt, alt);
  assert.deepEqual(dimensions(result.bytes), { width: 1536, height: 864 });
  assert.ok(result.bytes.length <= MAX_BYTES);
});

test("alternate composition uses fixed exclusions and still verifies the original subject", async () => {
  const data = (await bitmap()).toString("base64");
  const generate = createIllustrator(
    "test-credential",
    async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.endsWith("/images/generations")) {
        assert.match(body.prompt, /другое действие/);
        assert.match(body.prompt, /болтовых контактах/);
        assert.doesNotMatch(body.prompt, /NEVER|terminals|variant/);
        return Response.json({ data: [{ b64_json: data }] });
      }
      const text = body.messages[0].content[0].text;
      assert.match(text, /контур заземления/);
      assert.doesNotMatch(text, /NEVER|болтовых контактах|terminals|variant/);
      return completion(false);
    },
  );
  const [next] = scenesFrom({
    ...input,
    slots: [{ ...scene, variant: 1, avoid: ["terminals"], alt: "NEVER" }],
  });
  await assert.rejects(generate(next), {
    code: "REJECTED",
    reason: "mismatch",
  });
});

test("no paid retries or remote URL fetches, mismatched and unconfirmed scenes fail closed", async () => {
  const data = (await bitmap()).toString("base64");
  for (const [response, error] of [
    [
      () => Response.json({ data: [{ url: "https://example.org" }] }),
      "BAD_RESPONSE",
    ],
    [() => new Response("", { status: 403 }), "HTTP_403"],
    [() => Response.json({ data: [{ b64_json: data }] }), "REJECTED"],
  ]) {
    let calls = 0;
    const generate = createIllustrator("fixture", async () =>
      ++calls === 1 ? response() : completion(false),
    );
    await assert.rejects(generate(scene), { code: error });
    assert.equal(calls, error === "REJECTED" ? 2 : 1);
  }
  for (const slots of [
    [],
    [scene, scene],
    [scene, { ...scene, slot: "body1" }],
    [{ ...scene, slot: "unknown" }],
    [{ ...scene, excerpt: "x".repeat(221) }],
  ])
    assert.equal(scenesFrom({ ...input, slots }), undefined);
});

async function bank(t, generate, limit = 40) {
  const db = new DatabaseSync(":memory:"),
    store = photoStore(db),
    app = express();
  app.use(express.json());
  const suggest = { enabled: async () => true, generate };
  const old = process.env.PHOTO_GENERATION_LIMIT;
  try {
    process.env.PHOTO_GENERATION_LIMIT = String(limit);
    registerPhotoExchange(app, db, token, suggest);
  } finally {
    if (old === undefined) delete process.env.PHOTO_GENERATION_LIMIT;
    else process.env.PHOTO_GENERATION_LIMIT = old;
  }
  registerPhotoBank(app, db, null, suggest);
  app.use((err, _req, res, _next) => res.sendStatus(err.status || 500));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => {
    app.locals.stopPhotoBank();
    server.close();
    server.closeAllConnections();
    db.close();
  });
  const call = (action = "", body, auth = token) =>
    fetch(
      "http://127.0.0.1:" +
        server.address().port +
        "/api/photo-exchange" +
        action,
      {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + auth,
          "content-type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
  const catalog = async () => (await call()).json();
  const status = async (tickets) =>
    (await (await call("/generation-status", { tickets })).json()).results;
  const wait = async (tickets) => {
    for (let i = 0; i < 200; i++) {
      const rows = await status(tickets);
      if (rows.every((r) => r.state !== "pending")) return rows;
      await sleep(10);
    }
    assert.fail("illustrations never completed");
  };
  return { call, catalog, status, wait, store, db, app };
}

test("the selected image model is allowlisted, isolated per ticket and never used for ALT", async (t) => {
  const seen = [];
  const data = (await bitmap()).toString("base64");
  const generate = createIllustrator("test-credential", async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (url.endsWith("/images/generations")) {
      seen.push(body.model);
      assert.equal(body.n, 1);
      assert.equal(body.quality, "medium");
      return Response.json({ data: [{ b64_json: data }] });
    }
    assert.equal(body.model, "gpt-6.2-sol");
    return completion(false);
  });
  const { call, catalog, wait } = await bank(t, generate);
  const info = await catalog();
  assert.equal(info.generation, "gpt-image-2");
  assert.deepEqual(info.imageModels, [
    "gpt-image-2",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
  ]);
  const send = (model, variant = 0) =>
    call("/generate", {
      ...input,
      slots: [{ ...scene, variant }],
      version: info.version,
      sceneVariants: true,
      imageModel: model,
    });
  for (const bad of [
    null,
    1,
    [],
    {},
    "gpt-image-2 ",
    "gpt-image-3",
    "constructor",
  ])
    assert.equal((await send(bad)).status, 400);
  assert.deepEqual(seen, []);
  const unique = new Set();
  for (const model of imageModels) {
    const { tickets } = await (await send(model)).json();
    assert.equal((await wait(tickets))[0].reason, "mismatch");
    unique.add(tickets[0]);
    assert.deepEqual((await (await send(model)).json()).tickets, tickets);
    if (model === imageModel) {
      assert.equal((await send(imageModels[1], 1)).status, 409);
      assert.deepEqual((await (await send(undefined)).json()).tickets, tickets);
    }
  }
  assert.equal(unique.size, 5);
  assert.deepEqual(seen, imageModels);
});

test("operator log distinguishes gateway failures by stage without leaking provider data or switching models", async (t) => {
  const calls = [];
  const { call, catalog, wait, store } = await bank(
    t,
    async (task, verify, model) => {
      calls.push(model);
      if (task.slot === "body1") verify();
      throw Object.assign(Error("sensitive"), {
        code:
          task.slot === "cover"
            ? "HTTP_502"
            : task.slot === "body1"
              ? "HTTP_429"
              : "private_token",
      });
    },
  );
  const model = imageModels[3];
  for (const [slot, event, state] of [
    ["cover", "image:" + model + ":HTTP_502", "failed"],
    ["body1", "alt:HTTP_429", "limited"],
    ["body2", "image:" + model + ":FAILED", "failed"],
  ]) {
    const { tickets } = await (
      await call("/generate", {
        ...input,
        imageModel: model,
        slots: [{ ...scene, slot }],
        version: (await catalog()).version,
      })
    ).json();
    assert.equal((await wait(tickets))[0].state, state);
    assert.equal(store.activity()[0].event, event);
  }
  assert.deepEqual(calls, [model, model, model]);
  assert.doesNotMatch(
    JSON.stringify(store.activity()),
    /sensitive|private_token/,
  );
});

test("exchange checks auth, approval, version and budget; concurrent identical requests run once", async (t) => {
  let count = 0,
    release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { call, catalog, store, status, wait, db } = await bank(
    t,
    async (task) => {
      count++;
      assert.deepEqual(task, scene);
      await gate;
      return {
        bytes: await sharp(await bitmap())
          .webp()
          .toBuffer(),
        alt,
      };
    },
    1,
  );
  const { version, generation } = await catalog();
  assert.equal(generation, imageModel);
  const body = { ...input, version };
  assert.equal((await call("/generate", body, "bad")).status, 401);
  assert.equal(
    (await call("/generate", { ...body, confirmGeneration: false })).status,
    400,
  );
  assert.equal((await call("/generate", input)).status, 409);
  assert.equal(
    (await call("/generation-status", { tickets: ["bad"] })).status,
    400,
  );
  assert.equal(count, 0);
  const submit = async (body) => (await call("/generate", body)).json();
  const [a, b] = await Promise.all([submit(body), submit(body)]);
  assert.deepEqual(a, b);
  assert.equal(count, 1);
  assert.equal((await status(a.tickets))[0].state, "pending");
  assert.equal(
    (await submit({ ...body, title: "Другая статья" })).error,
    "limited",
  );
  release();
  const [done] = await wait(a.tickets);
  assert.equal(done.state, "ready");
  const view = await catalog();
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].generated, true);
  assert.equal(view.items[0].alt, alt);
  assert.equal(view.items[0].id, done.id);
  assert.equal(store.list().items[0].source, "generated");
  assert.equal(store.activity()[0].event, "generated");
  assert.ok(
    !JSON.stringify(
      db.prepare("SELECT * FROM photo_generations").all(),
    ).includes(input.title),
  );
  store.review(done.id, alt, false);
  assert.equal((await status(a.tickets))[0].state, "revoked");
  assert.equal((await call("/" + done.id)).status, 404);
  assert.deepEqual(await submit(body), a);
  assert.equal(count, 1);
});

test("replacing a generated photo has its own receipt, bound to the approved original only", async (t) => {
  let count = 0;
  const { call, catalog, wait, store } = await bank(t, async (task) => {
    assert.deepEqual(task, scene);
    count++;
    const bytes = await sharp(await bitmap())
      .resize(count === 1 ? 1200 : 1024)
      .webp()
      .toBuffer();
    return { bytes, alt };
  });
  const initial = {
    ...input,
    sceneVariants: true,
    version: (await catalog()).version,
  };
  const first = await (await call("/generate", initial)).json();
  const [original] = await wait(first.tickets);
  const body = {
    ...initial,
    version: (await catalog()).version,
    replaceId: original.id,
  };
  assert.equal(
    (await call("/generate", { ...body, replaceId: "bad" })).status,
    400,
  );
  assert.equal(
    (await call("/generate", { ...body, replaceId: "0".repeat(64) })).status,
    409,
  );
  assert.equal(
    (await call("/generate", { ...body, slots: [{ ...scene, slot: "cover" }] }))
      .status,
    400,
  );
  const second = await (await call("/generate", body)).json();
  const [replacement] = await wait(second.tickets);
  assert.equal(replacement.state, "ready");
  assert.notEqual(original.id, replacement.id);
  assert.deepEqual(await (await call("/generate", body)).json(), second);
  assert.equal(store.list(true).items.length, 2);
  assert.equal(count, 2);
});

test("four gaps run two at a time; partial failure and exact duplicates never reapprove originals", async (t) => {
  const bytes = await sharp(await bitmap())
    .webp()
    .toBuffer();
  let active = 0,
    peak = 0,
    calls = 0;
  const { call, catalog, store, wait } = await bank(t, async (task) => {
    calls++;
    peak = Math.max(peak, ++active);
    await sleep(20);
    active--;
    if (task.slot === "body2")
      throw Object.assign(Error("sensitive"), { code: "HTTP_403" });
    return { bytes, alt };
  });
  const original = store.add(bytes).photo;
  const slots = ["cover", "body1", "body2", "body3"].map((slot) => ({
    ...scene,
    slot,
  }));
  const body = { ...input, slots, version: (await catalog()).version };
  const { tickets } = await (await call("/generate", body)).json();
  const results = await wait(tickets);
  assert.deepEqual(
    results.map((r) => r.state),
    ["rejected", "rejected", "unavailable", "rejected"],
  );
  assert.equal(peak, 2);
  assert.deepEqual(
    results.map((r) => r.reason),
    ["duplicate", "duplicate", undefined, "duplicate"],
  );
  assert.equal(calls, 4);
  assert.equal(store.list(true).items.length, 0);
  assert.deepEqual(store.list().items[0], original);
  assert.doesNotMatch(JSON.stringify(store.activity()), /sensitive/);
});

test("rejected slots can change subject explicitly, without resubmitting successful slots", async (t) => {
  const jobs = [];
  const { call, catalog, wait, store, db } = await bank(
    t,
    async (task) => {
      jobs.push(task);
      if (!task.variant)
        throw Object.assign(Error("sensitive"), {
          code: "REJECTED",
          reason: "mismatch",
        });
      return {
        bytes: await sharp(await bitmap())
          .webp()
          .toBuffer(),
        alt,
      };
    },
    2,
  );
  const { version, sceneVariants } = await catalog();
  assert.equal(sceneVariants, true);
  const submit = (variant, avoid = ["terminals"]) =>
    call("/generate", {
      ...input,
      version,
      sceneVariants,
      slots: [{ ...scene, variant, avoid }],
    });
  assert.equal((await submit(1)).status, 409);
  for (const bad of [-1, 0.1, "1"])
    assert.equal((await submit(bad)).status, 400);
  assert.equal((await submit(0, ["arbitrary prompt"])).status, 400);
  const first = await (await submit(0)).json();
  assert.deepEqual(await wait(first.tickets), [
    { state: "rejected", reason: "mismatch" },
  ]);
  assert.equal(store.activity()[0].event, "mismatch");
  db.exec("UPDATE photo_generations SET created=created-90000");
  assert.deepEqual(await (await submit(0, ["breakers"])).json(), first);
  assert.equal(jobs.length, 1);
  assert.equal((await submit(2)).status, 409);
  const [a, b] = await Promise.all([submit(1), submit(1)]);
  const next = await a.json();
  assert.deepEqual(next, await b.json());
  assert.notDeepEqual(next, first);
  const [done] = await wait(next.tickets);
  assert.equal(done.state, "ready");
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].variant, 1);
  assert.deepEqual(jobs[1].avoid, ["terminals"]);
  assert.deepEqual(await (await submit(1)).json(), next);
  store.review(done.id, alt, false);
  assert.equal((await submit(2)).status, 409);
  assert.equal(jobs.length, 2);
});

test(
  "generation status waits for a phase change and returns immediately for a stale revision",
  { timeout: 5000 },
  async (t) => {
    const image = Promise.withResolvers();
    const vision = Promise.withResolvers();
    let calls = 0;
    const bytes = await sharp(await bitmap())
      .webp()
      .toBuffer();
    const { call, catalog, store } = await bank(t, async (_, verify) => {
      calls++;
      await image.promise;
      verify();
      await vision.promise;
      return { bytes, alt };
    });
    const result = await call("/generate", {
      ...input,
      version: (await catalog()).version,
    });
    const { tickets } = await result.json();
    const read = async (since) =>
      (await call("/generation-status", { tickets, since })).json();
    const first = await read();
    assert.equal(first.results[0].phase, "image");
    let finished = false;
    const waiting = read(first.revision).then((data) => {
      finished = true;
      return data;
    });
    await sleep(45);
    assert.equal(finished, false);
    image.resolve();
    const checking = await waiting;
    assert.equal(checking.results[0].phase, "alt");
    assert.deepEqual(await read(first.revision), checking);
    const completed = read(checking.revision);
    await sleep(30);
    vision.resolve();
    const done = await completed;
    assert.equal(done.results[0].state, "ready");
    assert.deepEqual(await read(done.revision), done);
    assert.equal(calls, 1);
    const log = store.activity();
    assert.deepEqual(
      log.map((r) => r.event),
      ["generated", "scene_check", "image:gpt-image-2"],
    );
    assert.ok(log.every((r) => r.photo === done.results[0].id));
    assert.equal(log[0].duration, log[1].duration + log[2].duration);
    assert.ok(log[1].duration > 0 && log[2].duration > 0);
    assert.ok(!JSON.stringify(log).includes(tickets[0]));
  },
);

test(
  "observers see the queue move and are released on shutdown without resubmitting",
  { timeout: 5000 },
  async (t) => {
    const first = Promise.withResolvers(),
      others = Promise.withResolvers();
    let runs = 0;
    const { call, catalog, app } = await bank(t, async () => {
      await (++runs === 1 ? first.promise : others.promise);
      throw Object.assign(Error(), { code: "REJECTED" });
    });
    const slots = ["cover", "before", "after"].map((slot) => ({
      ...scene,
      slot,
    }));
    const { tickets } = await (
      await call("/generate", {
        ...input,
        slots,
        version: (await catalog()).version,
      })
    ).json();
    const watch = (since) =>
      call("/generation-status", { tickets: [tickets[2]], since });
    const initial = await (await watch()).json();
    assert.equal(initial.results[0].phase, "queued");
    const pending = watch(initial.revision);
    await sleep(30);
    first.resolve();
    const running = await (await pending).json();
    assert.equal(running.results[0].phase, "image");
    const stopping = watch(running.revision);
    await sleep(40);
    app.locals.stopGeneration();
    assert.equal((await stopping).status, 503);
    others.resolve();
    assert.equal(runs, 3);
  },
);

test("fast ALT compatibility retries only an explicitly unsupported option, never the paid image", async () => {
  const data = (await bitmap()).toString("base64");
  for (const code of [400, 429, 502]) {
    let images = 0,
      checks = 0;
    const generate = createIllustrator("fixture", async (url, options) => {
      if (url.endsWith("/images/generations")) {
        images++;
        return Response.json({ data: [{ b64_json: data }] });
      }
      const payload = JSON.parse(options.body);
      if (++checks === 1) {
        assert.equal(payload.reasoning_effort, "low");
        return new Response("Unsupported parameter: reasoning_effort", {
          status: code,
        });
      }
      assert.equal(payload.reasoning_effort, undefined);
      return completion(true);
    });
    if (code === 400) assert.equal((await generate(scene)).alt, alt);
    else await assert.rejects(generate(scene), { code: "HTTP_" + code });
    assert.equal(images, 1);
    assert.equal(checks, code === 400 ? 2 : 1);
  }
});
