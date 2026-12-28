// Aerial/satellite photo tiles with a disk cache.
//
// Sources, tried in order for every tile:
//   act     ACT Government aerial imagery, Canberra only (SITL's default place), down to 7.5 cm/pixel,
//           no key needed. (c) Australian Capital Territory and Aerometrex, CC BY.
//   mapbox  Mapbox Satellite, whole world; needs an access token (mapbox-token.txt or MAPBOX_TOKEN).
//
// The page asks GET /tiles/img/{z}/{x}/{y} and gets an image, 404 "there is no photo here" (it then
// keeps the coarser level), or 502 "try again later". The token never leaves this process except to
// Mapbox, and is never logged.

import { mkdir, readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CACHE_DIR, writeFileAtomic } from './tiles.js';

const HOUR = 3600_000;
export const TOKEN_FILE = fileURLToPath(new URL('../mapbox-token.txt', import.meta.url));
/** Mapbox gives 750k raster tiles a month for free and has no spending cap, so we stop before that. */
export const MAPBOX_MONTHLY_CAP = 700_000;

/** Parse "/tiles/img/18/239698/158415" -> {z, x, y}, or null if malformed/out of range. */
export function parseImagePath(p) {
  const m = /^\/tiles\/img\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})$/.exec(p);
  if (!m) return null;
  const [z, x, y] = m.slice(1).map(Number);
  if (z > 21 || x >= 2 ** z || y >= 2 ** z) return null;
  return { z, x, y };
}

/** Image type by its first bytes, or null if it is not an image we expect. */
export function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Mapbox token from the environment or the file; null if there is none.
 * The file may come from Notepad or `echo ... > file` in PowerShell, i.e. with a BOM or in UTF-16.
 */
export function readMapboxToken({ env = process.env, file = TOKEN_FILE } = {}) {
  let text = env.MAPBOX_TOKEN;
  if (!text) {
    let buf;
    try { buf = readFileSync(file); } catch { return null; }
    text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
  }
  text = text.replace(/^\uFEFF/, '').trim().replace(/^["']|["']$/g, '');
  if (!text) return null;
  if (!/^[ps]k\.[\w.-]+$/.test(text)) throw new Error('the Mapbox token looks wrong: it must start with "pk." and be the only text in mapbox-token.txt');
  return text;
}

// Rectangle of the ACT tile service (degrees); outside it we don't even ask.
const ACT = { west: 148.74, east: 149.42, south: -35.93, north: -35.10 };
const tileLon = (x, z) => (x / 2 ** z) * 360 - 180;
const tileLat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

export const actProvider = () => ({
  name: 'act',
  maxAgeMs: 180 * 24 * HOUR,
  covers: ({ z, x, y }) => tileLon(x + 1, z) > ACT.west && tileLon(x, z) < ACT.east && tileLat(y + 1, z) < ACT.north && tileLat(y, z) > ACT.south,
  url: ({ z, x, y }) => `https://tiles.arcgis.com/tiles/E5n4f1VY84i0xSjy/arcgis/rest/services/ACT_Aerial_Imagery_Current_3857/MapServer/tile/${z}/${y}/${x}`,
});

export const mapboxProvider = (token) => ({
  name: 'mapbox',
  maxAgeMs: 30 * 24 * HOUR, // user's choice: fewer requests matter more than fresh photos (Mapbox itself sends max-age 12 h)
  monthlyCap: MAPBOX_MONTHLY_CAP,
  covers: () => true,
  url: ({ z, x, y }) => `https://api.mapbox.com/v4/mapbox.satellite/${z}/${x}/${y}.jpg90?access_token=${token}`,
});

/** @param {'auto'|'mapbox'|'act'} mode @param {string|null} token */
export function chooseProviders(mode, token) {
  if (mode === 'act') return [actProvider()];
  if (mode === 'mapbox') {
    if (!token) throw new Error('--imagery mapbox needs a token: put it into mapbox-token.txt (see README)');
    return [mapboxProvider(token)];
  }
  return token ? [actProvider(), mapboxProvider(token)] : [actProvider()];
}

export class ImageryTiles {
  /**
   * @param {object} o
   * @param {object[]} o.providers   see actProvider
   * @param {string} [o.cacheDir]
   * @param {(s: string) => void} [o.log]
   */
  constructor({ providers, cacheDir = DEFAULT_CACHE_DIR, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { cacheDir, log, now });
    this.sources = providers.map((p) => ({ ...p, disabled: null, usage: null }));
    this.inflight = new Map();
    this.stats = { hits: 0, downloads: 0, absent: 0, failures: 0 };
    this.lastErrorLogAt = -Infinity;
  }

  file(src, { z, x, y }) { return path.join(this.cacheDir, 'imagery', src.name, String(z), String(x), `${y}.img`); }

  /** Image bytes, or null when no source has a photo of this tile. Throws on temporary trouble. */
  get(t) {
    const key = `${t.z}/${t.x}/${t.y}`;
    if (!this.inflight.has(key)) this.inflight.set(key, this._get(t).finally(() => this.inflight.delete(key)));
    return this.inflight.get(key);
  }

  async _get(t) {
    let error = null;
    for (const src of this.sources) {
      if (!src.covers(t)) continue;
      try {
        const buf = await this._fromSource(src, t);
        if (buf) return Object.defineProperty(buf, 'source', { value: src.name, configurable: true });
      } catch (e) { error = e; }
    }
    if (error) throw error;
    return null;
  }

  /** From the cache while fresh, else downloaded; an outdated copy is still used if the download fails. */
  async _fromSource(src, t) {
    const file = this.file(src, t);
    let old = null; // an empty file means "the source has no photo here"
    try {
      const [buf, st] = await Promise.all([readFile(file), stat(file)]);
      old = buf;
      if (this.now() - st.mtimeMs < src.maxAgeMs) {
        this.stats.hits++;
        return buf.length ? buf : null;
      }
    } catch { /* not cached yet */ }
    try {
      const buf = src.disabled ? old : await this._download(src, t, file);
      return buf?.length ? buf : null;
    } catch (e) {
      this.stats.failures++;
      if (old) return old.length ? old : null;
      throw e;
    }
  }

  /** Resolves to the bytes, an empty buffer for "no photo here", or null if the source just got disabled. */
  async _download(src, t, file) {
    if (!(await this._countRequest(src))) return null;
    const what = `${src.name} photo ${t.z}/${t.x}/${t.y}`;
    let res, buf;
    try {
      res = await fetch(src.url(t), { headers: { 'User-Agent': 'ardupilot-sitl-camera (local SITL visualisation)' }, signal: AbortSignal.timeout(15_000) });
      buf = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw new Error(`${what}: ${e.cause?.code ?? e.name}`); // not e.message: it could quote the URL with the token
    }
    if (res.status === 401 || res.status === 403) {
      this._disable(src, `refused access (HTTP ${res.status})${src.name === 'mapbox' ? ': check mapbox-token.txt; a token with URL restrictions will not work' : ''}`);
      return null;
    }
    if (res.status === 404) {
      buf = Buffer.alloc(0);
      this.stats.absent++;
    } else if (!res.ok) {
      throw new Error(`${what}: HTTP ${res.status}`);
    } else if (!sniffImage(buf)) {
      throw new Error(`${what}: not an image`);
    } else {
      this.stats.downloads++;
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, buf);
    return buf;
  }

  _disable(src, why) {
    if (!src.disabled) this.log(`imagery: ${src.name} ${why}; not used until restart`);
    src.disabled = why;
  }

  /** Count a request against the monthly limit (kept on disk across restarts); false when used up. */
  async _countRequest(src) {
    if (!src.monthlyCap) return true;
    const file = path.join(this.cacheDir, 'imagery', `${src.name}-usage.json`);
    src.loadUsage ??= readFile(file, 'utf8').then(JSON.parse).catch(() => ({ month: '', requests: 0 })).then((u) => { src.usage = u; });
    await src.loadUsage;
    const month = new Date(this.now()).toISOString().slice(0, 7);
    if (src.usage.month !== month) src.usage = { month, requests: 0 };
    if (src.usage.requests >= src.monthlyCap) {
      this._disable(src, `monthly limit of ${src.monthlyCap} requests reached`);
      return false;
    }
    src.usage.requests++;
    src.saveTimer ??= setTimeout(async () => {
      src.saveTimer = null;
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFileAtomic(file, JSON.stringify(src.usage));
      } catch (e) { this.log(`imagery: cannot save the request counter: ${e.message}`); }
    }, 1000);
    return true;
  }

  /** For /api/status. */
  status() {
    return {
      ...this.stats,
      sources: this.sources.map((s) => ({ name: s.name, disabled: s.disabled, ...(s.monthlyCap ? { requestsThisMonth: s.usage?.requests ?? null, monthlyCap: s.monthlyCap } : {}) })),
    };
  }

  /** HTTP handler for /tiles/img/... */
  async handle(req, res, pathname) {
    const t = parseImagePath(pathname);
    if (!t) return res.writeHead(400).end('bad tile');
    try {
      const buf = await this.get(t);
      if (!buf) return res.writeHead(404).end('no photo here');
      res.writeHead(200, { 'Content-Type': sniffImage(buf) ?? 'application/octet-stream', 'Cache-Control': 'max-age=3600', 'X-Photo-Source': buf.source });
      res.end(buf);
    } catch (e) {
      // Offline, every tile fails: one line a minute is enough.
      if (this.now() - this.lastErrorLogAt > 60_000) { this.lastErrorLogAt = this.now(); this.log(`imagery: ${e.message}`); }
      res.writeHead(502).end('photo unavailable');
    }
  }
}
