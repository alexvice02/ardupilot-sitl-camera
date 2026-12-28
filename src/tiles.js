// Elevation tiles with a disk cache.
//
// Source: AWS Terrain Tiles ("Terrarium" PNG encoding), open data, no key needed.
//   https://registry.opendata.aws/terrain-tiles/   attribution: see README.
// Height in metres = R * 256 + G + B / 256 - 32768.
//
// The page asks GET /tiles/dem/{z}/{x}/{y}.png. We answer from cache/dem/terrarium/z/x/y.png,
// or download it once and keep it forever (the dataset is static; last changed in 2017).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEM_UPSTREAM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
export const DEFAULT_CACHE_DIR = fileURLToPath(new URL('../cache/', import.meta.url));
const MAX_ZOOM = 15;

/** Write to a temp name, then rename: a crash never leaves half a file in the cache. */
export async function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}

/** Parse "/tiles/dem/13/7490/4957.png" -> {z, x, y}, or null if malformed/out of range. */
export function parseTilePath(p) {
  const m = /^\/tiles\/dem\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/.exec(p);
  if (!m) return null;
  const [z, x, y] = m.slice(1).map(Number);
  if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z) return null;
  return { z, x, y };
}

export class DemTiles {
  /**
   * @param {object} [o]
   * @param {string} [o.cacheDir]
   * @param {string} [o.upstream]   base URL; tests point it at a local fake
   * @param {(s: string) => void} [o.log]
   */
  constructor({ cacheDir = DEFAULT_CACHE_DIR, upstream = DEM_UPSTREAM, log = () => {} } = {}) {
    Object.assign(this, { cacheDir, upstream, log });
    this.inflight = new Map();   // "z/x/y" -> Promise<Buffer>
    this.stats = { hits: 0, downloads: 0, failures: 0 };
  }

  file({ z, x, y }) { return path.join(this.cacheDir, 'dem', 'terrarium', String(z), String(x), `${y}.png`); }

  /** PNG bytes of a tile: from disk, else downloaded (once, even if asked for many times at once). */
  async get(t) {
    const key = `${t.z}/${t.x}/${t.y}`;
    try {
      const buf = await readFile(this.file(t));
      this.stats.hits++;
      return buf;
    } catch { /* not cached yet */ }
    if (!this.inflight.has(key)) {
      this.inflight.set(key, this._download(t).finally(() => this.inflight.delete(key)));
    }
    return this.inflight.get(key);
  }

  async _download(t) {
    const url = `${this.upstream}/${t.z}/${t.x}/${t.y}.png`;
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': 'ardupilot-sitl-camera (local SITL visualisation)' }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      this.stats.failures++;
      throw new Error(`elevation tile ${t.z}/${t.x}/${t.y}: ${e.message}`);
    }
    if (!res.ok) {
      this.stats.failures++;
      throw new Error(`elevation tile ${t.z}/${t.x}/${t.y}: HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.readUInt32BE(0) !== 0x89504e47) { // "\x89PNG"
      this.stats.failures++;
      throw new Error(`elevation tile ${t.z}/${t.x}/${t.y}: not a PNG`);
    }
    const file = this.file(t);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, buf);
    this.stats.downloads++;
    this.log(`terrain: downloaded tile ${t.z}/${t.x}/${t.y} (${(buf.length / 1024).toFixed(0)} KB)`);
    return buf;
  }

  /** HTTP handler for /tiles/dem/... */
  async handle(req, res, pathname) {
    const t = parseTilePath(pathname);
    if (!t) return res.writeHead(400).end('bad tile');
    try {
      const buf = await this.get(t);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      res.end(buf);
    } catch (e) {
      this.log(`terrain: ${e.message}`);
      res.writeHead(502).end('tile unavailable');
    }
  }
}
