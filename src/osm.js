// Real buildings, woods and trees from OpenStreetMap, via the Overpass API, with a disk cache.
//
// Data © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright).
// Overpass is a free public service with rate limits: one query per map cell (0.05° x 0.05°, ~5 x 5 km),
// cached for 30 days, strictly one at a time, and after "429 Too Many Requests" we wait as long as the
// server asks (Retry-After) before the next one. Identified by User-Agent. What is sent: the cell's box.
// Cells are loaded around the drone as it flies (web/stream.js decides which).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_CACHE_DIR } from './tiles.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
export const OSM_TTL_MS = 30 * 24 * 3600 * 1000;
export const CELL_DEG = 0.05;
const MIN_GAP_MS = 1000;          // pause between two Overpass queries
const DEFAULT_BACKOFF_MS = 60_000; // after 429/503 without Retry-After

/** Map cell with indices (i, j): latitude i*0.05 .. (i+1)*0.05, longitude j*0.05 .. (j+1)*0.05. */
export function osmCell(i, j) {
  const r = (v) => +v.toFixed(6);
  return {
    i, j, key: `c${CELL_DEG}_${i}_${j}`,
    south: r(i * CELL_DEG), north: r((i + 1) * CELL_DEG), west: r(j * CELL_DEG), east: r((j + 1) * CELL_DEG),
  };
}
export const cellIndexOf = (lat, lon) => [Math.floor(lat / CELL_DEG), Math.floor(lon / CELL_DEG)];

export function overpassQuery(cell) {
  const b = [cell.south, cell.west, cell.north, cell.east].map((v) => v.toFixed(6)).join(',');
  return `[out:json][timeout:90];
(
  way["building"](${b});
  relation["building"]["type"="multipolygon"](${b});
  way["landuse"="forest"](${b});
  way["natural"="wood"](${b});
  relation["landuse"="forest"](${b});
  relation["natural"="wood"](${b});
  node["natural"="tree"](${b});
  way["natural"="tree_row"](${b});
);
out geom;`;
}

// ---------------------------------------------------------------------------------------------
// Parsing Overpass JSON into compact features (coordinates as [lat, lon]).

const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];

/**
 * Join way segments into closed rings (multipolygon members are often split into several ways that
 * meet end to end, in any direction). Unclosable leftovers are dropped.
 * @param {Array<Array<[number, number]>>} lines
 */
export function assembleRings(lines) {
  const pool = lines.filter((l) => l.length >= 2).map((l) => [...l]);
  const rings = [];
  while (pool.length) {
    let ring = pool.shift();
    let extended = true;
    while (!samePoint(ring[0], ring[ring.length - 1]) && extended) {
      extended = false;
      const end = ring[ring.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const l = pool[i];
        if (samePoint(l[0], end)) ring = ring.concat(l.slice(1));
        else if (samePoint(l[l.length - 1], end)) ring = ring.concat([...l].reverse().slice(1));
        else continue;
        pool.splice(i, 1);
        extended = true;
        break;
      }
    }
    if (samePoint(ring[0], ring[ring.length - 1]) && ring.length >= 4) rings.push(ring.slice(0, -1)); // drop the repeated last point
  }
  return rings;
}

const DEFAULT_HEIGHT = {
  house: 6, detached: 6, semidetached_house: 6, terrace: 6, residential: 7, bungalow: 4.5, farm: 6,
  garage: 3, garages: 3, shed: 3, roof: 3.5, carport: 3, hut: 3, cabin: 3.5, greenhouse: 3,
  apartments: 12, dormitory: 12, hotel: 12,
  industrial: 8, warehouse: 8, retail: 6, commercial: 8, supermarket: 7, office: 10, school: 8,
  hospital: 12, church: 12, fire_station: 7, public: 8, civic: 8, barn: 7, stable: 5,
};

/** Building height in metres from OSM tags: height, else levels, else a guess by building type. */
export function buildingHeight(tags) {
  const h = parseFloat(String(tags.height ?? '').replace(',', '.'));
  if (Number.isFinite(h) && h > 0 && h < 400) return h;
  const levels = parseFloat(tags['building:levels']);
  if (Number.isFinite(levels) && levels > 0 && levels < 100) return levels * 3 + 1;
  return DEFAULT_HEIGHT[tags.building] ?? 5;
}

const COLOUR = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|white|black|gr[ae]y|red|green|blue|yellow|brown|orange|beige|maroon|silver|tan|pink)$/i;
/** What the map says about a building's looks; only the tags that are there and make sense. */
export function buildingLooks(tags) {
  const num = (v, max) => { const n = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) && n > 0 && n < max ? n : undefined; };
  const colour = (v) => (COLOUR.test(v ?? '') ? v.toLowerCase() : undefined);
  const out = {
    tagHeight: num(tags.height, 400), levels: num(tags['building:levels'], 100), roofShape: tags['roof:shape'],
    material: tags['building:material'], wallColour: colour(tags['building:colour']), roofColour: colour(tags['roof:colour']),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

const leafOf = (tags) => (tags.leaf_type === 'needleleaved' ? 'needle' : tags.leaf_type === 'broadleaved' ? 'broad' : tags.leaf_type === 'mixed' ? 'mixed' : null);
const pts = (geometry) => (geometry ?? []).filter((g) => g && Number.isFinite(g.lat)).map((g) => [g.lat, g.lon]);

/**
 * @returns {{ buildings: Array<{id, kind, height, outer, holes}>,
 *             woods: Array<{id, dense, leaf, outers, inners}>,
 *             trees: Array<{id, lat, lon, leaf}>, treeRows: Array<{id, line, leaf}> }}
 */
export function parseOverpass(json) {
  const out = { buildings: [], woods: [], trees: [], treeRows: [] };
  for (const e of json.elements ?? []) {
    const t = e.tags ?? {};
    if (e.type === 'node' && t.natural === 'tree') {
      out.trees.push({ id: e.id, lat: e.lat, lon: e.lon, leaf: leafOf(t) });
    } else if (e.type === 'way' && t.natural === 'tree_row') {
      const line = pts(e.geometry);
      if (line.length >= 2) out.treeRows.push({ id: e.id, line, leaf: leafOf(t) });
    } else if (t.building && t.building !== 'no') {
      let rings;
      if (e.type === 'way') rings = { outers: assembleRings([pts(e.geometry)]), inners: [] };
      else if (e.type === 'relation') rings = relationRings(e);
      else continue;
      // A multipolygon building with several outer rings becomes several buildings.
      rings.outers.forEach((outer, i) => out.buildings.push({
        id: rings.outers.length > 1 ? `${e.id}.${i}` : e.id,
        kind: t.building, height: buildingHeight(t), ...buildingLooks(t), outer,
        holes: rings.outers.length === 1 ? rings.inners : [],
      }));
    } else if (t.landuse === 'forest' || t.natural === 'wood') {
      const rings = e.type === 'way' ? { outers: assembleRings([pts(e.geometry)]), inners: [] } : relationRings(e);
      if (rings.outers.length) out.woods.push({ id: e.id, dense: t.landuse === 'forest', leaf: leafOf(t), ...rings });
    }
  }
  return out;
}

function relationRings(rel) {
  const members = rel.members ?? [];
  const lines = (role) => members.filter((m) => m.type === 'way' && (m.role || 'outer') === role).map((m) => pts(m.geometry));
  return { outers: assembleRings(lines('outer')), inners: assembleRings(lines('inner')) };
}

// ---------------------------------------------------------------------------------------------

export class OsmData {
  /**
   * @param {object} [o]
   * @param {string} [o.cacheDir]
   * @param {string[]} [o.endpoints]    tests point these at a local fake
   * @param {number} [o.ttlMs]
   * @param {(s: string) => void} [o.log]
   */
  constructor({ cacheDir = DEFAULT_CACHE_DIR, endpoints = OVERPASS_ENDPOINTS, ttlMs = OSM_TTL_MS, log = () => {} } = {}) {
    Object.assign(this, { cacheDir, endpoints, ttlMs, log });
    this.inflight = new Map();
    this.parsed = new Map();   // key -> parsed features (memory)
    this.stats = { hits: 0, downloads: 0, failures: 0, stale: 0, rateLimited: 0 };
    this.queue = Promise.resolve();   // Overpass queries run one after another
    this.blockedUntil = 0;            // set by 429/503: no queries before this time
  }

  file(key) { return path.join(this.cacheDir, 'osm', `${key}.json`); }

  /** Parsed features of map cell (i, j), plus the cell itself. */
  async get(i, j) {
    const cell = osmCell(i, j);
    if (this.parsed.has(cell.key)) return this.parsed.get(cell.key);
    if (!this.inflight.has(cell.key)) {
      this.inflight.set(cell.key, this._load(cell).finally(() => this.inflight.delete(cell.key)));
    }
    return this.inflight.get(cell.key);
  }

  async _load(cell) {
    let cached = null;
    try { cached = JSON.parse(await readFile(this.file(cell.key), 'utf8')); } catch { /* none */ }
    let raw;
    if (cached && Date.now() - cached.fetchedAt < this.ttlMs) {
      this.stats.hits++;
      raw = cached.raw;
    } else {
      try {
        raw = await this._download(cell);
        await mkdir(path.dirname(this.file(cell.key)), { recursive: true });
        const tmp = `${this.file(cell.key)}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify({ fetchedAt: Date.now(), cell, raw }));
        await rename(tmp, this.file(cell.key));
      } catch (e) {
        if (!cached) throw e;
        this.stats.stale++;
        this.log(`osm: refresh failed (${e.message}), using the cached copy from ${new Date(cached.fetchedAt).toISOString().slice(0, 10)}`);
        raw = cached.raw;
      }
    }
    const parsed = { cell, ...parseOverpass(raw) };
    this.parsed.set(cell.key, parsed);
    // Keep memory bounded on long flights: forget the oldest parsed cells (they stay on disk).
    while (this.parsed.size > 64) this.parsed.delete(this.parsed.keys().next().value);
    return parsed;
  }

  /** Queue the query behind any running one; refuse quickly while Overpass asked us to back off. */
  _download(cell) {
    const run = this.queue.then(() => this._query(cell));
    this.queue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, MIN_GAP_MS)));
    return run;
  }

  async _query(cell) {
    const wait = this.blockedUntil - Date.now();
    if (wait > 0) {
      this.stats.failures++;
      throw new Error(`Overpass asked to slow down, next try in ${Math.ceil(wait / 1000)} s`);
    }
    const body = new URLSearchParams({ data: overpassQuery(cell) });
    let lastError;
    for (const url of this.endpoints) {
      try {
        const res = await fetch(url, {
          method: 'POST', body,
          headers: { 'User-Agent': 'sitl-viewer (local SITL visualisation)' },
          signal: AbortSignal.timeout(120_000),
        });
        if (res.status === 429 || res.status === 503) {
          const ra = Number(res.headers.get('retry-after'));
          const backoff = Number.isFinite(ra) && ra > 0 ? ra * 1000 : DEFAULT_BACKOFF_MS;
          this.blockedUntil = Math.max(this.blockedUntil, Date.now() + backoff);
          this.stats.rateLimited++;
          throw new Error(`HTTP ${res.status}, backing off ${Math.round(backoff / 1000)} s`);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        if (!Array.isArray(raw.elements)) throw new Error('unexpected answer');
        this.stats.downloads++;
        this.log(`osm: downloaded ${raw.elements.length} features for cell ${cell.south},${cell.west} from ${new URL(url).host}`);
        return raw;
      } catch (e) {
        lastError = e;
        this.log(`osm: ${new URL(url).host}: ${e.message}`);
      }
    }
    this.stats.failures++;
    throw new Error(`OpenStreetMap data unavailable: ${lastError?.message}`);
  }

  /** GET /api/osm?i=..&j=..  (cell indices, see osmCell) */
  async handle(req, res, url) {
    const i = Number(url.searchParams.get('i')), j = Number(url.searchParams.get('j'));
    const max = Math.round(180 / CELL_DEG);
    if (!Number.isInteger(i) || !Number.isInteger(j) || Math.abs(i) > max / 2 || Math.abs(j) > max) {
      return res.writeHead(400).end('bad cell');
    }
    try {
      const data = await this.get(i, j);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (e) {
      this.log(`osm: ${e.message}`);
      res.writeHead(502).end('osm unavailable');
    }
  }
}
