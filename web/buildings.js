// OpenStreetMap outlines -> building geometry: walls, pitched or flat roofs, balconies, chimneys.
// What the map doesn't say (most buildings are just an outline) is guessed from type, size and shape, the
// same way every run. Windows, doors and wall textures are painted by the shader in web/buildings-layer.js
// from the numbers stored with each vertex. Pure code apart from three.js's polygon triangulation.

import { ShapeUtils, Vector2 } from 'three';

/** Facade styles, also used by the shader. */
export const STYLE = { PLAIN: 0, HOUSE: 1, PANEL: 2, BRICK: 3, PUBLIC: 4, OFFICE: 5, WORK: 6, GARAGE: 7, SHOP: 8, BALCONY: 9, PITCHED: 10, FLAT: 11 };

const kinds = (s) => new Set(s.split(' '));
const SMALL = kinds('garage shed hut cabin greenhouse container kiosk toilets service transformer_tower');
const HOUSE = kinds('house detached semidetached_house terrace bungalow farm allotment_house static_caravan');
const APARTMENTS = kinds('apartments dormitory hotel');
const WORK = kinds('industrial warehouse barn hangar manufacture farm_auxiliary stable cowshed sty storage_tank depot');
const SHOP = kinds('retail supermarket');
const OFFICE = kinds('office commercial');
const PUBLIC = kinds('school kindergarten hospital public civic university college government church chapel cathedral train_station fire_station');

const WALLS = {
  house: ['#e6dcc6', '#d8c8a8', '#efe8da', '#dcc39a', '#c9a98a', '#b08470', '#a5705c', '#d9d5cb', '#cfd6cf'],
  panel: ['#cfcac0', '#c4c3bd', '#d8d0c0', '#bfc4c6', '#d4c6b2'], brick: ['#b08a76', '#c4a585', '#cdbb9d', '#a5705c', '#d3cbbb'],
  public: ['#d9d2c2', '#e2d9b8', '#c9ccc8', '#d5c0a4'], office: ['#aeb6bd', '#c5c9cb', '#8f9aa3'], work: ['#b4b9bc', '#9fa9ae', '#c3c0b6', '#8fa0ab'],
  small: ['#a59c8d', '#94918a', '#b3a08a', '#9c7a69'], shop: ['#d2d0ca', '#c7bda9', '#b7bfc4'],
};
const ROOFS = { pitched: ['#7d4436', '#8a5140', '#5b5d60', '#6d6f70', '#6a3f35', '#8d8f8e', '#4f5a52'], flat: ['#74767a', '#66686b', '#85868a', '#5c5d5f'] };

export function hashStr(id) {
  let h = 2166136261;
  for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
/** Signed area in the x/z plane. */
export const ringArea = (r) => r.reduce((a, [x1, z1], i) => { const [x2, z2] = r[(i + 1) % r.length]; return a + x1 * z2 - x2 * z1; }, 0) / 2;

const inRing = (x, z, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
};

/** Type, floors, height, roof and colours of a building. */
export function describe(b, area = Math.abs(ringArea(b.ring))) {
  const h = hashStr(b.id), pick = (list, shift) => list[(h >>> shift) % list.length];
  const k = b.kind, levels = b.levels ?? null;
  let type;
  if (k === 'roof' || k === 'carport') type = 'canopy';
  else if (k === 'garages') type = 'garages';
  else if (SMALL.has(k) || area < 30) type = 'small';
  else if (APARTMENTS.has(k) || (levels >= 4 && !PUBLIC.has(k) && !OFFICE.has(k) && !WORK.has(k) && !SHOP.has(k))) type = 'apartments';
  else if (HOUSE.has(k) || ((k === 'yes' || k === 'residential') && area < 280)) type = 'house';
  else if (k === 'residential') type = 'apartments';
  else if (WORK.has(k)) type = 'work';
  else if (SHOP.has(k)) type = 'shop';
  else if (OFFICE.has(k)) type = 'office';
  else if (PUBLIC.has(k)) type = 'public';
  else type = area > 1500 ? 'work' : 'public';

  const guess = { canopy: 1, garages: 1, small: 1, house: area > 110 && h % 3 === 0 ? 2 : 1, apartments: area < 300 ? 3 : 5, work: 1, shop: 1, office: 4, public: area > 500 ? 2 : 1 }[type];
  const floors = Math.max(1, Math.min(60, Math.round(levels ?? guess)));
  const floorH = { canopy: 3, garages: 2.5, small: 2.4, house: 2.9, apartments: 2.9, work: 6.5, shop: 4.8, office: 3.5, public: 3.5 }[type];
  const wallHeight0 = type === 'work' && levels ? floors * 4 : floors * floorH + (type === 'house' || type === 'apartments' || type === 'public' ? 0.5 : 0);

  let roof = { flat: 'flat', gabled: 'gabled', 'half-hipped': 'hipped', hipped: 'hipped', pyramidal: 'hipped', gambrel: 'gabled', mansard: 'hipped', saltbox: 'gabled' }[b.roofShape];
  roof ??= type === 'house' ? (h % 5 < 3 ? 'gabled' : 'hipped')
    : type === 'small' ? (h % 2 ? 'gabled' : 'flat')
      : type === 'work' && area < 2500 ? 'gabled'
        : type === 'apartments' && floors <= 3 ? 'hipped'
          : k === 'church' || k === 'chapel' ? 'gabled' : 'flat';
  const pitch = (k === 'church' || k === 'chapel' ? 45 : type === 'work' ? 9 : type === 'small' ? 22 : 28 + (h >>> 6) % 10) * (Math.PI / 180);

  const brick = b.material === 'brick' || (type === 'apartments' && b.material !== 'concrete' && b.material !== 'panel' && (h >>> 5) % 5 < 2);
  const style = { canopy: STYLE.PLAIN, garages: STYLE.GARAGE, small: k === 'garage' ? STYLE.GARAGE : STYLE.PLAIN, house: STYLE.HOUSE, apartments: brick ? STYLE.BRICK : STYLE.PANEL, work: STYLE.WORK, shop: STYLE.SHOP, office: STYLE.OFFICE, public: STYLE.PUBLIC }[type];
  const palette = type === 'apartments' ? (brick ? 'brick' : 'panel') : type === 'canopy' || type === 'garages' ? 'small' : type;
  return {
    type, style, floors, roof, pitch, seed: h % 1009,
    // A mapped height includes the roof; the builder subtracts a pitched one.
    totalHeight: b.tagHeight ?? null, wallHeight: b.tagHeight ?? wallHeight0,
    wallColour: b.wallColour ?? pick(WALLS[palette], 9), roofColour: b.roofColour ?? pick(roof === 'flat' ? ROOFS.flat : ROOFS.pitched, 14),
  };
}

/**
 * Split a building outline with right angles (rectangle, L, T, ...) into rectangles that cover it and may
 * overlap: a roof on each gives the usual crossing roofs. Null if the outline isn't that regular.
 * @returns {{ ux, uz, rects: Array<{u0, u1, v0, v1}> } | null}  u = x*ux + z*uz, v = -x*uz + z*ux
 */
export function roofRects(ring) {
  let best = 0, ux = 1, uz = 0;
  ring.forEach(([ax, az], i) => {
    const [bx, bz] = ring[(i + 1) % ring.length], len = Math.hypot(bx - ax, bz - az);
    if (len > best) { best = len; ux = (bx - ax) / len; uz = (bz - az) / len; }
  });
  if (!best) return null;
  const uv = ring.map(([x, z]) => [x * ux + z * uz, -x * uz + z * ux]);
  const us = uv.map((p) => p[0]), vs = uv.map((p) => p[1]);
  const box = { u0: Math.min(...us), u1: Math.max(...us), v0: Math.min(...vs), v1: Math.max(...vs) };
  // Nearly a rectangle (small bays, slightly skewed): one roof over all of it.
  if (Math.abs(ringArea(ring)) > 0.88 * (box.u1 - box.u0) * (box.v1 - box.v0)) return { ux, uz, rects: [box] };
  const square = uv.every((p, i) => {
    const q = uv[(i + 1) % uv.length], du = Math.abs(q[0] - p[0]), dv = Math.abs(q[1] - p[1]);
    return Math.min(du, dv) <= Math.max(0.3, 0.17 * Math.max(du, dv));
  });
  if (!square) return null;
  const snap = (vals) => {
    const out = [];
    for (const v of [...vals].sort((a, b) => a - b)) if (!out.length || v - out[out.length - 1] > 0.8) out.push(v);
    return out;
  };
  const gu = snap(us), gv = snap(vs), nu = gu.length - 1, nv = gv.length - 1;
  if (nu < 1 || nv < 1 || nu > 9 || nv > 9) return null;
  const inside = (i, j) => inRing((gu[i] + gu[i + 1]) / 2, (gv[j] + gv[j + 1]) / 2, uv);
  const open = new Set();
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) if (inside(i, j)) open.add(i * 16 + j);
  const solid = new Set(open), rects = [];
  while (open.size && rects.length < 6) {
    let top = null;
    for (let i0 = 0; i0 < nu; i0++) for (let j0 = 0; j0 < nv; j0++) {
      let jMax = nv;
      for (let i1 = i0; i1 < nu; i1++) {
        let j1 = j0;
        while (j1 < jMax && solid.has(i1 * 16 + j1)) j1++;
        jMax = j1;
        if (jMax === j0) break;
        const area = (gu[i1 + 1] - gu[i0]) * (gv[jMax] - gv[j0]);
        if (top && area <= top.area) continue;
        let fresh = false;
        for (let i = i0; i <= i1 && !fresh; i++) for (let j = j0; j < jMax; j++) if (open.has(i * 16 + j)) { fresh = true; break; }
        if (fresh) top = { area, i0, i1, j0, j1: jMax };
      }
    }
    if (!top) break;
    for (let i = top.i0; i <= top.i1; i++) for (let j = top.j0; j < top.j1; j++) open.delete(i * 16 + j);
    rects.push({ u0: gu[top.i0], u1: gu[top.i1 + 1], v0: gv[top.j0], v1: gv[top.j1] });
  }
  return { ux, uz, rects };
}

const LOW = -1000; // "down to the ground": replaced by the real height in placeBuildings

/** Growing vertex buffers. pos.y is relative to the building's ground floor until placed. */
class Mesh {
  constructor() { this.n = 0; this._alloc(4096); }
  _alloc(cap) {
    const grow = (Type, k, old) => { const a = new Type(cap * k); if (old) a.set(old); return a; };
    this.cap = cap;
    this.pos = grow(Float32Array, 3, this.pos); this.nor = grow(Int8Array, 4, this.nor); this.col = grow(Uint8Array, 4, this.col);
    this.face = grow(Float32Array, 4, this.face); this.info = grow(Float32Array, 4, this.info);
  }
  v(p, n, c, f, s) {
    if (this.n === this.cap) this._alloc(this.cap * 2);
    const i = this.n++;
    this.pos.set(p, i * 3); this.nor.set([n[0] * 127, n[1] * 127, n[2] * 127, 0], i * 4); this.col.set(c, i * 4);
    this.face.set(f, i * 4); this.info.set(s, i * 4);
  }
  /** Triangle whose front looks along n, whatever the order of its corners. */
  tri(P, n, c, F, s) {
    const [a, b, d] = P;
    const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], g = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    const front = (e[1] * g[2] - e[2] * g[1]) * n[0] + (e[2] * g[0] - e[0] * g[2]) * n[1] + (e[0] * g[1] - e[1] * g[0]) * n[2] >= 0;
    for (const i of front ? [0, 1, 2] : [0, 2, 1]) this.v(P[i], n, c, F[i], s);
  }
  quad(P, n, c, F, s) {
    this.tri([P[0], P[1], P[2]], n, c, [F[0], F[1], F[2]], s);
    this.tri([P[0], P[2], P[3]], n, c, [F[0], F[2], F[3]], s);
  }
  /** Upright box around (x, z): half sizes a along (ux, uz) and b across. */
  box(x, z, ux, uz, a, b, y0, y1, c, s) {
    const P = (i, j, y) => [x + ux * a * i - uz * b * j, y, z + uz * a * i + ux * b * j];
    const f = (u, y) => [u, y, 0, 0];
    for (const [i, j, i2, j2, n, w] of [[-1, -1, 1, -1, [uz, 0, -ux], a], [-1, 1, 1, 1, [-uz, 0, ux], a], [-1, -1, -1, 1, [-ux, 0, -uz], b], [1, -1, 1, 1, [ux, 0, uz], b]]) {
      this.quad([P(i, j, y0), P(i2, j2, y0), P(i2, j2, y1), P(i, j, y1)], n, c, [f(0, 0), f(2 * w, 0), f(2 * w, y1 - y0), f(0, y1 - y0)], s);
    }
    this.quad([P(-1, -1, y1), P(1, -1, y1), P(1, 1, y1), P(-1, 1, y1)], [0, 1, 0], c, [f(0, 0), f(0, 0), f(0, 0), f(0, 0)], s);
  }
}

/** Pitched roof over a rectangle; returns the ridge height above the walls. */
function pitchedRoof(m, frame, r, y, d, colour, wall, info) {
  const { ux, uz } = frame;
  let { u0, u1, v0, v1 } = r;
  let P = (u, v, h) => [u * ux - v * uz, h, u * uz + v * ux], N = (nu, ny, nv) => [nu * ux - nv * uz, ny, nu * uz + nv * ux];
  if (v1 - v0 > u1 - u0) { // ridge along the longer side
    [u0, u1, v0, v1] = [v0, v1, u0, u1];
    const p = P, n = N;
    P = (u, v, h) => p(v, u, h); N = (nu, ny, nv) => n(nv, ny, nu);
  }
  const half = (v1 - v0) / 2, mid = (v0 + v1) / 2, centre = P((u0 + u1) / 2, mid, 0), tan = Math.min(Math.tan(d.pitch), 5 / half), over = d.type === 'small' ? 0.2 : 0.45;
  const top = y + half * tan, eave = y - over * tan, k = Math.hypot(1, tan), ny = 1 / k, ns = tan / k;
  const a = u0 - over, b = u1 + over, c = v0 - over, e = v1 + over, slope = (half + over) * k;
  const s = [STYLE.PITCHED, ...info];
  const f = (u, w) => [u, w, centre[0], centre[2]]; // the shader takes the photo from around the centre
  if (d.roof === 'hipped') {
    const in_ = half + over, r0 = a + in_, r1 = Math.max(r0, b - in_); // r0 = r1: a pyramid
    for (const [v, n] of [[c, -1], [e, 1]]) m.quad([P(a, v, eave), P(b, v, eave), P(r1, mid, top), P(r0, mid, top)], N(0, ny, n * ns), colour, [f(a, 0), f(b, 0), f(r1, slope), f(r0, slope)], s);
    for (const [u, q, n] of [[a, r0, -1], [b, r1, 1]]) m.tri([P(u, c, eave), P(u, e, eave), P(q, mid, top)], N(n * ns, ny, 0), colour, [f(c, 0), f(e, 0), f(mid, slope)], s);
  } else {
    for (const [v, n] of [[c, -1], [e, 1]]) m.quad([P(a, v, eave), P(b, v, eave), P(b, mid, top), P(a, mid, top)], N(0, ny, n * ns), colour, [f(a, 0), f(b, 0), f(b, slope), f(a, slope)], s);
    const g = [0, 0, 0, 0];
    for (const [u, n] of [[u0, -1], [u1, 1]]) m.tri([P(u, v0, y), P(u, v1, y), P(u, mid, top)], N(n, 0, 0), wall, [g, g, g], [STYLE.PLAIN, ...info]);
  }
  return { height: half * tan, chimney: P(u0 + (u1 - u0) * 0.3, mid + half * 0.35, 0), y: top - half * 0.35 * tan };
}

/**
 * @param {Array} buildings  from osmToScene
 * @param {(css: string) => [number, number, number]} rgb  CSS colour -> linear 0..255
 * @returns {{ mesh, items: Array<{ start, end, ring }> }}  heights still relative; see placeBuildings
 */
export function buildBuildings(buildings, rgb) {
  const m = new Mesh(), items = [];
  for (const b of buildings) {
    const start = m.n, area = Math.abs(ringArea(b.ring));
    if (area < 1) continue;
    const d = describe(b, area), info = [d.seed, d.floors];
    const wall = [...rgb(d.wallColour), 255], roofC = [...rgb(d.roofColour), 255];
    // Outer ring one way round, holes the other => wall normals face outwards.
    const outer = ringArea(b.ring) > 0 ? [...b.ring].reverse() : b.ring;
    const holes = (b.holes ?? []).filter((r) => r.length >= 3).map((r) => (ringArea(r) < 0 ? [...r].reverse() : r));

    const frame = d.roof === 'flat' || holes.length ? null : roofRects(outer);
    let H = d.wallHeight;
    if (frame && d.totalHeight) {
      const r = frame.rects[0], half = Math.min(r.u1 - r.u0, r.v1 - r.v0) / 2;
      H = Math.max(2.2, d.totalHeight - Math.min(half * Math.tan(d.pitch), 5));
    }
    const contour = outer.map(([x, z]) => new Vector2(x, z)), holeV = holes.map((r) => r.map(([x, z]) => new Vector2(x, z)));
    const all = [...contour, ...holeV.flat()], faces = ShapeUtils.triangulateShape(contour, holeV);
    const cap = (y, n, style) => { for (const t of faces) m.tri(t.map((i) => [all[i].x, y, all[i].y]), n, roofC, t.map((i) => [all[i].x, all[i].y, 0, 0]), [style, ...info, 0]); };

    if (d.type === 'canopy') {
      cap(H, [0, 1, 0], STYLE.FLAT);
      cap(H - 0.2, [0, -1, 0], STYLE.PLAIN);
      for (const [x, z] of outer.slice(0, 12)) m.box(x, z, 1, 0, 0.08, 0.08, LOW, H - 0.1, wall, [STYLE.PLAIN, ...info, 0]);
      items.push({ start, end: m.n, ring: outer });
      continue;
    }

    // The front: the longest wall.
    const edges = outer.map((p, i) => { const q = outer[(i + 1) % outer.length]; return Math.hypot(q[0] - p[0], q[1] - p[1]); });
    const front = edges.indexOf(Math.max(...edges));
    const parapet = frame ? 0 : d.type === 'small' || d.type === 'garages' ? 0.15 : 0.6;
    const flats = d.type === 'apartments' && d.floors >= 3;
    [outer, ...holes].forEach((ring, ri) => ring.forEach(([ax, az], i) => {
      const [bx, bz] = ring[(i + 1) % ring.length], len = Math.hypot(bx - ax, bz - az);
      if (len < 0.05) return;
      const tx = (bx - ax) / len, tz = (bz - az) / len, n = [-tz, 0, tx], top = H + parapet;
      const s = [d.style, ...info, ri === 0 && i === front ? 1 : 0];
      m.quad([[ax, LOW, az], [bx, LOW, bz], [bx, top, bz], [ax, top, az]], n, wall, [[0, LOW, len, H], [len, LOW, len, H], [len, top, len, H], [0, top, len, H]], s);
      // Stacks of balconies on the long walls of blocks of flats: one per 4 window bays (3 m, as in the shader).
      if (flats && len > 11) {
        const bays = Math.max(1, Math.round(len / 3)), bay = len / bays, fh = H / d.floors;
        for (let q = 1; q < bays; q += 4) {
          for (let fl = 1; fl < d.floors; fl++) {
            const at = (q + 0.5) * bay;
            m.box(ax + tx * at + n[0] * 0.55, az + tz * at + n[2] * 0.55, tx, tz, bay * 0.46, 0.55, fl * fh + 0.02, fl * fh + 1.1, wall, [STYLE.BALCONY, ...info, 0]);
          }
        }
      }
    }));

    cap(H, [0, 1, 0], STYLE.FLAT); // under a pitched roof it closes whatever the rectangles leave open
    if (frame) {
      let first = null;
      for (const r of frame.rects) {
        if (Math.min(r.u1 - r.u0, r.v1 - r.v0) < 1.5) continue;
        const roof = pitchedRoof(m, frame, r, H, d, roofC, wall, [...info, 0]);
        first ??= roof;
      }
      if (first && d.type === 'house') m.box(first.chimney[0], first.chimney[2], frame.ux, frame.uz, 0.3, 0.3, first.y - 0.6, first.y + 1.0, [120, 70, 52, 255], [STYLE.PLAIN, ...info, 0]);
    } else if (flats && d.floors >= 4) {
      // Stairwell heads on the roof, one per ~25 m of the front.
      const [ax, az] = outer[front], [bx, bz] = outer[(front + 1) % outer.length], L = edges[front], tx = (bx - ax) / L, tz = (bz - az) / L;
      for (let at = Math.min(12, L / 2); at < L - 4; at += 25) {
        const x = ax + tx * at + tz * 6, z = az + tz * at - tx * 6;
        if (inRing(x, z, outer)) m.box(x, z, tx, tz, 2, 1.6, H, H + 2.4, wall, [STYLE.PLAIN, ...info, 0]);
      }
    }
    items.push({ start, end: m.n, ring: outer });
  }
  return { mesh: m, items };
}

/**
 * Stand the buildings on the ground: the ground floor is level with the highest corner, the walls go
 * down to just below the lowest one. Writes absolute heights into `pos` and the wall height into `face`.
 */
export function placeBuildings({ mesh, items }, pos, face, groundY) {
  for (const it of items) {
    let lo = Infinity, hi = -Infinity;
    for (const [x, z] of it.ring) { const y = groundY(x, z); if (y < lo) lo = y; if (y > hi) hi = y; }
    lo -= 0.3;
    for (let i = it.start; i < it.end; i++) {
      const y = mesh.pos[i * 3 + 1];
      pos[i * 3 + 1] = y === LOW ? lo : hi + y;
      if (mesh.face[i * 4 + 1] === LOW) face[i * 4 + 1] = lo - hi;
    }
  }
}
