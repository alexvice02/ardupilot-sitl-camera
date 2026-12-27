// Where trees and buildings stand. Pure and deterministic (fixed seed): the same world every run,
// so a pilot can learn landmarks. No three.js here, so it is testable in Node.
//
// Coordinates are scene coordinates in metres: x = East, z = South (North is -z), Home at (0, 0).

/** Small fast seeded PRNG (mulberry32). Returns () => number in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_SEED = 20261227;
export const CLEAR_RADIUS = 30;   // nothing inside this circle around the takeoff point

/** Uniform grid of circles for cheap "does this overlap anything placed already" checks. */
class Occupancy {
  constructor(cell = 20) { this.cell = cell; this.map = new Map(); }
  _key(i, j) { return `${i},${j}`; }
  overlaps(x, z, r) {
    const c = this.cell, i0 = Math.floor((x - r) / c) - 1, i1 = Math.floor((x + r) / c) + 1;
    const j0 = Math.floor((z - r) / c) - 1, j1 = Math.floor((z + r) / c) + 1;
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      for (const o of this.map.get(this._key(i, j)) ?? []) {
        if (Math.hypot(o.x - x, o.z - z) < o.r + r) return true;
      }
    }
    return false;
  }
  add(x, z, r) {
    const k = this._key(Math.floor(x / this.cell), Math.floor(z / this.cell));
    if (!this.map.has(k)) this.map.set(k, []);
    this.map.get(k).push({ x, z, r });
  }
}

/**
 * @returns {{ trees: Array<{x,z,height,radius,conifer,tint}>,
 *             buildings: Array<{x,z,width,depth,height,rotation,roof:'gable'|'flat',wallTint,roofTint}> }}
 * Footprint "radius" of a building is half its diagonal (used for spacing and the clear circle).
 */
/** Shared placing rules: no overlaps, trees not in buildings, only where allowed(x, z, r) says. */
function placer(rnd, allowed) {
  const range = (a, b) => a + (b - a) * rnd();
  const gauss = () => { // Box-Muller, mean 0, sd 1
    const u = Math.max(rnd(), 1e-9), v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const buildingsOcc = new Occupancy(30);
  const treesOcc = new Occupancy(10);
  const trees = [];
  const buildings = [];

  function addBuilding(x, z, rotation, tall) {
    const width = tall ? range(14, 24) : range(7, 12);
    const depth = tall ? range(12, 18) : range(6, 10);
    const height = tall ? 3 * Math.floor(range(3, 7)) : range(3, 5.5);
    const r = Math.hypot(width, depth) / 2;
    if (!allowed(x, z, r) || buildingsOcc.overlaps(x, z, r + 2)) return false;
    buildingsOcc.add(x, z, r + 2);
    buildings.push({
      x, z, width, depth, height, rotation,
      roof: tall ? 'flat' : 'gable',
      wallTint: rnd(), roofTint: rnd(),
    });
    return true;
  }

  function addTree(x, z, conifer) {
    const height = conifer ? range(9, 20) : range(6, 14);
    const radius = conifer ? height * range(0.18, 0.24) : height * range(0.3, 0.42);
    if (!allowed(x, z, radius)) return false;
    if (buildingsOcc.overlaps(x, z, radius)) return false;
    if (treesOcc.overlaps(x, z, radius * 0.6)) return false; // crowns may touch a little
    treesOcc.add(x, z, radius * 0.6);
    trees.push({ x, z, height, radius, conifer, tint: rnd() });
    return true;
  }

  return { range, gauss, addBuilding, addTree, trees, buildings };
}

/** Houses along a few parallel streets around (cx, cz); a few taller buildings near the centre; garden trees. */
function village(P, rnd, cx, cz, houses) {
  const { range, gauss, addBuilding, addTree } = P;
  const rot = range(0, Math.PI);
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const streets = 3 + Math.floor(rnd() * 3);
  let placed = 0;
  for (let attempt = 0; attempt < houses * 6 && placed < houses; attempt++) {
    const street = Math.floor(rnd() * streets) - (streets - 1) / 2;
    const along = gauss() * 70;
    const side = rnd() < 0.5 ? -1 : 1;
    const lx = along, lz = street * 45 + side * range(9, 14);
    const x = cx + lx * cos - lz * sin;
    const z = cz + lx * sin + lz * cos;
    const tall = Math.hypot(lx, lz) < 60 && rnd() < 0.25;
    if (addBuilding(x, z, -rot + (rnd() - 0.5) * 0.15, tall)) placed++;
  }
  for (let k = 0; k < houses; k++) addTree(cx + gauss() * 90, cz + gauss() * 90, false);
}

/** A dense patch of mostly conifers. */
function forest(P, rnd, cx, cz, count) {
  const sx = P.range(35, 90), sz = P.range(35, 90);
  let placed = 0;
  for (let attempt = 0; attempt < count * 4 && placed < count; attempt++) {
    if (P.addTree(cx + P.gauss() * sx, cz + P.gauss() * sz, rnd() < 0.75)) placed++;
  }
}

/** A straight row of trees from (x0, z0). */
function shelterbelt(P, rnd, x0, z0) {
  const dir = P.range(0, Math.PI), len = P.range(200, 600);
  const dx = Math.cos(dir), dz = Math.sin(dir);
  for (let s = 0; s < len; s += P.range(6, 9)) P.addTree(x0 + dx * s + P.gauss(), z0 + dz * s + P.gauss(), rnd() < 0.2);
}

/**
 * The made-up world around Home: a 4 x 4 km square (see generateChunk for beyond it).
 * @returns {{ trees: Array<{x,z,height,radius,conifer,tint}>,
 *             buildings: Array<{x,z,width,depth,height,rotation,roof:'gable'|'flat',wallTint,roofTint}> }}
 */
export function generateLayout({ seed = DEFAULT_SEED, size = 4000, clearRadius = CLEAR_RADIUS } = {}) {
  const rnd = mulberry32(seed);
  const half = size / 2 - 20;
  const P = placer(rnd, (x, z, r) => Math.abs(x) < half - r && Math.abs(z) < half - r && Math.hypot(x, z) > clearRadius + r);
  const { range, gauss, addTree, trees, buildings } = P;

  const polar = (rMin, rMax) => {
    const a = range(0, 2 * Math.PI), r = range(rMin, rMax);
    return [r * Math.sin(a), -r * Math.cos(a)];
  };

  // Villages: houses along a few parallel streets, slightly irregular. The first one is close to Home.
  const villages = [[150, 260, 45], [350, 700, 60], [700, 1300, 70], [900, 1600, 50], [1100, 1800, 40]];
  for (const [rMin, rMax, houses] of villages) village(P, rnd, ...polar(rMin, rMax), houses);

  // Forests: dense patches, mostly conifers.
  const forests = [[120, 400, 160], [250, 600, 220], [500, 1000, 260], [600, 1400, 220], [900, 1800, 200], [300, 900, 180]];
  for (const [rMin, rMax, count] of forests) forest(P, rnd, ...polar(rMin, rMax), count);

  // Shelterbelts: straight rows of trees, a classic of open farmland.
  for (let k = 0; k < 8; k++) shelterbelt(P, rnd, ...polar(80, 1500));

  // Lone trees in the fields, denser near Home where most flying happens.
  for (let k = 0; k < 350; k++) {
    const r = 40 + Math.abs(gauss()) * 500;
    const a = range(0, 2 * Math.PI);
    addTree(r * Math.sin(a), -r * Math.cos(a), rnd() < 0.3);
  }

  return { trees, buildings };
}

export const CHUNK_SIZE = 2000;

/**
 * The made-up world beyond the 4 x 4 km square: a 2 x 2 km chunk (ci, cj) covering
 * x in [ci, ci+1) * 2000 and z in [cj, cj+1) * 2000, with its own seed so it is the same every visit.
 * The four chunks around Home (ci, cj in {-1, 0}) are generateLayout's area and are not generated here.
 */
export function generateChunk(ci, cj, { seed = DEFAULT_SEED, size = CHUNK_SIZE } = {}) {
  const rnd = mulberry32((seed ^ Math.imul(ci, 73856093) ^ Math.imul(cj, 19349663)) >>> 0);
  const x0 = ci * size, z0 = cj * size;
  const P = placer(rnd, (x, z, r) => x - r > x0 + 5 && x + r < x0 + size - 5 && z - r > z0 + 5 && z + r < z0 + size - 5
    && Math.hypot(x, z) > CLEAR_RADIUS + r);
  const at = (margin) => [x0 + margin + rnd() * (size - 2 * margin), z0 + margin + rnd() * (size - 2 * margin)];
  const villages = rnd() < 0.55 ? 1 : rnd() < 0.3 ? 2 : 0;
  for (let k = 0; k < villages; k++) village(P, rnd, ...at(250), 30 + Math.floor(rnd() * 35));
  const forests = 1 + Math.floor(rnd() * 3);
  for (let k = 0; k < forests; k++) forest(P, rnd, ...at(150), 120 + Math.floor(rnd() * 140));
  for (let k = 0; k < 3; k++) shelterbelt(P, rnd, ...at(100));
  for (let k = 0; k < 120; k++) P.addTree(...at(10), rnd() < 0.3);
  return { trees: P.trees, buildings: P.buildings };
}
