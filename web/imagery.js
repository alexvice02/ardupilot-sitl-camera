// Which photo tiles to show around the drone. No three.js and no fetch here (testable in Node);
// web/imagery-layer.js puts the tiles into textures and paints them on the ground.
//
// Each level is a window of n x n tiles that follows the drone: fine tiles close by, coarse ones out to
// the fog. A tile (x, y) always lives in texture slot (x mod n, y mod n), so when the window moves only
// the tiles that enter it are loaded; the rest stay where they are.

import { nedToGeo } from './frames.js';
import { lonLatToPixel } from './terrain.js';

// Metres per pixel at latitude 35: z20 0.12, z18 0.49, z16 2.0, z14 7.8. Coarse to fine, 2 zooms apart.
export const LEVELS = [
  { z: 14, n: 6 },
  { z: 16, n: 8 },
  { z: 18, n: 8 },
  { z: 20, n: 8, maxHeight: 150 }, // from higher up a z20 pixel is smaller than a screen pixel
];
const RECENTRE = 0.75; // tiles off centre before the window moves (> 0.5, so hovering on a border doesn't reload)
const RETRY_MS = 30_000;
const mod = (a, n) => ((a % n) + n) % n;

/** Position in tile units at zoom z. */
export const tilePos = (lat, lon, z) => lonLatToPixel(lat, lon, z).map((v) => v / 256);

export class TileWindow {
  constructor({ z, n, maxHeight = Infinity }) {
    Object.assign(this, { z, n, maxHeight });
    this.low = null;                            // lowest tile [x, y] of the window
    this.slots = new Array(n * n).fill(null);   // { x, y, status: queued|loading|ok|absent|failed, at }
  }

  slotIndex(x, y) { return mod(y, this.n) * this.n + mod(x, this.n); }

  /** The slot holding tile (x, y), or null if the tile is outside the window. */
  find(x, y) {
    const s = this.slots[this.slotIndex(x, y)];
    return s && s.x === x && s.y === y ? s : null;
  }

  /** Follow the point (tile units). Returns the slots that now stand for another tile (to be blanked). */
  moveTo(px, py) {
    const want = [px - this.n / 2, py - this.n / 2];
    if (this.low && Math.abs(want[0] - this.low[0]) <= RECENTRE && Math.abs(want[1] - this.low[1]) <= RECENTRE) return [];
    this.low = want.map(Math.round);
    const changed = [];
    for (let y = this.low[1]; y < this.low[1] + this.n; y++) {
      for (let x = this.low[0]; x < this.low[0] + this.n; x++) {
        if (this.find(x, y)) continue;
        const s = { x, y, status: 'queued', at: 0 };
        this.slots[this.slotIndex(x, y)] = s;
        changed.push(s);
      }
    }
    return changed;
  }
}

/**
 * Keeps the windows filled. (web/surface-layer.js uses it for its own square tiles: `locate` then gives
 * the position in tiles, and `pyramid` is off, as its levels don't depend on each other.)
 *   load(z, x, y) -> Promise<image | null>   null: there is no photo of this tile
 *   put(level, sx, sy, image)                show it in slot (sx, sy) of the level's texture
 *   blank(level, sx, sy)                     slot now belongs to a tile that isn't loaded yet
 */
export class ImageryStream {
  constructor({ load, put, blank, levels = LEVELS, locate = tilePos, pyramid = true, concurrency = 4, now = () => Date.now() }) {
    Object.assign(this, { load, put, blank, locate, pyramid, concurrency, now });
    this.windows = levels.map((l) => new TileWindow(l));
    this.active = 0;
    this.height = 0;
    this.centres = [];
  }

  /** @param {number} height metres above the ground */
  update(lat, lon, height) {
    this.height = height;
    this.windows.forEach((w, level) => {
      const c = this.locate(lat, lon, w.z);
      this.centres[level] = c;
      for (const s of w.moveTo(...c)) this.blank(level, mod(s.x, w.n), mod(s.y, w.n));
    });
    this._pump();
  }

  /** Next tile to load: coarse levels first (something everywhere), then nearest to the drone. */
  _next() {
    const t = this.now();
    for (let level = 0; level < this.windows.length; level++) {
      const w = this.windows[level];
      if (this.height > w.maxHeight) continue;
      const [cx, cy] = this.centres[level];
      let best = null, bestD = Infinity;
      for (const s of w.slots) {
        if (s.status !== 'queued' && !(s.status === 'failed' && t - s.at > RETRY_MS)) continue;
        // No photo at the coarser level means none here either: don't spend a request on it.
        const up = this.pyramid ? this.windows[level - 1] : null;
        const parent = up?.find(...[s.x, s.y].map((v) => Math.floor(v / 2 ** (w.z - up.z))));
        if (parent?.status === 'absent') { s.status = 'absent'; continue; }
        if (parent?.status === 'queued' || parent?.status === 'loading') continue; // not known yet
        const d = Math.hypot(s.x + 0.5 - cx, s.y + 0.5 - cy);
        if (d < bestD) { best = s; bestD = d; }
      }
      if (best) return { level, w, s: best };
    }
    return null;
  }

  _pump() {
    while (this.active < this.concurrency) {
      const next = this._next();
      if (!next) return;
      const { level, w, s } = next;
      s.status = 'loading';
      this.active++;
      Promise.resolve(this.load(w.z, s.x, s.y)).then(
        (image) => {
          if (w.find(s.x, s.y) !== s) return image?.close?.(); // the window has moved on
          s.status = image ? 'ok' : 'absent';
          if (image) this.put(level, mod(s.x, w.n), mod(s.y, w.n), image);
        },
        () => { s.status = 'failed'; s.at = this.now(); },
      ).finally(() => { this.active--; this._pump(); });
    }
  }

  counts() {
    const c = { ok: 0, waiting: 0, absent: 0, failed: 0 };
    for (const w of this.windows) for (const s of w.slots) if (s) c[s.status === 'queued' || s.status === 'loading' ? 'waiting' : s.status]++;
    return c;
  }
}

/**
 * Scene x/z -> position in the window (tile units, 0..n), linearised around scene point (x0, z0):
 *   w = offset + [m0 m1; m2 m3] * (x - x0, z - z0)
 * Computed here in double precision: tile numbers at z20 are too large for the GPU's 32-bit floats.
 * Within 2 km of (x0, z0) the error is under half a metre, and it is zero under the drone.
 */
export function windowTransform(origin, x0, z0, win) {
  const at = (x, z) => tilePos(...nedToGeo(origin, -z, x), win.z);
  const [cx, cy] = at(x0, z0), D = 50;
  const [ex, ey] = at(x0 + D, z0), [wx, wy] = at(x0 - D, z0);
  const [sx, sy] = at(x0, z0 + D), [nx, ny] = at(x0, z0 - D);
  return {
    offset: [cx - win.low[0], cy - win.low[1]],
    m: [(ex - wx) / (2 * D), (sx - nx) / (2 * D), (ey - wy) / (2 * D), (sy - ny) / (2 * D)],
    lowSlot: win.low.map((v) => mod(v, win.n)),
  };
}
