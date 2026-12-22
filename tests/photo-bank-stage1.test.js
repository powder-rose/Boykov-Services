import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import {
  createPace,
  mailConcurrency,
} from "../server/modules/photo-bank/pace.js";
import { editorialCategory } from "../server/modules/photo-bank/editorial.js";
import { createVision } from "../server/modules/photo-bank/vision.js";
import { startScreening } from "../server/modules/photo-bank/screen.js";
import { photoStore } from "../server/modules/photo-bank/store.js";

test("slow and fast stretches of the three logged runs trigger the expected trial and rollback", () => {
  const pace = createPace();
  const window = (times, now = 100) => {
    const ticket = pace.begin();
    for (const t of times) pace.observe(ticket, t, "", now);
    return pace.snapshot().limit;
  };
  assert.equal(pace.snapshot().limit, 3);
  assert.equal(window([2128, 4580, 5752, 4634, 2009, 3187]), 3);
  const old = pace.begin();
  // The second run's first six replies were all below 2.4s. The next
  // window below is a replay of the actual four-way test.
  assert.equal(window([2037, 2316, 2396, 2141, 2223, 1929]), 4);
  pace.observe(old, 9999, "TIMEOUT");
  pace.observe(old, 9999, "TIMEOUT");
  assert.equal(pace.snapshot().limit, 4);
  assert.equal(window([2372, 3499, 5415, 2189, 3811, 6938]), 3);
  assert.equal(window(Array(6).fill(1000), 200), 3);
  assert.equal(window(Array(6).fill(6000), 300), 2);
  assert.equal(window(Array(6).fill(1800), 500), 2);
  assert.equal(window(Array(6).fill(1800), 62000), 3);
  assert.equal(window(Array(6).fill(1800), 62500), 3);
  assert.equal(window(Array(6).fill(1800), 78000), 4);
});

test("a rolling six-reply window reacts to a fast stretch within a short queue", () => {
  const pace = createPace();
  const ticket = pace.begin();
  for (const ms of [5000, 4800, 3900, 3100, 2400, 2100, 2300])
    pace.observe(ticket, ms, "", 100);
  assert.equal(pace.snapshot().limit, 3);
  pace.observe(ticket, 2200, "", 101);
  assert.deepEqual(pace.snapshot(), { limit: 4, reason: "fast" });
  const trial = pace.begin();
  for (const ms of [2000, 2200, 3900, 3800, 4100, 4300])
    pace.observe(trial, ms, "", 102);
  assert.deepEqual(pace.snapshot(), { limit: 3, reason: "slower" });
});

test("do not scale up using fast replies from before an error", () => {
  const pace = createPace();
  const ticket = pace.begin();
  for (let i = 0; i < 5; i++) pace.observe(ticket, 1800, "", 100);
  pace.observe(ticket, 5000, "TIMEOUT", 200);
  for (let i = 0; i < 5; i++) pace.observe(ticket, 1800, "", 300);
  assert.equal(pace.snapshot().limit, 3);
  pace.observe(ticket, 1800, "", 400);
  assert.equal(pace.snapshot().limit, 4);
});

test("network failures reduce background load, retries and later recovery are bounded", () => {
  const pace = createPace();
  for (let i = 0; i < 4; i++) {
    const g = pace.begin();
    pace.observe(g, 0, "TIMEOUT", 100);
    pace.observe(g, 0, "HTTP_503", 101);
  }
  assert.equal(pace.snapshot().limit, 1);
  assert.equal(pace.resume(60100), 1);
  assert.equal(pace.resume(60101), 2);
  pace.throttle(70000);
  assert.equal(pace.resume(660000), 1);
  assert.equal(pace.resume(670000), 2);
});

test("stable subject decisions for inconsistent labels, including standalone marks, lighting and work", () => {
  for (const [alt, expected, labels] of [
    [
      "Наклейка о проверке на дверце распределительного щита",
      "marking",
      ["keep", "unrelated", "marking"],
    ],
    [
      "Крупный план пломбы на автоматическом выключателе",
      "marking",
      ["keep", "marking", "unrelated"],
    ],
    ["Шильдик с маркировкой кабеля", "marking", ["keep", "unrelated"]],
    [
      "Щит с автоматами и пломбой на дверце",
      "keep",
      ["keep", "marking", "unrelated"],
    ],
    [
      "Открытый щит с клеммами и наклейкой",
      "keep",
      ["keep", "marking", "unrelated"],
    ],
    [
      "Монтажная наклейка на металлическом шкафу",
      "marking",
      ["keep", "marking"],
    ],
    [
      "Выключатель освещения на тёмной стене",
      "keep",
      ["lamp", "keep", "unrelated"],
    ],
    ["Два блока белых клавишных выключателей", "keep", ["lamp", "keep"]],
    [
      "Настенная панель с несколькими электрическими выключателями",
      "keep",
      ["lamp", "keep"],
    ],
    ["Пустой патрон без лампы", "lamp", ["keep", "unrelated", "lamp"]],
    ["Потолочный светильник в комнате", "lamp", ["lamp", "keep", "unrelated"]],
    ["Специалист меняет лампу", "keep", ["keep", "lamp"]],
    ["Аварийный светильник с аккумулятором", "keep", ["lamp", "keep"]],
    [
      "Измерение освещённости люксметром у светильника",
      "keep",
      ["lamp", "keep", "unrelated"],
    ],
    ["Проверка заземления электрощита", "keep", ["keep", "unrelated"]],
    [
      "Специалист осматривает кабельный ввод с маркировкой",
      "keep",
      ["keep", "marking", "unrelated"],
    ],
  ])
    for (const label of labels) {
      assert.equal(
        editorialCategory(alt, label),
        expected,
        alt + " (" + label + ")",
      );
      for (const sensitive of ["private", "document", "unclear"])
        assert.equal(editorialCategory(alt, sensitive), sensitive);
    }
});

test("reject filler ALT and accept precise descriptions without brand stuffing", async () => {
  const pixel = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "red" },
  })
    .webp()
    .toBuffer();
  const describe = (alt) =>
    createVision({
      key: "local",
      model: "fixture",
      transport: async () =>
        Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ alt, category: "keep" }) },
            },
          ],
        }),
    })(pixel);
  for (const bad of [
    "Фото",
    "На фотографии — оборудование",
    "Изображение.",
    "Нет описания",
    "Изображения для описания не предоставлены",
    "Фотография не была прикреплена к сообщению",
    "В запросе нет изображения",
    "Пожалуйста, загрузите фото",
    "Невозможно определить модель прибора",
    "Щит NWDElectricity",
    "Телефон 84951234567",
  ])
    await assert.rejects(describe(bad), { code: "INVALID_ALT" }, bad);
  assert.equal(
    (await describe("Снимок недоступного с пола кабельного лотка")).review,
    false,
  );
  assert.deepEqual(
    await describe("на фото: ряды автоматических выключателей в щите"),
    { alt: "Ряды автоматических выключателей в щите", review: false },
  );
});

test("60 distinct WebPs pass through the production queue once, local prechecks do not count as gateway calls", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = photoStore(db);
  t.after(() => db.close());
  for (let n = 0; n < 60; n++) {
    const px = Buffer.alloc(96 * 96, n * 3);
    if (n % 10 !== 0) px.fill(225, 96 * 48);
    const bytes = await sharp(px, {
      raw: { width: 96, height: 96, channels: 1 },
    })
      .webp({ quality: 90 })
      .toBuffer();
    assert.equal(store.add(bytes, "mail").duplicate, false);
  }
  let peak = 0,
    active = 0;
  const seen = new Set(),
    modes = new Set();
  // After warm-up hold the test replies until all four calls overlap.
  // WebP decoding can take longer than a short timer on a busy test host.
  const full = Promise.withResolvers();
  const describe = createVision({
    key: "local",
    model: "test",
    concurrency: mailConcurrency,
    transport: async (_, init) => {
      const req = JSON.parse(init.body).messages[0].content;
      const hash = req[1].image_url.url;
      assert.ok(!seen.has(hash));
      seen.add(hash);
      const n = seen.size;
      peak = Math.max(peak, ++active);
      if (active === mailConcurrency) full.resolve();
      if (n > 6) await full.promise;
      active--;
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                category: "keep",
                alt:
                  n % 3 === 0
                    ? "Пломба на дверце электрощита"
                    : "Специалист измеряет сопротивление изоляции",
              }),
            },
          },
        ],
      });
    },
  });
  const worker = startScreening(store, describe, true, () =>
    modes.add(worker.pace().limit),
  );
  try {
    const until = Date.now() + 10000;
    while (
      (store.nextAutomatic([]) || worker.active().length) &&
      Date.now() < until
    )
      await sleep(15);
    const shots = store.list().items;
    assert.equal(shots.length, 60);
    assert.ok(shots.every((p) => p.alt && p.agent === "done"));
    assert.deepEqual([...modes], [3, 4]);
    assert.equal(peak, 4);
    assert.equal(seen.size, 54);
    assert.equal(store.list(true).items.length, 36);
    assert.equal(shots.filter((p) => p.category === "marking").length, 18);
    assert.equal(shots.filter((p) => p.category === "unclear").length, 6);
    assert.equal(worker.issue(), "");
    assert.equal(photoStore(db).nextAutomatic([]), null);
  } finally {
    worker.stop();
    full.resolve();
  }
});

test("a missing-image message marked unclear triggers a fresh concise request with the same image", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = photoStore(db);
  const px = Buffer.alloc(100 * 100, 35);
  px.fill(211, 5000);
  store.add(
    await sharp(px, { raw: { width: 100, height: 100, channels: 1 } })
      .webp()
      .toBuffer(),
    "mail",
  );
  const calls = [];
  const describe = createVision({
    key: "local",
    model: "fixture",
    transport: async (_, init) => {
      const prompts = JSON.parse(init.body).messages;
      calls.push(prompts);
      const alt =
        calls.length === 1
          ? "Изображения для описания не предоставлены"
          : "Щуп у клеммы автоматического выключателя";
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                alt,
                category: calls.length === 1 ? "unclear" : "keep",
              }),
            },
          },
        ],
      });
    },
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const worker = startScreening(store, describe);
  try {
    for (let i = 0; i < 200 && !store.activity().length; i++) await sleep(8);
    assert.equal(store.list(true).items.length, 0);
    assert.equal(store.activity()[0].event, "retry");
    now += 10001;
    worker.wake();
    for (let i = 0; i < 200 && !store.list(true).items.length; i++)
      await sleep(8);
    assert.equal(
      store.list(true).items[0].alt,
      "Щуп у клеммы автоматического выключателя",
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].length, 1);
    assert.match(calls[1][0].content[0].text, /до 90 знаков/);
    assert.doesNotMatch(
      calls[1][0].content[0].text,
      /Изображения для описания не предоставлены/,
    );
    assert.equal(
      calls[0][0].content[1].image_url.url,
      calls[1][0].content[1].image_url.url,
    );
  } finally {
    worker.stop();
  }
});
