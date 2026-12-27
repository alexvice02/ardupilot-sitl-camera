// What to load around the drone as it flies: OpenStreetMap cells (0.05° x 0.05°), made-up world chunks
// (2 x 2 km) and elevation tiles. No three.js and no fetch here: loaders are passed in, so this is
// testable in Node with fakes.

import { geoToNed, nedToGeo } from './frames.js';
import { CHUNK_SIZE } from './layout.js';
import { lonLatToPixel, DEM_ZOOM } from './terrain.js';

export const CELL_DEG = 0.05; // must match src/osm.js

/** Map cell (i, j) as a lat/lon box. */
export const osmCellBox = (i, j) => ({ i, j, key: `osm:${i}:${j}`, south: i * CELL_DEG, north: (i + 1) * CELL_DEG, west: j * CELL_DEG, east: (j + 1) * CELL_DEG });

/** Cells whose box comes within `radius` metres (as a square) of the point. */
export function osmCellsAround(lat, lon, radius) {
  const dlat = radius / 111_320, dlon = radius / (111_320 * Math.cos((lat * Math.PI) / 180));
  const cells = [];
  for (let i = Math.floor((lat - dlat) / CELL_DEG); i <= Math.floor((lat + dlat) / CELL_DEG); i++) {
    for (let j = Math.floor((lon - dlon) / CELL_DEG); j <= Math.floor((lon + dlon) / CELL_DEG); j++) cells.push(osmCellBox(i, j));
  }
  return cells;
}

/** Scene rectangle (x = East, z = South) of a cell, slightly padded; used to bound tree scattering. */
export function cellBoundsXZ(cell, origin) {
  const corners = [[cell.south, cell.west], [cell.south, cell.east], [cell.north, cell.west], [cell.north, cell.east]]
    .map(([lat, lon]) => geoToNed(origin, lat, lon));
  const xs = corners.map((c) => c[1]), zs = corners.map((c) => -c[0]);
  return { x0: Math.min(...xs) - 1, x1: Math.max(...xs) + 1, z0: Math.min(...zs) - 1, z1: Math.max(...zs) + 1 };
}

/** Made-up world chunks around scene point (x, z), except the four around Home (the base layout). */
export function genChunksAround(x, z, radius, size = CHUNK_SIZE) {
  const out = [];
  for (let ci = Math.floor((x - radius) / size); ci <= Math.floor((x + radius) / size); ci++) {
    for (let cj = Math.floor((z - radius) / size); cj <= Math.floor((z + radius) / size); cj++) {
      if ((ci === -1 || ci === 0) && (cj === -1 || cj === 0)) continue;
      out.push({ ci, cj, key: `gen:${ci}:${cj}` });
    }
  }
  return out;
}

/** Distance from scene point to a chunk/cell centre. */
const dist = (x, z, cx, cz) => Math.hypot(x - cx, z - cz);

/**
 * Keeps the set of loaded pieces around the drone up to date.
 *   pieces(x, z) -> [{key, ...}] wanted within the load radius
 *   centre(piece) -> [x, z] scene position of its centre (for unloading)
 *   load(piece) -> Promise<payload>   (or a payload directly)
 *   onAdd(piece, payload), onRemove(key)
 */
export class Streamer {
  constructor({ pieces, centre, load, onAdd, onRemove, unloadRadius = 4500, concurrency = 2, retryMs = 30_000, now = () => Date.now() }) {
    Object.assign(this, { pieces, centre, load, onAdd, onRemove, unloadRadius, concurrency, retryMs, now });
    this.state = new Map(); // key -> { piece, status: 'queued'|'loading'|'loaded'|'failed', at }
    this.active = 0;
    this.enabled = true;
    this.pos = [0, 0];
  }

  get loadedKeys() { return [...this.state].filter(([, s]) => s.status === 'loaded').map(([k]) => k); }

  update(x, z) {
    if (!this.enabled) return;
    this.pos = [x, z];
    const t = this.now();
    // Nearest first, so what is under the drone appears before the horizon.
    const wanted = this.pieces(x, z).map((p) => ({ p, d: dist(x, z, ...this.centre(p)) })).sort((a, b) => a.d - b.d);
    for (const { p } of wanted) {
      const s = this.state.get(p.key);
      if (!s || (s.status === 'failed' && t - s.at > this.retryMs)) this.state.set(p.key, { piece: p, status: 'queued', at: t });
    }
    for (const [key, s] of this.state) {
      if (s.status === 'loaded' && dist(x, z, ...this.centre(s.piece)) > this.unloadRadius) {
        this.state.delete(key);
        this.onRemove(key);
      } else if (s.status === 'queued' && dist(x, z, ...this.centre(s.piece)) > this.unloadRadius) {
        this.state.delete(key); // flew away before it was loaded
      }
    }
    this._pump();
  }

  _pump() {
    while (this.active < this.concurrency) {
      const next = [...this.state.values()].filter((s) => s.status === 'queued')
        .sort((a, b) => dist(...this.pos, ...this.centre(a.piece)) - dist(...this.pos, ...this.centre(b.piece)))[0];
      if (!next) return;
      next.status = 'loading';
      this.active++;
      let started;
      try { started = Promise.resolve(this.load(next.piece)); } catch (e) { started = Promise.reject(e); }
      started.then(
        (payload) => {
          if (this.state.get(next.piece.key) !== next || !this.enabled) return; // unloaded or disabled meanwhile
          next.status = 'loaded';
          this.onAdd(next.piece, payload);
        },
        () => { next.status = 'failed'; next.at = this.now(); },
      ).finally(() => { this.active--; this._pump(); });
    }
  }

  /** Stop and drop everything (e.g. the generated world once real map data works). */
  clear() {
    this.enabled = false;
    for (const [key, s] of this.state) if (s.status === 'loaded') this.onRemove(key);
    this.state.clear();
  }
}

/** OSM cell streamer factory: scene position -> cells around it (needs the origin to place them). */
export function osmPieces(origin, radius = 2500) {
  return {
    pieces: (x, z) => { const [lat, lon] = nedToGeo(origin, -z, x); return osmCellsAround(lat, lon, radius); },
    centre: (c) => { const [n, e] = geoToNed(origin, (c.south + c.north) / 2, (c.west + c.east) / 2); return [e, -n]; },
  };
}

/** Made-up world chunk streamer factory. */
export function genPieces(radius = 2500, size = CHUNK_SIZE) {
  return {
    pieces: (x, z) => genChunksAround(x, z, radius, size),
    centre: (c) => [(c.ci + 0.5) * size, (c.cj + 0.5) * size],
  };
}

/**
 * Elevation tiles around the drone, kept in the Map a DemSampler reads from.
 * ensure() returns true when new tiles arrived (the ground should be rebuilt).
 */
export class DemStream {
  /** @param {object} o  loadTile(z, x, y); or needed(lat, lon, radius) -> keys with loadKey(key) for other tilings */
  constructor({ tiles, loadTile, z = DEM_ZOOM, maxTiles = 64, needed = null, loadKey = null }) {
    Object.assign(this, { tiles, z, maxTiles });
    this.loadKey = loadKey ?? ((k) => loadTile(z, ...k.split('/').map(Number)));
    if (needed) this.needed = needed;
    this.inflight = new Map();
    this.failedAt = new Map();
  }

  needed(lat, lon, radius) {
    const dlat = radius / 111_320, dlon = radius / (111_320 * Math.cos((lat * Math.PI) / 180));
    const [x0, y1] = lonLatToPixel(lat - dlat, lon - dlon, this.z).map((v) => Math.floor(v / 256));
    const [x1, y0] = lonLatToPixel(lat + dlat, lon + dlon, this.z).map((v) => Math.floor(v / 256));
    const out = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(`${x}/${y}`);
    return out;
  }

  async ensure(lat, lon, radius = 3000) {
    const keys = this.needed(lat, lon, radius);
    const now = Date.now();
    const missing = keys.filter((k) => !this.tiles.has(k) && !(now - (this.failedAt.get(k) ?? -1e9) < 30_000));
    const results = await Promise.all(missing.map((k) => {
      if (!this.inflight.has(k)) {
        this.inflight.set(k, Promise.resolve(this.loadKey(k))
          .then((h) => { this.tiles.set(k, h); return true; }, () => { this.failedAt.set(k, Date.now()); return false; })
          .finally(() => this.inflight.delete(k)));
      }
      return this.inflight.get(k);
    }));
    // Forget far tiles on long flights (the server still has them on disk).
    if (this.tiles.size > this.maxTiles) {
      const keep = new Set(keys);
      for (const k of this.tiles.keys()) { if (this.tiles.size <= this.maxTiles) break; if (!keep.has(k)) this.tiles.delete(k); }
    }
    return results.some(Boolean);
  }
}
