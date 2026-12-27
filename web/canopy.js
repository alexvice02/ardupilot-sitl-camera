// Finds tree crowns in an aerial photo tile and turns them into single trees. Pure code, runs in Node too.
//
// In a photo from above a crown is dark green (or olive) and rough; grass is brighter and smooth; the
// shadow of a building is dark but hardly coloured. That is all this looks at, so it can mistake dark
// bushes for trees and miss bare ones, but it puts trees where they really stand far better than nothing.

export const CANOPY_ZOOM = 17;              // 0.6-1 m per pixel: a crown is several pixels wide, few tiles to load
const MIN_RADIUS = 1.9, MAX_RADIUS = 4.5;   // m
const clamp01 = (v) => Math.max(0, Math.min(1, v));

/** Mean over a (2r+1)-pixel square, edges clamped. */
function boxBlur(src, n, r) {
  const tmp = new Float32Array(n * n), out = new Float32Array(n * n), k = 1 / (2 * r + 1);
  const at = (i) => (i < 0 ? 0 : i >= n ? n - 1 : i);
  for (const [from, to, step, line] of [[src, tmp, 1, n], [tmp, out, n, 1]]) {
    for (let l = 0; l < n; l++) {
      const o = l * line;
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += from[o + at(i) * step];
      for (let i = 0; i < n; i++) {
        to[o + i * step] = sum * k;
        sum += from[o + at(i + r + 1) * step] - from[o + at(i - r) * step];
      }
    }
  }
  return out;
}

/** 1 where a pixel looks like a tree crown. @param {Uint8ClampedArray} rgba n x n @param {number} mpp metres per pixel */
export function canopyMask(rgba, n, mpp) {
  const N = n * n, lum = new Float32Array(N), green = new Float32Array(N), sq = new Float32Array(N), blue = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    lum[i] = 0.3 * r + 0.59 * g + 0.11 * b;
    sq[i] = lum[i] * lum[i];
    blue[i] = Math.min(2, (b + 2) / (g + 2));
    green[i] = (2 * g - r - b) / (r + g + b + 30);
  }
  const small = Math.max(1, Math.round(0.8 / mpp)), wide = Math.max(1, Math.round(2.4 / mpp));
  const l = boxBlur(lum, n, small), g = boxBlur(green, n, small), bl = boxBlur(blue, n, wide), m = boxBlur(lum, n, wide), m2 = boxBlur(sq, n, wide);
  const mask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const rough = Math.sqrt(Math.max(0, m2[i] - m[i] * m[i])) / (m[i] + 10); // contrast, relative to brightness
    const score = clamp01((g[i] - 0.02) / 0.08) * clamp01((112 - l[i]) / 40) * clamp01((rough - 0.05) / 0.09) * clamp01((l[i] - 16) / 12)
      * clamp01((0.92 - bl[i]) / 0.12); // shadows are lit by the sky: bluish
    mask[i] = score > 0.22 ? 1 : 0;
  }
  return mask;
}

/**
 * Trees in one tile.
 * @param {(x: number, y: number) => number} rnd  0..1, the same every time for a pixel
 * @returns {Array<{ px, py, radius, rgb: [number, number, number] }>}  pixels; radius in metres; mean colour 0..255
 */
export function findTrees(rgba, n, mpp, rnd) {
  const mask = canopyMask(rgba, n, mpp);
  // Distance to the crown's edge (chamfer), in pixels; the tile's border doesn't count as an edge.
  const D = Math.SQRT2, dist = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) dist[i] = mask[i] ? 1e3 : 0;
  const relax = (i, x, y, dx, dy, w) => { const a = x + dx, b = y + dy; if (a >= 0 && a < n && b >= 0 && b < n) dist[i] = Math.min(dist[i], dist[b * n + a] + w); };
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const i = y * n + x; relax(i, x, y, -1, 0, 1); relax(i, x, y, 0, -1, 1); relax(i, x, y, -1, -1, D); relax(i, x, y, 1, -1, D); }
  for (let y = n - 1; y >= 0; y--) for (let x = n - 1; x >= 0; x--) { const i = y * n + x; relax(i, x, y, 1, 0, 1); relax(i, x, y, 0, 1, 1); relax(i, x, y, 1, 1, D); relax(i, x, y, -1, 1, D); }

  // Biggest crowns first; inside a wood, where everything is far from an edge, sizes vary at random.
  const seeds = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const r = dist[y * n + x] * mpp;
      if (r < MIN_RADIUS * 0.85) continue; // thin strips: verges, edges of shadows
      const q = rnd(x, y);
      seeds.push({ x, y, radius: Math.max(MIN_RADIUS, Math.min(r * 1.1, MAX_RADIUS * (0.65 + 0.35 * q))), q });
    }
  }
  seeds.sort((a, b) => b.radius - a.radius || a.q - b.q);
  const cell = Math.ceil((2 * MAX_RADIUS) / mpp), cols = Math.ceil(n / cell), grid = Array.from({ length: cols * cols }, () => []), trees = [];
  for (const s of seeds) {
    const cx = Math.floor(s.x / cell), cy = Math.floor(s.y / cell);
    let free = true;
    for (let j = Math.max(0, cy - 1); j <= Math.min(cols - 1, cy + 1) && free; j++) {
      for (let i = Math.max(0, cx - 1); i <= Math.min(cols - 1, cx + 1) && free; i++) {
        for (const t of grid[j * cols + i]) if (Math.hypot(t.px - s.x, t.py - s.y) * mpp < 0.9 * (t.radius + s.radius)) { free = false; break; }
      }
    }
    if (!free) continue;
    const t = { px: s.x, py: s.y, radius: s.radius, rgb: crownColour(rgba, n, s.x, s.y, Math.max(1, Math.round((s.radius * 0.7) / mpp))) };
    grid[cy * cols + cx].push(t);
    trees.push(t);
  }
  return trees;
}

function crownColour(rgba, n, x, y, r) {
  const sum = [0, 0, 0];
  let k = 0;
  for (let b = Math.max(0, y - r); b <= Math.min(n - 1, y + r); b++) {
    for (let a = Math.max(0, x - r); a <= Math.min(n - 1, x + r); a++) { for (let c = 0; c < 3; c++) sum[c] += rgba[(b * n + a) * 4 + c]; k++; }
  }
  return sum.map((v) => v / k);
}
