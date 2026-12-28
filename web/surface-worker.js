// Background thread: draws the ground details of web/surface.js into square tiles for web/surface-layer.js.
// Two pictures a tile: materials (red = asphalt, green = paving, blue = sand/earth) and paint (road and
// pitch lines, premultiplied). Roads are first fitted to the photo (web/roadfit.js).
//   in:  { origin }                              start, or start over at another place
//        { id, x, z, size, px }                  tile whose corner is at x, z; size in m, px in pixels
//        { cell: [i, j] }                        load a map cell; answered with { cell, roads, props }
//   out: { id, mat, paint } or { id, error }

import { nedToGeo } from './frames.js';
import { osmCellsAround, osmCellBox } from './stream.js';
import { tilePos } from './imagery.js';
import { chooseChain, roadCandidates, walk } from './roadfit.js';
import { groundToScene, lineStrength, pitchCourts, areaOf, boxOf } from './surface.js';

const PZ = 18;               // photo zoom for the analysis
const PIECE = 40;            // m of road fitted at once
const GRID = 64;             // m, search grid
const PHOTOS_KEPT = 120;
let world = null;            // { origin, cells: Map key -> Promise<features> }
const photos = new Map();    // "x/y" -> Promise<{ data, sharp } | null>

function photoTile(x, y) {
  const key = `${x}/${y}`;
  let p = photos.get(key);
  if (p) photos.delete(key); // move to the end: recently used
  else {
    p = (async () => {
      const res = await fetch(`/tiles/img/${PZ}/${key}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`photo: HTTP ${res.status}`);
      const bmp = await createImageBitmap(await res.blob(), { resizeWidth: 256, resizeHeight: 256 });
      const ctx = new OffscreenCanvas(256, 256).getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      return { data: ctx.getImageData(0, 0, 256, 256).data, sharp: res.headers.get('X-Photo-Source') === 'act' };
    })();
    p.catch(() => photos.delete(key));
  }
  photos.set(key, p);
  while (photos.size > PHOTOS_KEPT) photos.delete(photos.keys().next().value);
  return p;
}

/** Photo colours around scene box -> { at(x, z) -> [r, g, b] | null, sharp }. */
async function photoOf(origin, x0, z0, x1, z1) {
  const at = (x, z) => tilePos(...nedToGeo(origin, -z, x), PZ), [u0, v0] = at(x0, z0).map(Math.floor), [u1, v1] = at(x1, z1).map(Math.floor);
  const jobs = [];
  for (let v = v0; v <= v1; v++) for (let u = u0; u <= u1; u++) jobs.push(photoTile(u, v));
  const tiles = await Promise.all(jobs), n = u1 - u0 + 1;
  return {
    sharp: tiles.some((t) => t?.sharp),
    at(x, z) {
      const [u, v] = at(x, z), i = Math.floor(u) - u0, j = Math.floor(v) - v0;
      const t = i >= 0 && j >= 0 && i < n && j <= v1 - v0 ? tiles[j * n + i] : null;
      if (!t) return null;
      const k = (Math.floor((v % 1) * 256) * 256 + Math.floor((u % 1) * 256)) * 4;
      return [t.data[k], t.data[k + 1], t.data[k + 2]];
    },
  };
}

const bounds = (pts, m = 0) => pts.reduce((b, [x, z]) => [Math.min(b[0], x - m), Math.min(b[1], z - m), Math.max(b[2], x + m), Math.max(b[3], z + m)], [Infinity, Infinity, -Infinity, -Infinity]);

function loadCell(w, i, j) {
  const key = `${i},${j}`;
  if (!w.cells.has(key)) {
    const p = (async () => {
      const res = await fetch(`/api/osm?i=${i}&j=${j}&kind=ground`);
      if (!res.ok) throw new Error(`map: HTTP ${res.status}`);
      const f = groundToScene(await res.json(), w.origin), box = osmCellBox(i, j);
      const inside = (x, z) => { const [la, lo] = nedToGeo(w.origin, -z, x); return la >= box.south && la < box.north && lo >= box.west && lo < box.east; };
      f.areas = f.areas.filter((a) => a.ring.length > 2 && inside(...a.ring[0])); // the query returns border objects in both cells
      for (const a of f.areas) if (a.kind === 'pitch') a.courts = pitchCourts(a);
      f.grid = new Map();
      const put = (o, b) => {
        for (let gx = Math.floor(b[0] / GRID); gx <= Math.floor(b[2] / GRID); gx++) for (let gz = Math.floor(b[1] / GRID); gz <= Math.floor(b[3] / GRID); gz++) {
          const k = `${gx},${gz}`;
          if (!f.grid.has(k)) f.grid.set(k, []);
          f.grid.get(k).push(o);
        }
      };
      for (const a of f.areas) put(a, bounds(a.ring, 1));
      for (const r of f.roads) for (let s = 1; s < r.line.length; s++) put(r, bounds([r.line[s - 1], r.line[s]], r.width + 5));
      f.inside = inside;
      return f;
    })();
    p.catch(() => w.cells.delete(key));
    w.cells.set(key, p);
  }
  return w.cells.get(key);
}

/** Look at pieces k0..k1 of a road in the photo; what was seen is kept on the road. */
async function fitPieces(w, r, k0, k1) {
  r.points ??= walk(r.line, 1);
  r.fits ??= new Map();
  const last = Math.max(0, Math.ceil(r.points.length / PIECE) - 1);
  const jobs = [];
  for (let k = Math.max(0, k0); k <= Math.min(last, k1); k++) {
    if (!r.fits.has(k)) {
      const pts = r.points.slice(k * PIECE, (k + 1) * PIECE), b = bounds(pts.map((p) => [p.x, p.z]), 16);
      const job = pts.length < 12 ? Promise.resolve([]) : photoOf(w.origin, ...b).then((ph) => { r.sharp ||= ph.sharp; r.looks ??= new Map(); r.looks.set(k, ph.at); return roadCandidates(pts, ph.at, r.width, r.lanes ? 0.75 : 0.6); });
      job.catch(() => r.fits.delete(k));
      r.fits.set(k, job);
    }
    jobs.push(r.fits.get(k));
  }
  await Promise.all(jobs);
}

const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
/** Offset, width and centre mark for pieces k0..k1; null where the photo doesn't show the road. */
async function steady(r, k0, k1) {
  const ks = [...r.fits.keys()].filter((k) => k >= k0 - 4 && k <= k1 + 4).sort((a, b) => a - b), chain = chooseChain(await Promise.all(ks.map((k) => r.fits.get(k))));
  const out = new Map(), by = new Map(ks.map((k, i) => [k, chain[i]]));
  for (let k = k0; k <= k1; k++) {
    const near = [-1, 0, 1].map((d) => by.get(k + d)).filter(Boolean);
    if (!near.length) { out.set(k, null); continue; }
    const offset = median(near.map((f) => f.offset)), width = median(near.map((f) => f.width));
    const marks = [-2, -1, 0, 1, 2].map((d) => by.get(k + d)?.ridge).filter((v) => v !== null && v !== undefined);
    const mark = marks.length > 1 ? median(marks) : null, off = (list, v) => Math.max(...list.map((q) => Math.abs(q - v)));
    out.set(k, { offset, width, mark, sure: mark !== null ? median(marks.map((q) => Math.abs(q - mark))) < 0.8 : off(near.map((f) => f.offset), offset) < 1.5 });
  }
  return out;
}

const lineTo = (ctx, pts) => { ctx.beginPath(); pts.forEach(([x, z], i) => (i ? ctx.lineTo(x, z) : ctx.moveTo(x, z))); };
const FILL = { hard: '#f00', paving: '#0f0', loose: '#00f', grass: '#000' };

/** Centre line of a road as it is in the photo: points with offset and width blended between the pieces. */
async function realLine(r, k0, k1) {
  const last = Math.ceil(r.points.length / PIECE) - 1, fit = await steady(r, Math.max(0, k0 - 1), Math.min(last, k1 + 1));
  const out = [];
  for (let i = Math.max(0, k0 * PIECE); i < Math.min(r.points.length, (k1 + 1) * PIECE); i++) {
    const p = r.points[i], q = (i + 0.5) / PIECE - 0.5, k = Math.floor(q), t = q - k, a = fit.get(k) ?? fit.get(k + 1), b = fit.get(k + 1) ?? a;
    if (!a) { out.push({ x: p.x, z: p.z, dx: p.dx, dz: p.dz, width: r.width, sure: false, s: i }); continue; }
    const mix = (m, n) => m + (n - m) * t, off = mix(a.offset, b.offset), known = a.mark !== null && b.mark !== null;
    const mark = known ? mix(a.mark, b.mark) : off;
    out.push({ x: p.x - p.dz * off, z: p.z + p.dx * off, dx: p.dx, dz: p.dz, width: mix(a.width, b.width), mark: mark - off, sure: a.sure && b.sure, s: i });
  }
  tint(r, out);
  return out;
}

/** Colour of the road itself every 10 m: the middle of what the photo shows, so cars and tree shadows drop out. */
function tint(r, line) {
  const spots = new Map();
  for (const p of line) {
    if (!p.sure || p.s % 2) continue;
    const at = r.looks?.get(Math.floor(p.s / PIECE)), k = Math.floor(p.s / 20);
    if (!spots.has(k)) spots.set(k, []);
    for (const t of [-0.38, -0.25, -0.12, 0.12, 0.25, 0.38]) { const c = at?.(p.x - p.dz * t * p.width, p.z + p.dx * t * p.width); if (c && c[0] + c[1] + c[2] > 150) spots.get(k).push(c); }
  }
  const mid = new Map([...spots].filter(([, l]) => l.length > 8).map(([k, l]) => [k, [0, 1, 2].map((i) => median(l.map((c) => c[i])))]));
  if (!mid.size) return;
  const all = [0, 1, 2].map((i) => median([...mid.values()].map((c) => c[i])));
  for (const p of line) {
    const q = (p.s + 0.5) / 20 - 0.5, k = Math.floor(q), a = mid.get(k) ?? mid.get(k + 1) ?? all, b = mid.get(k + 1) ?? a, c = a.map((v, i) => (v + (b[i] - v) * (q - k) + all[i]) / 2);
    p.colour = `rgb(${c.map(Math.round).join()})`;
  }
}

/** The road surface as a strip, `more` m wider on both sides, where the photo surely shows it. */
function roadStrip(ctx, line, more, colour) {
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    if (!a.sure || !b.sure || !a.colour) continue;
    const at = (p, s, on) => { const t = s * (p.width / 2 + more); return [p.x - p.dz * t + p.dx * on, p.z + p.dx * t + p.dz * on]; };
    lineTo(ctx, [at(a, -1, -0.1), at(b, -1, 0.1), at(b, 1, 0.1), at(a, 1, -0.1)]); // a little overlap: no seams
    ctx.closePath();
    ctx.fillStyle = colour(a);
    ctx.fill();
  }
}

/** Same number in 0..1 for the same road and place, whichever tile asks. */
const chance = (r, s, k) => { const v = Math.sin((r.id % 9973) * 12.9898 + s * 78.233 + k * 37.719) * 43758.5453; return v - Math.floor(v); };

/** Traces of use on asphalt: darker wheel tracks, patches, sealed cracks. */
function wear(ctx, r, line) {
  const sure = line.filter((p) => p.sure);
  if (sure.length < 3) return;
  const at = (p, t) => [p.x - p.dz * t, p.z + p.dx * t], lanes = r.lanes ?? 2, w = median(sure.map((p) => p.width)), lane = w / lanes;
  const along = (side, from, to) => {
    let on = false;
    ctx.beginPath();
    for (const p of line) {
      if (!p.sure || p.s < from || p.s > to) { on = false; continue; }
      if (on) ctx.lineTo(...at(p, side(p))); else ctx.moveTo(...at(p, side(p)));
      on = true;
    }
    ctx.stroke();
  };
  ctx.lineCap = 'butt';
  for (let i = 0; i < lanes; i++) for (const s of [-0.8, 0.8]) for (const [width, a] of [[0.7, 0.05], [0.35, 0.06]]) {
    ctx.lineWidth = width;
    ctx.strokeStyle = `rgba(20,20,22,${a})`;
    along(() => (i + 0.5) * lane - w / 2 + s, 0, Infinity);
  }
  for (let s = Math.floor(line[0].s / 12) * 12; s <= line[line.length - 1].s; s += 12) {
    const c = chance(r, s, 1), t = (chance(r, s, 2) - 0.5) * (w - 2);
    if (c < 0.3) { // patch
      ctx.lineWidth = 0.8 + 1.6 * chance(r, s, 3);
      ctx.strokeStyle = c < 0.2 ? 'rgba(28,28,30,0.28)' : 'rgba(170,168,160,0.16)';
      const from = s + Math.floor(5 * chance(r, s, 4));
      along(() => t, from, from + 1 + Math.floor(5 * chance(r, s, 5)));
    } else if (c < 0.62) { // crack, along or across
      ctx.lineWidth = 0.05;
      ctx.strokeStyle = 'rgba(18,18,20,0.6)';
      if (c < 0.46) along((p) => t + 0.35 * Math.sin(p.s * 0.9 + c * 50) + 0.25 * (chance(r, p.s, 6) - 0.5), s, s + 11);
      else {
        const p = line.find((q) => q.s === s + 6);
        if (!p?.sure) continue;
        lineTo(ctx, Array.from({ length: 12 }, (_, i) => { const [px, pz] = at(p, (i / 11 - 0.5) * (w - 0.4)), j = 0.5 * (chance(r, s, 10 + i) - 0.5); return [px + p.dx * j, pz + p.dz * j]; }));
        ctx.stroke();
      }
    }
  }
}

/** Lane lines of a street: in the middle solid or dashed, between lanes dashed. Metres along the road keep dashes fixed. */
function paintRoad(ctx, r, line) {
  const run = (side, dash, width) => {
    let on = false;
    ctx.beginPath();
    for (const p of line) {
      const skip = !p.sure || p.s < 8 || p.s > r.points.length - 8 || (dash && p.s % (dash[0] + dash[1]) >= dash[0]);
      if (skip) { on = false; continue; }
      const t = side(p), x = p.x - p.dz * t, z = p.z + p.dx * t;
      if (on) ctx.lineTo(x, z); else ctx.moveTo(x, z);
      on = true;
    }
    ctx.lineWidth = width;
    ctx.stroke();
  };
  const w = median(line.map((p) => p.width)), lanes = r.lanes ?? Math.max(r.oneway ? 1 : 2, Math.round((w - 1) / 3.6));
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  if (r.oneway) { for (let i = 1; i < lanes; i++) run((p) => p.width * (i / lanes - 0.5), [3, 6], 0.13); return; }
  run((p) => p.mark ?? 0, lanes >= 4 ? null : [3, 6], lanes >= 4 ? 0.18 : 0.13);
  const lane = Math.max(3, Math.min(3.6, (w - 0.5) / lanes)); // counted from the centre line: it is seen best
  for (const s of [-1, 1]) for (let i = 1; i < Math.floor(lanes / 2); i++) run((p) => (p.mark ?? 0) + s * i * lane, [3, 6], 0.13);
}

async function draw(w, { x, z, size, px }) {
  const [lat, lon] = nedToGeo(w.origin, -(z + size / 2), x + size / 2);
  const cells = await Promise.all(osmCellsAround(lat, lon, size / 2 + 20).map((c) => loadCell(w, c.i, c.j)));
  const areas = new Set(), roads = new Map();
  for (const c of cells) for (let gx = Math.floor(x / GRID); gx <= Math.floor((x + size - 0.01) / GRID); gx++) for (let gz = Math.floor(z / GRID); gz <= Math.floor((z + size - 0.01) / GRID); gz++) {
    for (const o of c.grid.get(`${gx},${gz}`) ?? []) if (o.ring) areas.add(o); else if (!roads.has(o.id)) roads.set(o.id, o);
  }
  // Fit the streets that touch this tile.
  const lines = new Map();
  await Promise.all([...roads.values()].filter((r) => r.street && !r.bridge).map(async (r) => {
    r.points ??= walk(r.line, 1);
    const m = r.width + 6, hit = r.points.map((p, i) => (p.x > x - m && p.x < x + size + m && p.z > z - m && p.z < z + size + m ? Math.floor(i / PIECE) : -1)).filter((k) => k >= 0);
    if (!hit.length) return;
    const k0 = hit[0], k1 = hit[hit.length - 1];
    await fitPieces(w, r, k0 - 4, k1 + 4);
    lines.set(r, await realLine(r, k0, k1));
  }));
  await Promise.all([...areas].filter((a) => a.courts?.some((c) => c.lines.length) && a.paint === undefined).map(async (a) => {
    const ph = await photoOf(w.origin, ...bounds(a.ring, 3));
    a.paint = ph.sharp ? 0 : lineStrength(a, ph.at); // sharp photos show the real lines
  }));

  const make = () => { const c = new OffscreenCanvas(px, px), ctx = c.getContext('2d'); ctx.lineJoin = ctx.lineCap = 'round'; return ctx; };
  const mat = make(), paint = make(), k = px / size;
  mat.fillStyle = '#000';
  mat.fillRect(0, 0, px, px);
  for (const ctx of [mat, paint]) ctx.setTransform(k, 0, 0, k, -x * k, -z * k);
  const fill = (ring, colour) => { lineTo(mat, ring); mat.closePath(); mat.fillStyle = colour; mat.fill(); };
  for (const a of [...areas].sort((p, q) => areaOf(q.ring) - areaOf(p.ring))) {
    if (a.kind === 'parking') fill(a.ring, FILL[a.surface ?? 'hard']);
    else if (a.kind === 'sand' || /beachvolleyball/.test(a.sport ?? '')) fill(a.ring, FILL.loose);
    else if (a.surface) fill(a.ring, FILL[a.surface]);
    else if (/tennis|basketball|netball|multi/.test(a.sport ?? '')) fill(a.ring, FILL.hard);
  }
  for (const r of [...roads.values()].sort((p, q) => p.width - q.width)) {
    if (r.area) { fill(r.line, FILL[r.surface]); continue; }
    const real = lines.get(r);
    mat.strokeStyle = FILL[r.surface];
    mat.lineCap = 'butt';
    mat.lineWidth = real ? median(real.map((p) => p.width)) : r.width;
    lineTo(mat, real ? real.map((p) => [p.x, p.z]) : r.line);
    mat.stroke();
  }
  const coarse = [...lines].filter(([r, line]) => r.surface === 'hard' && !r.sharp && line.length > 2);
  if (coarse.length) {
    const road = make();
    road.setTransform(k, 0, 0, k, -x * k, -z * k);
    for (const [r, line] of coarse) if (r.marked) roadStrip(road, line, 0.18, () => '#b9b7b0'); // kerbs, then all surfaces over them
    for (const [, line] of coarse) roadStrip(road, line, 0, (p) => p.colour);
    paint.save();
    paint.setTransform(1, 0, 0, 1, 0, 0);
    paint.globalAlpha = 0.6;
    paint.drawImage(road.canvas, 0, 0);
    paint.restore();
    for (const [r, line] of coarse) wear(paint, r, line);
  }
  paint.lineCap = 'butt';
  for (const [r, line] of lines) if (r.marked && !r.sharp && r.surface === 'hard' && line.length > 2) paintRoad(paint, r, line);
  for (const a of areas) {
    if (!a.paint) continue;
    paint.strokeStyle = `rgba(255,255,255,${a.paint})`;
    paint.lineWidth = boxOf(a.ring).width > 45 ? 0.12 : 0.06;
    for (const c of a.courts) for (const l of c.lines) { lineTo(paint, l); paint.stroke(); }
  }
  const here = await photoOf(w.origin, x + size / 2, z + size / 2, x + size / 2, z + size / 2);
  return { sharp: here.sharp, mat: mat.canvas.transferToImageBitmap(), paint: paint.canvas.transferToImageBitmap() };
}

onmessage = async ({ data }) => {
  if (data.origin) { world = { origin: data.origin, cells: new Map() }; return; }
  const w = world;
  try {
    if (data.cell) {
      const f = await loadCell(w, ...data.cell);
      const here = (o) => f.inside(o.x, o.z);
      const props = [
        ...f.points.filter(here),
        ...f.areas.flatMap((a) => (a.courts ?? []).flatMap((c) => c.gear)),
        ...f.areas.filter((a) => a.kind === 'playground' && areaOf(a.ring) > 40).map((a) => { const b = boxOf(a.ring); return { kind: 'playground', x: b.x, z: b.z, dx: b.dx, dz: b.dz }; }),
        ...f.barriers.filter((b) => f.inside(...b.line[0])),
      ];
      const roads = f.roads.map(({ line, kind, street, oneway, width }) => ({ line, kind, street, oneway, width }));
      return postMessage({ cell: data.cell, origin: w.origin, roads, props, fields: f.areas.filter((a) => a.kind === 'pitch').map((a) => a.ring) });
    }
    const out = await draw(w, data);
    postMessage({ id: data.id, ...out }, [out.mat, out.paint]);
  } catch (e) {
    postMessage(data.cell ? { cell: data.cell, origin: w.origin, error: e.message } : { id: data.id, error: e.message });
  }
};
