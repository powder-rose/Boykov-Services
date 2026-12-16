import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  dimensions,
  photoStore,
  MAX_BYTES,
} from "../server/modules/photo-bank/store.js";
import { opaqueWebp } from "../src/features/photo-bank/opaque.ts";

const pixel = Buffer.from(
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  "base64",
);
test("approval, storage budget, exact duplicates and revocation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const s = photoStore(db, pixel.length);
    const { photo, duplicate } = s.add(pixel);
    assert.equal(duplicate, false);
    assert.equal(s.add(pixel).duplicate, true);
    assert.equal(s.list().used, pixel.length);
    assert.equal(s.list(true).items.length, 0);
    assert.throws(() => s.get(photo.id, true));
    assert.throws(() => s.review(photo.id, " ", true));
    s.review(photo.id, "Снимок", true);
    assert.equal(s.list(true).items[0].alt, "Снимок");
    assert.deepEqual(s.get(photo.id, true), pixel);
    assert.throws(
      () => photoStore(db, 0).add(Buffer.from(pixel).fill(1, 41)),
      /Лимит/,
    );
    s.review(photo.id, "", false);
    assert.throws(() => s.get(photo.id, true));
    s.remove(photo.id);
    assert.equal(s.list().used, 0);
  } finally {
    db.close();
  }
});
test("reject non-WebP and enforce size and dimensions", () => {
  assert.deepEqual(dimensions(pixel), { width: 1, height: 1 });
  assert.throws(() => dimensions(Buffer.alloc(MAX_BYTES + 1)));
  assert.throws(() => dimensions(Buffer.from("<svg>".repeat(12))));
  const big = Buffer.from(pixel);
  big.writeUInt16LE(1601, 26);
  assert.throws(() => dimensions(big));
  assert.throws(() => opaqueWebp(pixel.subarray(0, 34)));
});
test("strip metadata and reject animation", () => {
  const meta = Buffer.concat([
    pixel,
    Buffer.from("EXIF\x04\0\0\0test", "latin1"),
  ]);
  meta.writeUInt32LE(meta.length - 8, 4);
  assert.throws(() => dimensions(meta));
  assert.deepEqual(Buffer.from(opaqueWebp(meta)), pixel);
  meta.write("ANIM", pixel.length);
  assert.throws(() => opaqueWebp(meta));
});
