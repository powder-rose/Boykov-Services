import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { inspectMailPhoto } from "../server/modules/photo-bank/screen.js";

test("local prefilter keeps blank shots and obvious scans away from the gateway", async () => {
  const unexpected = () => assert.fail("unexpected network call");
  const img = Buffer.alloc(384 * 384, 255);
  const encode = () =>
    sharp(img, { raw: { width: 384, height: 384, channels: 1 } })
      .webp()
      .toBuffer();
  assert.equal(
    (await inspectMailPhoto(await encode(), unexpected)).category,
    "unclear",
  );
  for (let y = 10; y < 380; y += 22)
    for (let x = 45; x < 330; x += 12)
      for (let j = 0; j < 6; j++)
        img.fill(25, (y + j) * 384 + x, (y + j) * 384 + x + 5);
  assert.equal(
    (await inspectMailPhoto(await encode(), unexpected)).category,
    "document",
  );
});

test("only a reduced WebP is submitted when automatic selection is enabled", async () => {
  const pixels = Buffer.alloc(1200 * 900, 15);
  pixels.fill(120, 1200 * 450);
  const bytes = await sharp(pixels, {
    raw: { width: 1200, height: 900, channels: 1 },
  })
    .webp()
    .toBuffer();
  assert.equal((await inspectMailPhoto(bytes)).category, "checked");
  const result = await inspectMailPhoto(bytes, async (preview) => {
    const meta = await sharp(preview).metadata();
    assert.equal(meta.width, 640);
    assert.equal(meta.height, 480);
    assert.equal(meta.format, "webp");
    return { review: false, alt: "Щит" };
  });
  assert.deepEqual(result, { category: "keep", alt: "Щит" });
});
