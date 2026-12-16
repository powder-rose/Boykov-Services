import { encodePhoto } from "../photo-pdf/convert";
import { inspectPhoto } from "../photo-pdf/files";
import { opaqueWebp } from "./opaque";

export const budget = 320 * 1024;
export async function compressWebp(file: File, signal?: AbortSignal) {
  await inspectPhoto(file);
  for (const [maxSide, quality] of [
    [1600, 81],
    [1600, 72],
    [1440, 68],
    [1200, 65],
    [1024, 60],
    [800, 58],
  ]) {
    const result = await encodePhoto(
      file,
      { maxSide, quality },
      signal,
      "image/webp",
    );
    const clean = opaqueWebp(result.bytes);
    if (clean.byteLength <= budget) {
      return new Blob([clean], { type: "image/webp" });
    }
  }
  throw Error("Не удалось уложить снимок в 320 КБ. Файл не отправлен.");
}
