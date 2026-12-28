// Where a road really is in the photo. The map gives a centre line that can be metres off and rarely a
// width; the photo shows the asphalt itself. For a piece of road we take the typical (median) colour at
// every distance from the line, so cars and shadows of single trees drop out, and look for the grey strip.
// Pure functions, no three.js.

const REACH = 14;      // m to each side
const STEP = 0.25;     // m between lateral samples
const KEEP = 14;       // candidates per stretch
const median = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; };

/** Points every `step` metres along a line, with the unit direction there. */
export function walk(line, step) {
  const out = [];
  let left = step / 2;
  for (let i = 1; i < line.length; i++) {
    const [ax, az] = line[i - 1], dx = line[i][0] - ax, dz = line[i][1] - az, len = Math.hypot(dx, dz);
    if (!len) continue;
    for (; left < len; left += step) out.push({ x: ax + (dx * left) / len, z: az + (dz * left) / len, dx: dx / len, dz: dz / len });
    left -= len;
  }
  return out;
}

/**
 * Places where the road may be, best first (up to KEEP); [] when nothing looks like a road.
 * @param {Array<{x,z,dx,dz}>} points  a stretch of the road (see walk)
 * @param {(x, z) => [r, g, b] | null} photo
 * @param {number} expected            width the kind of road suggests, m
 * @param {number} [least]             narrowest acceptable share of it
 * @returns {Array<{offset, width, ridge, score}>}  offset to the right of the line's direction, m; ridge: offset
 *   of the painted centre line if the photo shows one, else null
 */
export function roadCandidates(points, photo, expected, least = 0.6) {
  const n = Math.round(REACH / STEP), prof = [];
  for (let k = -n; k <= n; k++) {
    const t = k * STEP, r = [], g = [], b = [];
    for (const p of points) {
      const c = photo(p.x - p.dz * t, p.z + p.dx * t);
      if (c) { r.push(c[0]); g.push(c[1]); b.push(c[2]); }
    }
    if (r.length < points.length * 0.8 || r.length < 8) return [];
    prof.push([median(r), median(g), median(b)]);
  }
  const light = prof.map((c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]);
  const green = prof.map((c) => c[1] - (c[0] + c[2]) / 2);
  // Edge strength: how much the colour changes across +-0.75 m.
  const edge = prof.map((_, i) => {
    const a = prof[Math.max(0, i - 3)], c = prof[Math.min(prof.length - 1, i + 3)];
    return Math.abs(c[0] - a[0]) + Math.abs(c[1] - a[1]) + Math.abs(c[2] - a[2]);
  });
  const found = [];
  for (let i = 0; i < prof.length; i++) {
    for (let j = i + Math.round((expected * least) / STEP); j < prof.length && (j - i) * STEP <= expected * 1.7; j++) {
      const width = (j - i) * STEP, offset = ((i + j) / 2 - n) * STEP, weak = Math.min(edge[i], edge[j]);
      if (Math.abs(offset) > 5 || weak <= 25) continue;
      let s = 0, s2 = 0, gr = 0, m = 0;
      for (let k = i + 3; k <= j - 3; k++) { s += light[k]; s2 += light[k] ** 2; gr += green[k]; m++; }
      if (m < 4) continue;
      const mean = s / m, dev = Math.sqrt(Math.max(0, s2 / m - mean * mean)), veg = gr / m;
      if (mean < 45 || veg > 9) continue; // shadow or grass, not a road surface
      const score = Math.min(weak, 90) + 0.3 * Math.min(90, Math.max(edge[i], edge[j])) - 1.5 * dev - 4 * Math.abs(offset) - 45 * Math.abs(Math.log(width / expected));
      if (score > 5) found.push({ offset, width, score });
    }
  }
  const out = [];
  for (const f of found.sort((a, b) => b.score - a.score)) {
    if (out.length >= KEEP) break;
    if (out.some((o) => Math.abs(o.offset - f.offset) < 0.6 && Math.abs(o.width - f.width) < 1.2)) continue;
    // A bright thread near the middle is the painted centre line.
    let best = 4;
    f.ridge = null;
    for (let k = n + Math.round((f.offset - f.width * 0.2) / STEP); k <= n + (f.offset + f.width * 0.2) / STEP; k++) {
      const at = (k - n) * STEP, h = light[k] - Math.max(light[Math.max(0, k - 4)], light[Math.min(light.length - 1, k + 4)]) - 2.5 * Math.abs(at - f.offset);
      if (h > best) { best = h; f.ridge = at; }
    }
    out.push(f);
  }
  return out;
}

/**
 * One candidate for every stretch in a row, so that the edges run on smoothly: a road doesn't jump sideways,
 * though parked cars or a median strip may make another place look better in a single stretch.
 */
export function chooseChain(stretches) {
  const JUMP = 14, best = []; // cost of moving an edge by a metre
  let prev = null;
  stretches.forEach((list, k) => {
    if (!list?.length) { best.push(null); return; } // a gap: compare across it
    const row = list.map((c) => {
      let from = -1, top = 0;
      if (prev !== null) {
        top = -Infinity;
        best[prev].forEach((p, i) => {
          const jump = Math.abs(p.c.offset - c.offset - (p.c.width - c.width) / 2) + Math.abs(p.c.offset - c.offset + (p.c.width - c.width) / 2);
          const v = p.total - JUMP * Math.min(jump, 8);
          if (v > top) { top = v; from = i; }
        });
      }
      return { c, total: top + c.score, from, back: prev };
    });
    best.push(row);
    prev = k;
  });
  const out = stretches.map(() => null);
  if (prev === null) return out;
  let k = prev, i = best[k].reduce((b, r, j) => (r.total > best[k][b].total ? j : b), 0);
  while (k !== null) { const r = best[k][i]; out[k] = r.c; k = r.back; i = r.from; }
  return out;
}
