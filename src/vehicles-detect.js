// Numbers around the vehicle model (models/vehicles.onnx): photo tiles -> input picture -> boxes.
// Nothing here loads the model, so it is testable without it. ml/README.md tells how it was trained.

export const GSD = 0.25;        // m per input pixel the model was trained for
export const CELL = 0.5;        // m per output cell
export const MIN_SCORE = 0.3;
const MARGIN = 8;               // m of surroundings, so vehicles on the edge are seen whole
const MIN_GAP = 1.6;            // m between centres: closer ones are one vehicle

/** Input size for a square core of `coreM` metres: the surroundings make it a multiple of 16 pixels. */
export const inputSize = (coreM) => Math.ceil((coreM + 2 * MARGIN) / GSD / 16) * 16;

/** Weights of 4 neighbours for bicubic interpolation (as in OpenCV, which prepared the training pictures). */
function cubic(t) {
  const A = -0.75, w0 = ((A * (t + 1) - 5 * A) * (t + 1) + 8 * A) * (t + 1) - 4 * A;
  const w1 = ((A + 2) * t - (A + 3)) * t * t + 1, u = 1 - t, w2 = ((A + 2) * u - (A + 3)) * u * u + 1;
  return [w0, w1, w2, 1 - w0 - w1 - w2];
}

/**
 * Cut a square out of an RGB picture and scale it to n x n.
 * @param {Uint8Array} src  size x size x 3
 * @param {number} from     left/top edge of the square, source pixels
 * @param {number} step     source pixels per output pixel
 * @returns {Float32Array}  3 x n x n, 0..1
 */
export function resample(src, size, from, step, n) {
  const at = [], w = [];
  for (let i = 0; i < n; i++) {
    const p = from + (i + 0.5) * step - 0.5, i0 = Math.floor(p);
    w.push(cubic(p - i0));
    at.push([-1, 0, 1, 2].map((d) => Math.max(0, Math.min(size - 1, i0 + d))));
  }
  const rows = new Float32Array(size * n * 3); // first along x
  for (let y = at[0][0]; y <= at[n - 1][3]; y++) {
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += w[i][k] * src[(y * size + at[i][k]) * 3 + c];
        rows[(y * n + i) * 3 + c] = s;
      }
    }
  }
  const out = new Float32Array(3 * n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let k = 0; k < 4; k++) s += w[j][k] * rows[(at[j][k] * n + i) * 3 + c];
        out[(c * n + j) * n + i] = Math.max(0, Math.min(1, s / 255));
      }
    }
  }
  return out;
}

/**
 * Model output (5 x h x w: score, cos 2a, sin 2a, length, width) -> vehicles in metres from the picture's
 * corner, x to the right and y down; `a` is the axis from x towards y (front and back look the same).
 */
export function decode(maps, h, w, minScore = MIN_SCORE) {
  const s = h * w, logit = Math.log(minScore / (1 - minScore)), peaks = [];
  for (let i = 0; i < h; i++) {
    for (let j = 0; j < w; j++) {
      const v = maps[i * w + j];
      if (v < logit) continue;
      let top = true;
      for (let y = Math.max(0, i - 1); top && y <= Math.min(h - 1, i + 1); y++) {
        for (let x = Math.max(0, j - 1); x <= Math.min(w - 1, j + 1); x++) if (maps[y * w + x] > v) { top = false; break; }
      }
      if (top) peaks.push([v, i * w + j]);
    }
  }
  const out = [];
  for (const [v, k] of peaks.sort((a, b) => b[0] - a[0])) {
    const x = ((k % w) + 0.5) * CELL, y = (Math.floor(k / w) + 0.5) * CELL;
    if (out.some((o) => Math.hypot(o.x - x, o.y - y) < MIN_GAP)) continue;
    out.push({ x, y, a: Math.atan2(maps[2 * s + k], maps[s + k]) / 2, length: 4.5 * Math.exp(maps[3 * s + k]), width: 1.9 * Math.exp(maps[4 * s + k]), score: 1 / (1 + Math.exp(-v)) });
  }
  return out;
}

/**
 * Body colour (0..255), from the middle of the box only: photos smear the road into the edges.
 * A coloured car shows in its most saturated pixels, a plain one in the brighter part (the darker is windows).
 */
export function bodyColour(img, n, v) {
  const px = [], c = Math.cos(v.a), s = Math.sin(v.a);
  for (let u = -0.36; u <= 0.361; u += 0.06) {
    for (let t = -0.2; t <= 0.201; t += 0.1) {
      const x = Math.floor((v.x + u * v.length * c - t * v.width * s) / GSD), y = Math.floor((v.y + u * v.length * s + t * v.width * c) / GSD);
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const k = y * n + x, p = [255 * img[k], 255 * img[n * n + k], 255 * img[2 * n * n + k]];
      px.push({ p, light: 0.3 * p[0] + 0.59 * p[1] + 0.11 * p[2], chroma: Math.max(...p) - Math.min(...p) });
    }
  }
  const mean = (list) => [0, 1, 2].map((i) => Math.round(list.reduce((q, { p }) => q + p[i], 0) / Math.max(1, list.length)));
  const vivid = mean(px.sort((a, b) => b.chroma - a.chroma).slice(0, px.length >> 2)), top = Math.max(...vivid);
  if (top - Math.min(...vivid) > Math.max(32, 0.28 * top)) return vivid;
  return mean(px.sort((a, b) => b.light - a.light).slice(px.length >> 3, px.length >> 1));
}
