// Chrome can include a colour profile in a VP8X container. The opaque canvas
// is already sRGB. Keep only the image bitstream and rebuild the RIFF size.
export function opaqueWebp(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i: number) => String.fromCharCode(...bytes.slice(i, i + 4));
  const invalid = () => Error("Браузер вернул неподдерживаемый WebP.");
  if (
    bytes.length < 32 ||
    tag(0) !== "RIFF" ||
    tag(8) !== "WEBP" ||
    view.getUint32(4, true) !== bytes.length - 8
  )
    throw invalid();
  let pos = 12;
  let image: Uint8Array | undefined;
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) throw invalid();
    const length = view.getUint32(pos + 4, true);
    const end = pos + 8 + length + (length % 2);
    if (end > bytes.length) throw invalid();
    const type = tag(pos);
    if (type === "VP8 ") {
      if (image || length < 10) throw invalid();
      image = bytes.subarray(pos, end);
    } else if (!["VP8X", "ICCP", "EXIF", "XMP "].includes(type))
      throw invalid();
    pos = end;
  }
  if (!image) throw invalid();
  const out = new Uint8Array(12 + image.length);
  out.set(bytes.subarray(0, 12));
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  out.set(image, 12);
  return out;
}
