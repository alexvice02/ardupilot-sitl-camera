// ArduPilot's terrain grid (AP_Terrain): nodes every 100 m, counted from the south-west corner of each
// 1-degree square, in blocks of 28 x 32 nodes that overlap by 4. Heights between nodes are bilinear.
// Same arithmetic as AP_Terrain::calculate_grid_info and Location::offset. Pure functions, shared by
// the page and the server.

import { geoToNed, nedToGeo } from './frames.js';

export const GRID_SPACING = 100;               // m; TERRAIN_SPACING's default
export const BLOCK_X = 28, BLOCK_Y = 32;       // nodes to the north / to the east
const STEP_X = 24, STEP_Y = 28;                // from one block to the next

/** Which block and cell a point is in, and where in the cell (0..1). */
export function gridInfo(lat, lon) {
  const lat0 = Math.floor(lat), lon0 = Math.floor(lon);
  const [n, e] = geoToNed({ lat: lat0, lon: lon0 }, lat, lon);
  const ix = Math.floor(n / GRID_SPACING), iy = Math.floor(e / GRID_SPACING);
  return {
    lat0, lon0, gx: Math.floor(ix / STEP_X), gy: Math.floor(iy / STEP_Y),
    i: ix % STEP_X, j: iy % STEP_Y, fx: n / GRID_SPACING - ix, fy: e / GRID_SPACING - iy,
  };
}

/** [lat, lon] of node (i, j) of a block. */
export function blockNode(lat0, lon0, gx, gy, i, j) {
  const [lat, lon] = nedToGeo({ lat: lat0, lon: lon0 }, gx * STEP_X * GRID_SPACING, gy * STEP_Y * GRID_SPACING);
  return nedToGeo({ lat, lon }, i * GRID_SPACING, j * GRID_SPACING);
}

export const blockKey = (g) => `${g.lat0}/${g.lon0}/${g.gx}/${g.gy}`;

/** Blocks covering +-radius metres around a point. */
export function blocksAround(lat, lon, radius) {
  const keys = new Set();
  const steps = Math.ceil(radius / 1000);
  for (let a = -steps; a <= steps; a++) {
    for (let b = -steps; b <= steps; b++) {
      keys.add(blockKey(gridInfo(...nedToGeo({ lat, lon }, (a * radius) / steps, (b * radius) / steps))));
    }
  }
  return [...keys];
}

/** Same interface as DemSampler: heightAt(lat, lon) in metres, or null where nothing is loaded. */
export class ApSampler {
  /** @param {Map<string, Int16Array>} blocks */
  constructor(blocks) { this.blocks = blocks; }

  heightAt(lat, lon) {
    const g = gridInfo(lat, lon);
    const h = this.blocks.get(blockKey(g));
    if (!h) return null;
    const k = g.i * BLOCK_Y + g.j;
    const west = h[k] * (1 - g.fx) + h[k + BLOCK_Y] * g.fx;
    const east = h[k + 1] * (1 - g.fx) + h[k + BLOCK_Y + 1] * g.fx;
    return west * (1 - g.fy) + east * g.fy;
  }
}

/** Browser only: one block from our server; key as in blockKey. */
export async function fetchApBlock(key) {
  const res = await fetch(`/api/ground/${key}`);
  if (!res.ok) throw new Error(`ground ${key}: HTTP ${res.status}`);
  return new Int16Array(await res.arrayBuffer());
}
