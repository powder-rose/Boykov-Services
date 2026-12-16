import sharp from "sharp";
import { visionMessage } from "./vision.js";

// Heuristic only. Even a successful AI description never publishes a photo.
export async function inspectMailPhoto(bytes, describe) {
  const image = sharp(bytes, { limitInputPixels: 1600 * 1600 });
  const gray = await image
    .clone()
    .resize(384, 384, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer();
  let bright = 0,
    white = 0,
    sum = 0,
    squares = 0,
    runs = 0,
    previous = false;
  for (let offset = 0; offset < gray.length; offset += 384) {
    let light = 0,
      edges = 0;
    for (let i = offset; i < offset + 384; i++) {
      const v = gray[i];
      if (v >= 195) bright++;
      if (v >= 233) white++;
      if (v > 185) light++;
      if (i > offset && v <= 160 && gray[i - 1] > 160) edges++;
      sum += v;
      squares += v * v;
    }
    const text = edges >= 9 && light > 165;
    if (text && !previous) runs++;
    previous = text;
  }
  if (
    (bright > gray.length * 0.46 && runs >= 6) ||
    (white > gray.length * 0.78 && runs >= 3)
  )
    return { category: "document" };
  if (squares / gray.length - (sum / gray.length) ** 2 < 36)
    return { category: "unclear" };
  if (!describe) return { category: "checked" };
  const preview = await image
    .resize(640, 640, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 74 })
    .toBuffer();
  const result = await describe(preview);
  return result.review
    ? { category: result.category || "unclear" }
    : { category: "keep", alt: result.alt };
}

export function startScreening(store, describe) {
  let stopped = false;
  let issue = "";
  let afterFailure = null;
  async function step() {
    let delay = 2000;
    let id;
    try {
      id = store.nextForCheck(Boolean(describe), afterFailure);
      if (id) {
        const { category, alt } = await inspectMailPhoto(
          store.get(id, false),
          describe,
        );
        if (stopped) return;
        store.classify(id, category, alt);
        delay = describe ? 1000 : 50;
      }
      issue = "";
    } catch (error) {
      // Keep the failed photo pending, but let other photos go first.
      afterFailure = id ?? null;
      issue =
        visionMessage(error?.code) + " Автоотбор продолжится через минуту.";
      delay = 60000;
    }
    if (!stopped) timer = setTimeout(step, delay).unref();
  }
  let timer = setTimeout(step, 500).unref();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    issue: () => issue,
  };
}
