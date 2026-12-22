import sharp from "sharp";

// A versioned, local-only descriptor: 24×24 luminance, 6×6 red/blue
// differences and quality. No source pixels or fingerprints go to NWD.
const side = 24;
const small = 6;
const cells = side * side;
const tiles = small * small;
const size = 5 + cells + 2 * tiles;
const version = 1;

export async function measure(bytes, width, height) {
  const edge = 288;
  const pixels = await sharp(bytes, { limitInputPixels: 1600 * 1600 })
    .resize(edge, edge, { fit: "fill" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer();
  const sums = new Float64Array(cells);
  const chroma = new Float64Array(tiles * 2);
  const gray = new Uint8Array(edge * edge);
  let dark = 0,
    light = 0,
    total = 0,
    squared = 0;
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const i = y * edge + x;
      const r = pixels[3 * i],
        g = pixels[3 * i + 1],
        b = pixels[3 * i + 2];
      const v = (77 * r + 150 * g + 29 * b) >> 8;
      gray[i] = v;
      total += v;
      squared += v * v;
      if (v < 12) dark++;
      if (v > 245) light++;
      sums[Math.floor(y / 12) * side + Math.floor(x / 12)] += v;
      const k = Math.floor(y / 48) * small + Math.floor(x / 48);
      chroma[k] += r - g;
      chroma[k + tiles] += b - g;
    }
  }
  // Estimate edge definition at a common scale. Suppress small variations
  // (noise) and cap the contribution of any one high-contrast edge.
  let detail = 0,
    edges = 0;
  for (let y = 2; y < edge - 2; y++) {
    for (let x = 2; x < edge - 2; x++) {
      const i = y * edge + x;
      const lap = Math.abs(
        4 * gray[i] -
          gray[i - 1] -
          gray[i + 1] -
          gray[i - edge] -
          gray[i + edge],
      );
      const step =
        Math.abs(gray[i - 2] - gray[i + 2]) +
        Math.abs(gray[i - 2 * edge] - gray[i + 2 * edge]);
      if (step > 25) {
        edges++;
        detail += Math.min(1, Math.max(0, lap - 6) / (step + 16));
      }
    }
  }
  const n = gray.length,
    mean = total / n;
  const contrast = Math.sqrt(Math.max(0, squared / n - mean ** 2));
  const clarity = detail / Math.max(edges, n * 0.08);
  const resolution = Math.min(1, Math.sqrt(width * height) / 1200);
  const exposure =
    (light + dark) / n + Math.max(0, Math.abs(mean - 128) - 58) / 130;
  // Among comparable compositions a very low bit rate often indicates
  // block artefacts. Bound its influence so resolution and focus still win.
  const encoding = Math.min(1, bytes.length / (width * height * 0.18));
  const quality =
    100 * clarity +
    12 * resolution +
    4 * encoding +
    Math.min(contrast, 50) * 0.12 -
    35 * exposure;
  const out = Buffer.alloc(size);
  out[0] = version;
  out.writeFloatLE(quality, 1);
  for (let i = 0; i < cells; i++) out[5 + i] = Math.round(sums[i] / 144);
  for (let i = 0; i < chroma.length; i++)
    out[5 + cells + i] = Math.round(127.5 + chroma[i] / 4608);
  return out;
}

export function profile(data, width, height) {
  if (data?.length !== size || data[0] !== version) return null;
  const quality = Buffer.from(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  ).readFloatLE(1);
  const luma = data.subarray(5, 5 + cells);
  const color = data.subarray(5 + cells);
  let sum = 0,
    squares = 0;
  for (const v of luma) {
    sum += v;
    squares += v * v;
  }
  const mean = sum / cells;
  const deviation = Math.sqrt(Math.max(0, squares / cells - mean ** 2));
  // Flat or tiny images do not contain enough evidence for grouping.
  if (
    !Number.isFinite(quality) ||
    deviation < 10 ||
    Math.min(width, height) < 80
  )
    return null;
  const grid = new Float32Array(cells);
  const coarse = new Float32Array(tiles);
  for (let i = 0; i < cells; i++) {
    grid[i] = (luma[i] - mean) / deviation;
    coarse[Math.floor(i / (4 * side)) * small + Math.floor((i % side) / 4)] +=
      grid[i] / 16;
  }
  return {
    quality,
    mean,
    deviation,
    aspect: width / height,
    color,
    grid,
    coarse,
  };
}

function aligned(a, b, dx, dy) {
  let error = 0,
    changed = 0;
  const count = (side - Math.abs(dx)) * (side - Math.abs(dy));
  const maxError = count * 0.135;
  for (let y = Math.max(0, -dy); y < side - Math.max(0, dy); y++) {
    for (let x = Math.max(0, -dx); x < side - Math.max(0, dx); x++) {
      const i = y * side + x;
      const delta = a.grid[i] - b.grid[i + dy * side + dx];
      error += delta * delta;
      if (error > maxError) return false;
      if (Math.abs(delta) > 1.15 && ++changed > count * 0.025) return false;
    }
  }
  return true;
}

// Sample one descriptor on the other's slightly narrower field of view.
// Bilinear interpolation handles fractional pixel shifts of the 24x24 grid.
function cropped(a, b, zoom, dx, dy, limit) {
  let residual = 0,
    outliers = 0;
  const center = (side - 1) / 2;
  for (let y = 1; y < side - 1; y++) {
    const py = center + (y - center) * zoom + dy;
    const iy = Math.floor(py),
      fy = py - iy;
    for (let x = 1; x < side - 1; x++) {
      const px = center + (x - center) * zoom + dx;
      const ix = Math.floor(px),
        fx = px - ix;
      const i = iy * side + ix;
      const top = a.grid[i] * (1 - fx) + a.grid[i + 1] * fx;
      const bottom = a.grid[i + side] * (1 - fx) + a.grid[i + side + 1] * fx;
      const delta = top * (1 - fy) + bottom * fy - b.grid[y * side + x];
      residual += delta * delta;
      if (residual > limit * (side - 2) ** 2) return false;
      if (Math.abs(delta) > 1 && ++outliers > 9) return false;
    }
  }
  return true;
}

export function similar(a, b) {
  if (
    !a ||
    !b ||
    Math.abs(a.aspect - b.aspect) > 0.09 * Math.max(a.aspect, b.aspect) ||
    Math.abs(a.mean - b.mean) > 64 ||
    Math.min(a.deviation, b.deviation) <
      0.6 * Math.max(a.deviation, b.deviation)
  )
    return false;
  // Early rejection is important for archives with thousands of distinct shots.
  let difference = 0,
    color = 0;
  for (let i = 0; i < tiles; i++) {
    difference += (a.coarse[i] - b.coarse[i]) ** 2;
    if (difference > tiles * 0.115) return false;
    const c =
      (a.color[i] - b.color[i]) ** 2 +
      (a.color[i + tiles] - b.color[i + tiles]) ** 2;
    if (c > 1050) return false;
    color += c;
  }
  if (color > tiles * 80) return false;
  if (aligned(a, b, 0, 0)) return true;
  // Allow a slight camera movement without accepting a different composition.
  for (let y = -1; y <= 1; y++)
    for (let x = -1; x <= 1; x++) {
      if ((x || y) && aligned(a, b, x, y)) return true;
    }
  // Fine, repetitive details (e.g. rows of breakers) are sensitive to
  // interpolation. Only allow extra error if layout and color agree.
  const limit = difference < tiles * 0.05 && color < tiles * 14 ? 0.145 : 0.103;
  for (const zoom of [0.96, 0.92]) {
    for (const dx of [0, -0.4, 0.4])
      for (const dy of [0, -0.4, 0.4]) {
        if (
          cropped(a, b, zoom, dx, dy, limit) ||
          cropped(b, a, zoom, dx, dy, limit)
        )
          return true;
      }
  }
  return false;
}
