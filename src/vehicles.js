// Vehicles seen in the aerial photos, found by a small local model and kept on disk.
//   GET /api/vehicles/{x}/{y}   x/y: tile at zoom 17 -> [{u, v, a, length, width, score, rgb}]
//       u, v  position inside the tile, 0..1 (east, south);  a  axis, radians from east towards south
// A place is analysed once; the answer stays valid for as long as its photos stay the same.

import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DEFAULT_CACHE_DIR, writeFileAtomic } from './tiles.js';

export const VEHICLE_ZOOM = 17;
const PHOTO_ZOOM = 18;
const VERSION = 1; // raise it when the model or the search changes: old answers are then recomputed

/** Runs src/vehicles-worker.js, started at the first question. */
export class Detector {
  constructor() { this.waiting = new Map(); this.nextId = 0; this.worker = null; this.broken = null; }

  find(tiles, mpp) {
    if (this.broken) return Promise.reject(this.broken);
    this.worker ??= this._start();
    return new Promise((resolve, reject) => {
      this.waiting.set(++this.nextId, { resolve, reject });
      this.worker.postMessage({ id: this.nextId, tiles, mpp });
    });
  }

  _start() {
    const w = new Worker(new URL('./vehicles-worker.js', import.meta.url));
    w.unref();
    w.on('message', ({ id, vehicles, error }) => {
      const q = this.waiting.get(id);
      this.waiting.delete(id);
      if (error) q.reject(new Error(error)); else q.resolve(vehicles);
    });
    const fail = (e) => { // the model or its library does not load here: do without vehicles
      this.broken ??= e;
      for (const q of this.waiting.values()) q.reject(this.broken);
      this.waiting.clear();
    };
    w.on('error', fail);
    w.on('exit', (code) => fail(new Error(`the vehicle search stopped (${code})`)));
    return w;
  }

  stop() { return this.worker?.terminate(); }
}

export class Vehicles {
  /** @param {{imagery: import('./imagery.js').ImageryTiles, detector?: {find: Function}, cacheDir?: string, log?: Function}} o */
  constructor({ imagery, detector = new Detector(), cacheDir = DEFAULT_CACHE_DIR, log = () => {} }) {
    Object.assign(this, { imagery, detector, cacheDir, log });
    this.inflight = new Map();
    this.stats = { cached: 0, analysed: 0, failures: 0, vehicles: 0, lastMs: null };
    this.complained = false;
  }

  get(x, y) {
    const key = `${x}/${y}`;
    if (!this.inflight.has(key)) this.inflight.set(key, this._get(x, y).finally(() => this.inflight.delete(key)));
    return this.inflight.get(key);
  }

  async _get(x, y) {
    const file = path.join(this.cacheDir, 'vehicles', String(x), `${y}.json`);
    let old = null;
    try { old = JSON.parse(await readFile(file, 'utf8')); } catch { /* not analysed yet */ }
    let tiles;
    try {
      tiles = await this._photos(x, y);
    } catch (e) {
      if (old?.version === VERSION) { this.stats.cached++; return old.vehicles; } // offline
      throw e;
    }
    const hash = createHash('sha1');
    for (const t of tiles) hash.update(t ? createHash('sha1').update(t).digest() : 'none');
    const photos = hash.digest('hex');
    if (old?.version === VERSION && old.photos === photos) { this.stats.cached++; return old.vehicles; }

    const t0 = performance.now(), lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / 2 ** VEHICLE_ZOOM)));
    const middle = [5, 6, 9, 10].some((i) => tiles[i]);
    const vehicles = middle ? await this.detector.find(tiles, (156543.034 * Math.cos(lat)) / 2 ** PHOTO_ZOOM) : [];
    this.stats.analysed++;
    this.stats.vehicles += vehicles.length;
    this.stats.lastMs = Math.round(performance.now() - t0);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, JSON.stringify({ version: VERSION, photos, vehicles }));
    return vehicles;
  }

  /** The tile as 2 x 2 photos of the next zoom, with a ring of neighbours around: 4 x 4, row by row. */
  _photos(x, y) {
    const n = 2 ** PHOTO_ZOOM, want = [];
    for (let j = -1; j <= 2; j++) for (let i = -1; i <= 2; i++) want.push({ z: PHOTO_ZOOM, x: (2 * x + i + n) % n, y: 2 * y + j });
    return Promise.all(want.map((t) => (t.y < 0 || t.y >= n ? null : this.imagery.get(t))));
  }

  async handle(req, res, pathname) {
    const m = /^\/api\/vehicles\/(\d{1,6})\/(\d{1,6})$/.exec(pathname);
    if (!m || m[1] >= 2 ** VEHICLE_ZOOM || m[2] >= 2 ** VEHICLE_ZOOM) return res.writeHead(400).end('bad tile');
    try {
      const body = JSON.stringify(await this.get(Number(m[1]), Number(m[2])));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(body);
    } catch (e) {
      this.stats.failures++;
      if (!this.complained) { this.complained = true; this.log(`vehicles: ${e.message}`); }
      res.writeHead(502).end('vehicles unavailable');
    }
  }
}

