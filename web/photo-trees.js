// Trees seen in the aerial photos, placed in the scene around the buildings and trees that
// OpenStreetMap already has. No three.js here; the recognition itself is in web/canopy.js.

import { geoToNed, nedToGeo } from './frames.js';
import { pointInRing } from './osm.js';
import { describe } from './buildings.js';
import { osmCellsAround } from './stream.js';
import { tilePos } from './imagery.js';
import { CANOPY_ZOOM } from './canopy.js';

const RADIUS = 1400;        // m around the drone; the fog hides most of what is beyond
const HOME_CLEAR = 6;       // m
const GARDEN = 12;          // m from a private house: fruit trees and bushes, not oaks
const CELL = 20;            // m, search grid

export const metresPerPixel = (lat, z = CANOPY_ZOOM) => (156543.034 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;

/** Position in tile units -> [lat, lon] (inverse of tilePos). */
export function tileToGeo(tx, ty, z = CANOPY_ZOOM) {
  return [(Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / 2 ** z))) * 180) / Math.PI, (tx / 2 ** z) * 360 - 180];
}

/** What a photo tree must not grow through: buildings and mapped trees of the loaded map cells. */
export class Obstacles {
  constructor() { this.cells = new Map(); }

  add(key, { buildings, trees }) {
    const grid = new Map();
    const put = (x0, x1, z0, z1, o) => {
      for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) {
        for (let j = Math.floor(z0 / CELL); j <= Math.floor(z1 / CELL); j++) {
          const k = `${i},${j}`;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(o);
        }
      }
    };
    for (const b of buildings) {
      const { ring } = b, home = ['house', 'small'].includes(describe(b).type), m = home ? GARDEN : 1;
      const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]);
      put(Math.min(...xs) - m, Math.max(...xs) + m, Math.min(...zs) - m, Math.max(...zs) + m, { ring, home });
    }
    for (const t of trees) put(t.x - 5, t.x + 5, t.z - 5, t.z + 5, { tree: t });
    this.cells.set(key, grid);
  }

  remove(key) { this.cells.delete(key); }

  /** Is this point on a building? */
  onBuilding(x, z) {
    const k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    for (const grid of this.cells.values()) for (const { ring } of grid.get(k) ?? []) if (ring && pointInRing(x, z, ring)) return true;
    return false;
  }

  /**
   * What stands around a crown of this radius: 'blocked' (a building within 1 m or a mapped tree in the
   * way), 'garden' (a private house nearby) or 'free'.
   */
  around(x, z, radius) {
    let garden = false;
    const k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    for (const grid of this.cells.values()) {
      for (const { ring, home, tree } of grid.get(k) ?? []) {
        if (tree) { if (Math.hypot(tree.x - x, tree.z - z) < 0.6 * (tree.radius + radius)) return 'blocked'; continue; }
        if (pointInRing(x, z, ring)) return 'blocked';
        for (let i = 0; i < ring.length; i++) {
          const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length], dx = bx - ax, dz = bz - az;
          const u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
          const d = Math.hypot(ax + u * dx - x, az + u * dz - z);
          if (d < 1) return 'blocked';
          if (home && d < GARDEN) garden = true;
        }
      }
    }
    return garden ? 'garden' : 'free';
  }
}

/** Trees of one photo tile as scene objects (the format of web/osm.js, plus the crown's own colour). */
export function placePhotoTrees(tile, found, origin, home, obstacles) {
  const out = [];
  for (const f of found) {
    const [n, e] = geoToNed(origin, ...tileToGeo(tile.x + (f.px + 0.5) / 256, tile.y + (f.py + 0.5) / 256));
    const x = e, z = -n;
    if (Math.hypot(x - home[0], z - home[1]) < HOME_CLEAR + f.radius) continue;
    const place = obstacles.around(x, z, f.radius), tint = ((f.px * 73 + f.py * 151) % 97) / 97;
    if (place === 'blocked' || (place === 'garden' && tint < 0.35)) continue; // much of a garden's green is low
    const radius = place === 'garden' ? Math.min(f.radius, 2.8) * 0.85 : f.radius;
    const height = place === 'garden' ? 1.5 + radius * (1.4 + 0.7 * tint) : 3 + radius * (2 + 0.9 * tint);
    out.push({ x, z, radius, height, conifer: false, tint, rgb: f.rgb });
  }
  return out;
}

/** For Streamer: photo tiles around the drone, once every map cell they touch is loaded. */
export function photoTreePieces(origin, cellLoaded, radius = RADIUS, prefix = 'photo') {
  const centre = (t) => { const [n, e] = geoToNed(origin, ...tileToGeo(t.x + 0.5, t.y + 0.5)); return [e, -n]; };
  return {
    centre,
    pieces(x, z) {
      const [lat, lon] = nedToGeo(origin, -z, x), size = metresPerPixel(lat) * 256, r = Math.ceil(radius / size);
      const [cx, cy] = tilePos(lat, lon, CANOPY_ZOOM).map(Math.floor), out = [];
      for (let ty = cy - r; ty <= cy + r; ty++) {
        for (let tx = cx - r; tx <= cx + r; tx++) {
          const t = { x: tx, y: ty, key: `${prefix}:${tx}:${ty}` }, c = centre(t);
          if (Math.hypot(c[0] - x, c[1] - z) > radius) continue;
          if (osmCellsAround(...tileToGeo(tx + 0.5, ty + 0.5), size / 2).every((cell) => cellLoaded(cell.key))) out.push(t);
        }
      }
      return out;
    },
  };
}
