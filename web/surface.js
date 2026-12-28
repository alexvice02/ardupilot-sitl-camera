// What the map says about the ground, in scene metres: roads with their real edges (web/roadfit.js),
// sports pitches with their lines, and the small things that stand there. No three.js, no canvas:
// web/surface-worker.js draws it into textures, web/street-layer.js builds the 3D things.

import { geoToNed } from './frames.js';
import { pointInRing } from './osm.js';

/** Usual width by kind of road, m. */
const WIDTH = {
  motorway: 11, trunk: 11, primary: 10, secondary: 9, tertiary: 8, residential: 6, unclassified: 6, living_street: 5, busway: 7,
  service: 4, track: 3, pedestrian: 5, cycleway: 2.2, footway: 2, path: 1.5, bridleway: 1.5,
};
const LANE = 3.3;
/** Streets proper: their edges can be found in the photo, and they carry lane lines. */
const STREET = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified']);
const MARKED = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

/** Answer of /api/osm?kind=ground -> the same in scene metres (x East, z South). */
export function groundToScene(data, origin) {
  const xz = ([lat, lon]) => { const [n, e] = geoToNed(origin, lat, lon); return [e, -n]; };
  const roads = data.roads.map((r) => {
    const kind = r.kind.replace('_link', ''), base = WIDTH[kind] ?? 3;
    const width = r.lanes && STREET.has(kind) ? r.lanes * LANE + 0.6 : r.width && r.width < 30 ? r.width : r.oneway && base > 6 ? base * 0.75 : base;
    return {
      ...r, kind, line: r.line.map(xz), width, street: STREET.has(kind) && !r.area, marked: MARKED.has(kind) && !r.kind.endsWith('_link') && !r.junction && !r.area,
      surface: r.surface ?? (kind === 'path' || kind === 'track' ? 'loose' : 'hard'),
    };
  });
  return {
    roads,
    areas: data.areas.map((a) => ({ ...a, ring: a.ring.map(xz) })),
    barriers: data.barriers.map((b) => ({ ...b, line: b.line.map(xz) })),
    points: data.points.map((p) => { const [x, z] = xz(p.at); return { ...p, x, z }; }),
  };
}

export const areaOf = (ring) => Math.abs(ring.reduce((s, [x, z], i) => { const [u, v] = ring[(i + 1) % ring.length]; return s + x * v - u * z; }, 0)) / 2;

/** Smallest rectangle around a ring: centre, unit direction of the long side, length >= width, fill = share covered. */
export function boxOf(ring) {
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length], len = Math.hypot(bx - ax, bz - az);
    if (len < 0.5) continue;
    const dx = (bx - ax) / len, dz = (bz - az) / len, u = ring.map(([x, z]) => x * dx + z * dz), v = ring.map(([x, z]) => -x * dz + z * dx);
    const u0 = Math.min(...u), u1 = Math.max(...u), v0 = Math.min(...v), v1 = Math.max(...v), a = (u1 - u0) * (v1 - v0);
    if (best && a >= best.a) continue;
    const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2, along = u1 - u0 >= v1 - v0;
    best = { a, x: cu * dx - cv * dz, z: cu * dz + cv * dx, dx: along ? dx : -dz, dz: along ? dz : dx, length: Math.max(u1 - u0, v1 - v0), width: Math.min(u1 - u0, v1 - v0) };
  }
  return best && { ...best, fill: areaOf(ring) / best.a };
}

const seg = (...p) => ({ line: p });
const rect = (x0, y0, x1, y1) => seg([x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]);
const arc = (cx, cy, r, a0, a1) => ({ line: Array.from({ length: 25 }, (_, i) => { const a = a0 + ((a1 - a0) * i) / 24; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; }) });
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Lines and gear of one court centred at 0, 0; x along it. l, w: the court itself. */
const COURTS = {
  soccer(l, w) {
    const k = clamp(w / 64, 0.35, 1.05), out = [rect(-l / 2, -w / 2, l / 2, w / 2), seg([0, -w / 2], [0, w / 2]), arc(0, 0, 9.15 * k, 0, 2 * Math.PI)];
    for (const s of [-1, 1]) {
      const e = (s * l) / 2, a = Math.acos(5.5 / 9.15);
      const half = Math.min(20.16 * k, 0.34 * w);
      out.push(rect(e, -half, e - s * (half * 16.5) / 20.16, half));
      if (w > 40) out.push(rect(e, -9.16 * k, e - s * 5.5 * k, 9.16 * k), arc(e - s * 11 * k, 0, 9.15 * k, s > 0 ? Math.PI - a : -a, s > 0 ? Math.PI + a : a));
    }
    const goal = w > 45 ? [7.32, 2.44] : [3, 2];
    return { lines: out, gear: [-1, 1].map((s) => ({ kind: 'goal', x: (s * l) / 2, y: 0, turn: s, width: goal[0], height: goal[1] })) };
  },
  tennis() {
    const l = 11.885, w = 5.485, s = 4.115, b = 6.4;
    return { lines: [rect(-l, -w, l, w), seg([-l, -s], [l, -s]), seg([-l, s], [l, s]), seg([-b, -s], [-b, s]), seg([b, -s], [b, s]), seg([-b, 0], [b, 0])], gear: [{ kind: 'net', x: 0, y: 0, width: 12.8, height: 1.0, from: 0 }] };
  },
  basketball(l, w) {
    const k = w / 15, out = [rect(-l / 2, -w / 2, l / 2, w / 2), seg([0, -w / 2], [0, w / 2]), arc(0, 0, 1.8 * k, 0, 2 * Math.PI)];
    for (const s of [-1, 1]) {
      const e = (s * l) / 2, c = s > 0 ? Math.PI : 0;
      out.push(rect(e, -2.45 * k, e - s * 5.8 * k, 2.45 * k), arc(e - s * 5.8 * k, 0, 1.8 * k, c - Math.PI / 2, c + Math.PI / 2), arc(e - s * 1.575 * k, 0, 6.75 * k, c - 1.35, c + 1.35));
    }
    return { lines: out, gear: [-1, 1].map((s) => ({ kind: 'hoop', x: (s * l) / 2, y: 0, turn: s })) };
  },
  volleyball(l, w) { return { lines: [rect(-l / 2, -w / 2, l / 2, w / 2), seg([-3, -w / 2], [-3, w / 2]), seg([3, -w / 2], [3, w / 2])], gear: [{ kind: 'net', x: 0, y: 0, width: w + 1, height: 2.43, from: 1.43 }] }; },
  posts(l) { return { lines: [], gear: [-1, 1].map((s) => ({ kind: 'posts', x: (s * l) / 2, y: 0, turn: s })) }; },
};

/** Real size [length, width] and the least/largest rectangle that can hold one, by sport. */
const SIZES = { tennis: [23.77, 10.97], basketball: [28, 15], volleyball: [18, 9] };

/**
 * Courts inside a pitch area: [{ lines: [[x, z], ...][], gear: [{kind, x, z, dx, dz, ...}] }] in the scene.
 * Nothing when the outline doesn't look like a court of that sport (an oval, a whole sports ground...).
 */
export function pitchCourts(area) {
  const box = boxOf(area.ring);
  const sport = String(area.sport ?? '').split(';').map((s) => ({ netball: 'basketball', streetball: 'basketball', multi: 'basketball', football: 'soccer', futsal: 'soccer', beachvolleyball: 'volleyball', rugby: 'posts', rugby_union: 'posts', rugby_league: 'posts' }[s] ?? s)).find((s) => COURTS[s]);
  if (!box || !sport || box.fill < 0.93) return [];
  let l = box.length, w = box.width, nx = 1, ny = 1, courts = [];
  if (sport === 'soccer') {
    if (w < 9 || l > 125 || l / w > 2.6) return [];
    const inset = w > 45 ? 1.5 : 0.4;
    l -= 2 * inset; w -= 2 * inset;
  } else if (sport === 'posts') {
    if (l < 60) return [];
  } else {
    const [L, W] = SIZES[sport];
    if (l * w < 0.45 * L * W) return [];
    // Courts lie side by side: across the area (usual) or along it.
    const fit = (a, b) => [Math.max(1, Math.floor((a + 2) / (L + 6))), Math.max(1, Math.floor((b + 2) / (W + 3)))];
    const straight = fit(l, w), turned = fit(w, l);
    const use = w >= L * 0.95 && turned[0] * turned[1] > straight[0] * straight[1];
    [nx, ny] = use ? [turned[1], turned[0]] : straight;
    if (nx * ny > 12) return [];
    const cellL = use ? w / ny : l / nx, cellW = use ? l / nx : w / ny, k = sport === 'tennis' ? 1 : Math.min(1, (cellL - 0.6) / L, (cellW - 0.6) / W);
    if (sport === 'tennis' && (cellL < L || cellW < W)) return [];
    courts = [];
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) courts.push({ x: ((i + 0.5) / nx - 0.5) * box.length, y: ((j + 0.5) / ny - 0.5) * box.width, turn: use, l: L * k, w: W * k });
  }
  if (!courts.length) courts = [{ x: 0, y: 0, turn: false, l, w }];
  const { dx, dz } = box, put = (x, y) => [box.x + x * dx - y * dz, box.z + x * dz + y * dx];
  return courts.map((c) => {
    const { lines, gear } = COURTS[sport](c.l, c.w), at = ([x, y]) => (c.turn ? put(c.x - y, c.y + x) : put(c.x + x, c.y + y));
    return {
      lines: lines.map((s) => s.line.map(at)),
      gear: gear.map((g) => {
        const [x, z] = at([g.x, g.y]), s = g.turn ?? 1; // direction: out of the field
        return { ...g, x, z, dx: s * (c.turn ? -dz : dx), dz: s * (c.turn ? dx : dz) };
      }),
    };
  });
}

/** Share of points inside the ring that lie on a thin bright line in the photo: painted pitches have some already. */
export function lineShare(ring, photo) {
  const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]), light = (x, z) => { const c = photo(x, z); return c ? 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2] : null; };
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs), step = Math.max(0.4, Math.sqrt(((x1 - x0) * (z1 - z0)) / 40000));
  let on = 0, all = 0;
  for (let x = x0; x < x1; x += step) {
    for (let z = z0; z < z1; z += step) {
      if (!pointInRing(x, z, ring)) continue;
      const c = light(x, z);
      if (c === null) continue;
      all++;
      for (const [dx, dz] of [[1.4, 0], [0, 1.4], [1, 1], [1, -1]]) {
        const a = light(x + dx, z + dz), b = light(x - dx, z - dz);
        if (a !== null && b !== null && c - Math.max(a, b) > 7 + 0.05 * c) { on++; break; }
      }
    }
  }
  return all > 50 ? on / all : null;
}

/** Mean photo colour inside a ring (about 200 samples), or null. */
export function meanColour(ring, photo) {
  const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]), sum = [0, 0, 0];
  const x0 = Math.min(...xs), dx = (Math.max(...xs) - x0) / 15, z0 = Math.min(...zs), dz = (Math.max(...zs) - z0) / 15;
  let n = 0;
  for (let i = 0; i < 15; i++) for (let j = 0; j < 15; j++) {
    const x = x0 + (i + 0.5) * dx, z = z0 + (j + 0.5) * dz, c = pointInRing(x, z, ring) ? photo(x, z) : null;
    if (c) { n++; for (let k = 0; k < 3; k++) sum[k] += c[k]; }
  }
  return n ? sum.map((v) => v / n) : null;
}

/** Would this pitch have painted lines, and are they missing in the photo? 0 = don't draw, else how strong. */
export function lineStrength(area, photo) {
  const c = meanColour(area.ring, photo), share = lineShare(area.ring, photo), box = boxOf(area.ring);
  if (!c || share === null || share > 0.12) return 0;
  const [r, g, b] = c, bare = area.surface === 'loose' || (r - b > 22 && r - g < 30 && r > 105); // sand, clay, trodden earth
  if (bare) return 0;
  if (/soccer|football|futsal/.test(area.sport ?? '') && box.width < 40 && area.surface !== 'hard' && !(r - g > 30)) return 0; // a yard, not a stadium
  return 0.8;
}

/** Countries that drive on the left (roughly, by boxes). */
export const drivesLeft = (lat, lon) => [
  [-48, -10, 110, 180], [49.8, 61, -11, 1.8], [30, 46, 129.5, 146], [6, 30, 68, 89], [-35, -17, 16, 41], [-9, 6.5, 95, 125],
].some(([s, n, w, e]) => lat > s && lat < n && lon > w && lon < e);

const CELL = 40;
/** Streets by place: which way does the traffic go here? */
export class RoadIndex {
  constructor(left) { this.left = left; this.cells = new Map(); this.fields = new Map(); }

  /** @param roads, fields  see web/surface-worker.js */
  add(key, roads, fields = []) {
    this.fields.set(key, fields.map((ring) => ({ ring, b: [Math.min(...ring.map((p) => p[0])), Math.min(...ring.map((p) => p[1])), Math.max(...ring.map((p) => p[0])), Math.max(...ring.map((p) => p[1]))] })));
    const grid = new Map();
    for (const r of roads) {
      if (!r.street && r.kind !== 'service' && r.kind !== 'living_street') continue;
      for (let i = 1; i < r.line.length; i++) {
        const [ax, az] = r.line[i - 1], [bx, bz] = r.line[i], len = Math.hypot(bx - ax, bz - az);
        if (!len) continue;
        const s = { ax, az, dx: (bx - ax) / len, dz: (bz - az) / len, len, oneway: r.oneway, street: r.street, reach: r.width / 2 + 3 };
        const seen = new Set();
        for (let t = 0; ; t = Math.min(len, t + CELL / 2)) {
          const k = `${Math.floor((ax + s.dx * t) / CELL)},${Math.floor((az + s.dz * t) / CELL)}`;
          if (!seen.has(k)) { seen.add(k); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(s); }
          if (t >= len) break;
        }
      }
    }
    this.cells.set(key, grid);
  }

  remove(key) { this.cells.delete(key); this.fields.delete(key); }

  /** Playing fields and carriageways: no tree grows there, whatever its shadow in the photo looks like. */
  open(x, z) {
    for (const list of this.fields.values()) for (const { b, ring } of list) if (x > b[0] && x < b[2] && z > b[1] && z < b[3] && pointInRing(x, z, ring)) return true;
    const k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    for (const grid of this.cells.values()) for (const s of grid.get(k) ?? []) {
      if (!s.street) continue;
      const along = (x - s.ax) * s.dx + (z - s.az) * s.dz, side = Math.abs(-(x - s.ax) * s.dz + (z - s.az) * s.dx);
      if (along > 0 && along < s.len && side < s.reach - 4) return true; // 1 m less than half the width
    }
    return false;
  }

  /** Direction of travel for something standing at x, z along axis `a`; null when no road tells. */
  heading(x, z, a) {
    const ux = Math.cos(a), uz = Math.sin(a), i0 = Math.floor(x / CELL), j0 = Math.floor(z / CELL);
    let best = null;
    for (const grid of this.cells.values()) for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) {
      for (const s of grid.get(`${i},${j}`) ?? []) {
        const along = (x - s.ax) * s.dx + (z - s.az) * s.dz, side = -(x - s.ax) * s.dz + (z - s.az) * s.dx; // side > 0: right of the line
        if (along < -5 || along > s.len + 5 || Math.abs(side) > s.reach || Math.abs(ux * s.dx + uz * s.dz) < 0.9) continue;
        if (!best || Math.abs(side) < Math.abs(best.side)) best = { ...s, side };
      }
    }
    if (!best || (!best.oneway && Math.abs(best.side) < 0.4)) return null;
    const forward = best.oneway ? best.oneway > 0 : best.side > 0 !== this.left;
    return Math.atan2(forward ? best.dz : -best.dz, forward ? best.dx : -best.dx);
  }
}
