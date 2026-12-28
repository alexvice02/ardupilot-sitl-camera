// Ground heights exactly as SITL has them.
//
// SITL's ground is a grid with a node every 100 m (AP_Terrain) that Mission Planner fills from the SRTM1
// files of terrain.ardupilot.org. We download the same files and compute the same nodes, so the drone
// lands on the drawn ground. Checked against SITL's own terrain/*.DAT files: over 95% of 21,504 nodes are
// identical, the rest differ by 1 m.
//
// The page asks GET /api/ground/{lat}/{lon}/{gx}/{gy}: block (gx, gy) of the 1-degree square whose
// south-west corner is lat/lon; the answer is 28 x 32 int16 (little-endian) heights in metres, 404 if
// there is no data (sea, beyond 60 degrees).

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { DEFAULT_CACHE_DIR, writeFileAtomic } from './tiles.js';
import { blockNode, BLOCK_X, BLOCK_Y } from '../web/ap-grid.js';

export const AP_UPSTREAM = 'https://terrain.ardupilot.org/SRTM1';
const KEEP_IN_MEMORY = 4; // squares, 26 MB each

export const squareName = (lat, lon) => `${lat < 0 ? 'S' : 'N'}${String(Math.abs(lat)).padStart(2, '0')}${lon < 0 ? 'W' : 'E'}${String(Math.abs(lon)).padStart(3, '0')}`;

/** Contents of the first file in a zip archive. */
export async function unzipFirst(zip) {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('not a zip file');
  const dir = zip.readUInt32LE(end + 16);
  const method = zip.readUInt16LE(dir + 10), size = zip.readUInt32LE(dir + 20), at = zip.readUInt32LE(dir + 42);
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const data = zip.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return promisify(inflateRaw)(data);
  throw new Error(`zip method ${method} not supported`);
}

/** Bilinear height from a .hgt square (big-endian int16, rows from the north). */
export function hgtHeight(hgt, lat0, lon0, lat, lon) {
  const n = Math.sqrt(hgt.length / 2);
  const y = (lat0 + 1 - lat) * (n - 1), x = (lon - lon0) * (n - 1);
  const i = Math.floor(y), j = Math.floor(x), v = y - i, u = x - j;
  const at = (r, c) => hgt.readInt16BE(2 * (Math.max(0, Math.min(r, n - 1)) * n + Math.max(0, Math.min(c, n - 1))));
  return (at(i, j) * (1 - u) + at(i, j + 1) * u) * (1 - v) + (at(i + 1, j) * (1 - u) + at(i + 1, j + 1) * u) * v;
}

export class ApTerrain {
  constructor({ cacheDir = DEFAULT_CACHE_DIR, upstream = AP_UPSTREAM, log = () => {} } = {}) {
    Object.assign(this, { cacheDir, upstream, log });
    this.squares = new Map(); // name -> Promise<Buffer | null>
    this.stats = { blocks: 0, downloads: 0, failures: 0 };
  }

  /** The .hgt square, or null if the server has none. */
  square(lat, lon) {
    const name = squareName(lat, lon);
    let p = this.squares.get(name);
    if (!p) {
      p = this._load(name);
      p.catch(() => this.squares.delete(name)); // try again next time
    }
    this.squares.delete(name);
    this.squares.set(name, p); // most recently used last
    if (this.squares.size > KEEP_IN_MEMORY) this.squares.delete(this.squares.keys().next().value);
    return p;
  }

  async _load(name) {
    const file = path.join(this.cacheDir, 'dem', 'srtm1', `${name}.hgt.zip`);
    let zip = null, fresh = false;
    try { zip = await readFile(file); } catch { /* not cached yet */ }
    if (!zip) {
      this.log(`terrain: downloading ${name} from terrain.ardupilot.org (5-10 MB, once)`);
      try {
        const res = await fetch(`${this.upstream}/${name}.hgt.zip`, { headers: { 'User-Agent': 'ardupilot-sitl-camera (local SITL visualisation)' }, signal: AbortSignal.timeout(90_000) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        zip = Buffer.from(await res.arrayBuffer());
        fresh = true;
      } catch (e) {
        this.stats.failures++;
        throw new Error(`${name}: ${e.message}`);
      }
    }
    const hgt = await unzipFirst(zip);
    if (!Number.isInteger(Math.sqrt(hgt.length / 2))) throw new Error(`${name}: unexpected size ${hgt.length}`);
    if (fresh) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, zip);
      this.stats.downloads++;
    }
    return hgt;
  }

  /** Heights of one block, int16 little-endian, [north index][east index]; null if there is no data. */
  async block(lat, lon, gx, gy) {
    const hgt = await this.square(lat, lon);
    if (!hgt) return null;
    const out = Buffer.alloc(BLOCK_X * BLOCK_Y * 2);
    for (let i = 0; i < BLOCK_X; i++) {
      for (let j = 0; j < BLOCK_Y; j++) {
        // Mission Planner drops the fraction.
        out.writeInt16LE(Math.trunc(hgtHeight(hgt, lat, lon, ...blockNode(lat, lon, gx, gy, i, j))), 2 * (i * BLOCK_Y + j));
      }
    }
    this.stats.blocks++;
    return out;
  }

  async handle(req, res, pathname) {
    const m = /^\/api\/ground\/(-?\d{1,2})\/(-?\d{1,3})\/(\d{1,3})\/(\d{1,3})$/.exec(pathname);
    if (!m) return res.writeHead(400).end('bad block');
    const [lat, lon, gx, gy] = m.slice(1).map(Number);
    if (lat < -90 || lat > 89 || lon < -180 || lon > 179) return res.writeHead(400).end('bad block');
    try {
      const buf = await this.block(lat, lon, gx, gy);
      if (!buf) return res.writeHead(404).end('no data');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'max-age=3600' });
      res.end(buf);
    } catch (e) {
      this.log(`terrain: ${e.message}`);
      res.writeHead(502).end('unavailable');
    }
  }
}
