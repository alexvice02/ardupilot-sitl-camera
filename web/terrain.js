// Elevation model: tile maths, Terrarium decoding, bilinear sampling. Pure functions + one loader
// that only runs in the browser (it decodes PNGs with createImageBitmap).

import { nedToGeo } from './frames.js';

export const DEM_ZOOM = 13;   // ~15 m per pixel at mid latitudes; the source data is ~30 m
const TILE = 256;

/** Web Mercator: (lat, lon) -> global pixel coordinates at zoom z (tile = floor(px / 256)). */
export function lonLatToPixel(lat, lon, z = DEM_ZOOM) {
  const n = 2 ** z * TILE;
  const r = (Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180;
  return [((lon + 180) / 360) * n, ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n];
}

/** Terrarium RGB -> metres above sea level, for a whole RGBA pixel array. */
export function decodeTerrarium(rgba) {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = rgba[i * 4] * 256 + rgba[i * 4 + 1] + rgba[i * 4 + 2] / 256 - 32768;
  }
  return out;
}

/** Tiles {x, y} needed to cover a square of +-radius metres around origin {lat, lon}. */
export function tilesAround(origin, radius, z = DEM_ZOOM) {
  const corners = [[radius, -radius], [radius, radius], [-radius, -radius], [-radius, radius]]
    .map(([n, e]) => nedToGeo(origin, n, e))
    .map(([lat, lon]) => lonLatToPixel(lat, lon, z));
  const xs = corners.map((c) => Math.floor(c[0] / TILE)), ys = corners.map((c) => Math.floor(c[1] / TILE));
  const tiles = [];
  for (let x = Math.min(...xs); x <= Math.max(...xs); x++) {
    for (let y = Math.min(...ys); y <= Math.max(...ys); y++) tiles.push({ x, y });
  }
  return tiles;
}

/**
 * Heights from a set of decoded tiles. heightAt() interpolates bilinearly between pixel centres,
 * across tile borders; outside the loaded tiles it returns null.
 */
export class DemSampler {
  /** @param {Map<string, Float32Array>} tiles  "x/y" -> 256*256 heights @param {number} z */
  constructor(tiles, z = DEM_ZOOM) { this.tiles = tiles; this.z = z; }

  _px(gx, gy) {
    const t = this.tiles.get(`${Math.floor(gx / TILE)}/${Math.floor(gy / TILE)}`);
    if (!t) return null;
    return t[(gy % TILE) * TILE + (gx % TILE)];
  }

  heightAt(lat, lon) {
    const [px, py] = lonLatToPixel(lat, lon, this.z);
    const fx = px - 0.5, fy = py - 0.5; // pixel centres
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const a = this._px(x0, y0), b = this._px(x0 + 1, y0), c = this._px(x0, y0 + 1), d = this._px(x0 + 1, y0 + 1);
    if (a == null || b == null || c == null || d == null) return null;
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
}

/**
 * Ground height the way SITL computes it: Home altitude plus the terrain difference between the
 * point and Home (SIM_Aircraft::ground_height_difference). Using differences cancels most of the
 * constant offset between our elevation data and ArduPilot's.
 * Returns { amsl(lat, lon), sceneY(n, e) } where sceneY is metres above the EKF origin.
 */
export function groundModel(sampler, origin, home) {
  const homeDem = sampler.heightAt(home.lat, home.lon);
  if (homeDem == null) return null;
  const amsl = (lat, lon) => {
    const h = sampler.heightAt(lat, lon);
    return h == null ? null : home.alt + (h - homeDem);
  };
  return {
    amsl,
    /** Metres above the EKF origin; where no tile is loaded yet, Home's height (flat). */
    sceneY(n, e) {
      const [lat, lon] = nedToGeo(origin, n, e);
      const h = amsl(lat, lon);
      return (h ?? home.alt) - origin.alt;
    },
    homeDem,
  };
}

/** Browser only: fetch one tile from our server (which caches it) and decode it to heights. */
export async function fetchDemTile(z, x, y) {
  const res = await fetch(`/tiles/dem/${z}/${x}/${y}.png`);
  if (!res.ok) throw new Error(`tile ${z}/${x}/${y}: HTTP ${res.status}`);
  // Raw pixel values matter here: no colour management, no premultiplication.
  const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const canvas = new OffscreenCanvas(TILE, TILE);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  return decodeTerrarium(ctx.getImageData(0, 0, TILE, TILE).data);
}

