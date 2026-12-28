// OpenStreetMap features (lat/lon) -> scene objects (metres). Pure functions, no three.js.
// Woods become individual trees on a jittered grid, deterministic per wood, so the forest looks the
// same every run. Scene axes: x = East, z = South (North is -z).

import { geoToNed, nedToGeo } from './frames.js';
import { mulberry32, CLEAR_RADIUS } from './layout.js';

const toXZ = (origin) => ([lat, lon]) => { const [n, e] = geoToNed(origin, lat, lon); return [e, -n]; };

/** Even-odd point-in-polygon test; ring = [[x, z], ...]. */
export function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** pointInRing for many points of one ring: only the edges beside the point are looked at. Same answers. */
export function ringTester(ring, band = 10) {
  const bands = new Map();
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const zi = ring[i][1], zj = ring[j][1];
    if (zi === zj) continue; // never crossed
    for (let k = Math.floor(Math.min(zi, zj) / band); k <= Math.floor(Math.max(zi, zj) / band); k++) {
      if (!bands.has(k)) bands.set(k, []);
      bands.get(k).push(ring[i][0], zi, ring[j][0], zj);
    }
  }
  return (x, z) => {
    const e = bands.get(Math.floor(z / band));
    let inside = false;
    if (e) for (let k = 0; k < e.length; k += 4) if ((e[k + 1] > z) !== (e[k + 3] > z) && x < ((e[k + 2] - e[k]) * (z - e[k + 1])) / (e[k + 3] - e[k + 1]) + e[k]) inside = !inside;
    return inside;
  };
}

/** Stable 32-bit hash of an OSM id (number or "id.part") for per-feature seeds. */
function hashId(id) {
  let h = 2166136261;
  for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const CONIFER_SHARE = { needle: 1, broad: 0, mixed: 0.5 };
const DEFAULT_CONIFER_SHARE = 0.25;

function makeTree(x, z, rnd, leaf) {
  const conifer = rnd() < (CONIFER_SHARE[leaf] ?? DEFAULT_CONIFER_SHARE);
  const height = conifer ? 9 + rnd() * 11 : 6 + rnd() * 9;
  const radius = conifer ? height * (0.18 + rnd() * 0.06) : height * (0.3 + rnd() * 0.12);
  return { x, z, height, radius, conifer, tint: rnd() };
}

/**
 * @param {{buildings, woods, trees, treeRows}} data  from /api/osm (src/osm.js parseOverpass)
 * @param {{lat, lon}} origin   EKF origin; scene (0, 0)
 * @param {object} [o]
 * @param {[number, number]} [o.home]   Home in scene x/z: no trees within CLEAR_RADIUS of it
 * @param {number} [o.radius]          keep things within this square half-size (m), unless bounds is given
 * @param {{x0, x1, z0, z1}} [o.bounds] keep only buildings whose centre, and trees, fall inside this scene rectangle
 * @param {{south, north, west, east}} [o.cell]  ...or inside this lat/lon box (exact: neighbouring map cells
 *                                      never draw the same object twice); pass bounds too, to limit scattering
 * @param {number} [o.maxTrees]
 * @returns {{ buildings: Array<{id, kind, height, ring, holes}>, trees: Array<{x, z, height, radius, conifer, tint}> }}
 */
export function osmToScene(data, origin, { home = [0, 0], radius = 2000, bounds = null, cell = null, maxTrees = 25_000 } = {}) {
  const xz = toXZ(origin);
  const b = bounds ?? { x0: -radius, x1: radius, z0: -radius, z1: radius };
  const inside = cell
    ? ([x, z]) => { const [lat, lon] = nedToGeo(origin, -z, x); return lat >= cell.south && lat < cell.north && lon >= cell.west && lon < cell.east; }
    : ([x, z]) => x >= b.x0 && x < b.x1 && z >= b.z0 && z < b.z1;

  // Buildings: keep those whose centre is in the scene.
  const buildings = [];
  for (const bd of data.buildings ?? []) {
    const ring = bd.outer.map(xz);
    const c = ring.reduce((a, p) => [a[0] + p[0] / ring.length, a[1] + p[1] / ring.length], [0, 0]);
    if (!inside(c) || ring.length < 3) continue;
    const { outer, holes, ...props } = bd; // type, height, floors, roof, colours
    buildings.push({ ...props, ring, holes: (holes ?? []).map((h) => h.map(xz)) });
  }

  // Grid of building footprints, so trees never grow out of a roof.
  const CELL = 50;
  const grid = new Map();
  buildings.forEach((b, i) => {
    const xs = b.ring.map((p) => p[0]), zs = b.ring.map((p) => p[1]);
    for (let gx = Math.floor(Math.min(...xs) / CELL); gx <= Math.floor(Math.max(...xs) / CELL); gx++) {
      for (let gz = Math.floor(Math.min(...zs) / CELL); gz <= Math.floor(Math.max(...zs) / CELL); gz++) {
        const k = `${gx},${gz}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    }
  });
  const inBuilding = (x, z) => (grid.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`) ?? [])
    .some((i) => pointInRing(x, z, buildings[i].ring));

  const trees = [];
  const add = (t) => {
    if (trees.length >= maxTrees) return;
    if (!inside([t.x, t.z])) return;
    if (Math.hypot(t.x - home[0], t.z - home[1]) < CLEAR_RADIUS + t.radius) return;
    if (inBuilding(t.x, t.z)) return;
    trees.push(t);
  };

  // Mapped single trees.
  for (const t of data.trees ?? []) {
    const [x, z] = xz([t.lat, t.lon]);
    add(makeTree(x, z, mulberry32(hashId(t.id)), t.leaf));
  }
  // Tree rows: a tree every ~7 m along the line.
  for (const row of data.treeRows ?? []) {
    const rnd = mulberry32(hashId(row.id));
    const line = row.line.map(xz);
    for (let i = 1; i < line.length; i++) {
      const [x0, z0] = line[i - 1], [x1, z1] = line[i];
      const len = Math.hypot(x1 - x0, z1 - z0);
      for (let s = i === 1 ? 0 : 3.5; s < len; s += 6 + rnd() * 2) {
        add(makeTree(x0 + ((x1 - x0) * s) / len + (rnd() - 0.5), z0 + ((z1 - z0) * s) / len + (rnd() - 0.5), rnd, row.leaf));
      }
    }
  }
  // Woods: jittered grid inside the outer rings, outside the inner ones (clearings).
  for (const w of data.woods ?? []) {
    const rnd = mulberry32(hashId(w.id));
    const spacing = w.dense ? 7 : 10;
    const outers = w.outers.map((r) => r.map(xz));
    const inners = (w.inners ?? []).map((r) => ringTester(r.map(xz)));
    for (const ring of outers) {
      const within = ringTester(ring), xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]);
      const x0 = Math.max(Math.min(...xs), b.x0), x1 = Math.min(Math.max(...xs), b.x1);
      const z0 = Math.max(Math.min(...zs), b.z0), z1 = Math.min(Math.max(...zs), b.z1);
      for (let x = Math.floor(x0 / spacing) * spacing; x < x1; x += spacing) {
        for (let z = Math.floor(z0 / spacing) * spacing; z < z1; z += spacing) {
          const px = x + (rnd() - 0.5) * spacing * 0.8, pz = z + (rnd() - 0.5) * spacing * 0.8;
          const t = makeTree(px, pz, rnd, w.leaf);
          if (!within(px, pz) || inners.some((hole) => hole(px, pz))) continue;
          add(t);
        }
      }
    }
  }
  return { buildings, trees };
}
