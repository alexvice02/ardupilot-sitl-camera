// Vehicles found in the photos -> objects of the scene. No three.js here; the search is in src/vehicles.js,
// the shapes are in web/vehicles-layer.js.

import { geoToNed } from './frames.js';
import { tileToGeo } from './photo-trees.js'; // zoom 17, as in src/vehicles.js

const HOME_CLEAR = 4;             // m around the takeoff point

/** Ordinary car paints; the photo only tells which one it is (its light and haze are not the paint's). */
export const PAINTS = {
  white: '#e6e7e6', silver: '#a9adb0', grey: '#5f6468', black: '#1b1d20',
  red: '#9c1c1c', orange: '#c4591a', yellow: '#d6a91c', green: '#2f5a3a', blue: '#1f447e',
};

/** @param {number[]} rgb  0..255 as in the photo */
export function paintOf([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), sat = (max - min) / (max || 1), light = 0.3 * r + 0.59 * g + 0.11 * b;
  if (max > 60 && sat > 0.28) {
    const h = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? 2 + (b - r) / (max - min) : 4 + (r - g) / (max - min);
    if (h < 0.35 || h > 5.2) return 'red';
    if (h < 0.6) return 'orange';
    if (h < 1.2 && max > 150) return 'yellow';
    if (h > 3 && h < 4.6) return 'blue';
    if (h > 1.9 && h <= 3) return 'green';
  }
  return light > 190 ? 'white' : light > 140 ? 'silver' : light > 88 ? 'grey' : 'black';
}

/** Axis a (+-180 degrees are the same) turned so that it points along `way`. */
const nearer = (a, way) => (Math.cos(a - way) < 0 ? a + Math.PI : a);

/** Points that tell where a vehicle stands: its middle, corners and the middles of its sides. */
export function footprint({ x, z, a, length, width }, k = 0.85) {
  const c = Math.cos(a), s = Math.sin(a), out = [];
  for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) {
    const l = (i * k * length) / 2, w = (j * k * width) / 2;
    out.push([x + l * c - w * s, z + l * s + w * c]);
  }
  return out;
}

/**
 * Vehicles of one photo tile (answer of /api/vehicles) as scene objects. What lies on a building is a
 * chimney, a skylight or a solar panel, not a vehicle.
 */
export function placeVehicles(tile, found, origin, home, obstacles, roads = null) {
  const out = [];
  for (const f of found) {
    const [n, e] = geoToNed(origin, ...tileToGeo(tile.x + f.u, tile.y + f.v));
    const tint = (Math.round(f.u * 1e5) * 73 + Math.round(f.v * 1e5) * 151) % 97 / 97;
    const kind = f.length > 7.5 ? 'truck' : f.length > 5.6 ? 'van' : tint < 0.4 ? 'sedan' : 'hatch';
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const v = {
      x: e, z: -n, kind, tint, paint: paintOf(f.rgb),
      a: f.a + (tint * 1000 % 1 < 0.5 ? Math.PI : 0), // the photo doesn't tell front from back; roads do, below
      length: kind === 'truck' ? clamp(f.length, 7.5, 13) : kind === 'van' ? clamp(f.length, 5.2, 6.4) : clamp(f.length, 3.8, 4.8),
      width: kind === 'truck' ? 2.5 : kind === 'van' ? 2.05 : clamp(f.width, 1.75, 1.95),
    };
    const way = roads?.heading(v.x, v.z, f.a) ?? null;
    if (way !== null) v.a = nearer(f.a, way);
    if (Math.hypot(v.x - home[0], v.z - home[1]) < HOME_CLEAR + v.length / 2) continue;
    if (footprint(v).some(([x, z]) => obstacles.onBuilding(x, z))) continue;
    out.push(v);
  }
  return out;
}
