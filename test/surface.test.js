import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
import { groundQuery, osmCell, parseGround, surfaceClass } from '../src/osm.js';
import { RoadIndex, boxOf, drivesLeft, groundToScene, lineStrength, pitchCourts } from '../web/surface.js';
import { chooseChain, roadCandidates, walk } from '../web/roadfit.js';
import { placeVehicles } from '../web/vehicles.js';
import { Obstacles } from '../web/photo-trees.js';
import { tilePos } from '../web/imagery.js';
import { nedToGeo } from '../web/frames.js';
import { ImageryStream } from '../web/imagery.js';

const O = { lat: 49.2344693, lon: 28.4192061, alt: 287 };
const geo = (x, z) => { const [lat, lon] = nedToGeo(O, -z, x); return { lat, lon }; };
const ring = (x, z, l, w, a = 0) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => { const u = (i * l) / 2, v = (j * w) / 2; return [x + u * Math.cos(a) - v * Math.sin(a), z + u * Math.sin(a) + v * Math.cos(a)]; });

test('parseGround keeps roads, pitches, barriers and points, and leaves out what is not on the ground', () => {
  const r = ring(0, 0, 28, 15).map(([x, z]) => geo(x, z));
  const way = (id, tags, geometry = [geo(0, 0), geo(100, 0)]) => ({ type: 'way', id, tags, geometry });
  const d = parseGround({ elements: [
    way(1, { highway: 'primary', lanes: '4', surface: 'asphalt' }), way(2, { highway: 'residential', tunnel: 'yes' }), way(3, { highway: 'proposed' }),
    way(4, { highway: 'footway', surface: 'paving_stones' }), way(5, { highway: 'secondary', oneway: '-1' }),
    way(6, { leisure: 'pitch', sport: 'basketball' }, [...r, r[0]]), way(7, { amenity: 'parking', parking: 'underground' }, [...r, r[0]]),
    way(8, { barrier: 'fence', height: '2' }), { type: 'node', id: 9, lat: O.lat, lon: O.lon, tags: { highway: 'street_lamp' } },
  ] });
  assert.deepEqual(d.roads.map((q) => [q.id, q.lanes, q.oneway, q.surface]), [[1, 4, 0, 'hard'], [4, undefined, 0, 'paving'], [5, undefined, -1, null]]);
  assert.deepEqual(d.areas.map((a) => [a.id, a.kind, a.ring.length]), [[6, 'pitch', 4]]);
  assert.deepEqual([d.barriers.length, d.barriers[0].height, d.points.length], [1, 2, 1]);
  const s = groundToScene(d, O);
  assert.ok(Math.abs(s.roads[0].width - 13.8) < 1e-9 && Math.abs(s.roads[0].line[1][0] - 100) < 0.01);
  assert.deepEqual([surfaceClass('gravel'), surfaceClass('artificial_turf'), surfaceClass(undefined)], ['loose', 'grass', null]);
  assert.match(groundQuery(osmCell(984, 568)), /49\.200000,28\.400000,49\.250000,28\.450000/);
});

test('pitchCourts: courts keep their real size, follow the outline and fill large areas side by side', () => {
  const [court] = pitchCourts({ sport: 'basketball', ring: ring(50, -20, 30, 17, 0.4) });
  const all = court.lines.flat().map(([x, z]) => [(x - 50) * Math.cos(0.4) + (z + 20) * Math.sin(0.4), -(x - 50) * Math.sin(0.4) + (z + 20) * Math.cos(0.4)]);
  assert.ok(Math.abs(Math.max(...all.map((p) => Math.abs(p[0]))) - 14) < 0.01 && Math.abs(Math.max(...all.map((p) => Math.abs(p[1]))) - 7.5) < 0.01);
  assert.equal(court.gear.length, 2);
  for (const h of court.gear) assert.ok((h.x - 50) * h.dx + (h.z + 20) * h.dz > 13.9, 'hoops face away from the middle');
  assert.equal(pitchCourts({ sport: 'tennis', ring: ring(0, 0, 36, 34) }).length, 2);
  const field = pitchCourts({ sport: 'soccer', ring: ring(0, 0, 105, 68) })[0];
  assert.equal(field.gear[0].width, 7.32);
  const oval = Array.from({ length: 30 }, (_, i) => [60 * Math.cos(i / 4.77), 40 * Math.sin(i / 4.77)]);
  assert.deepEqual(pitchCourts({ sport: 'soccer', ring: oval }), []);
  assert.deepEqual(pitchCourts({ ring: ring(0, 0, 30, 17) }), []);
  assert.ok(Math.abs(boxOf(ring(0, 0, 30, 17, 1)).length - 30) < 1e-9);
});

test('lineStrength: no lines over lines that the photo shows, nor on sand or in a yard', () => {
  const a = { sport: 'soccer', ring: ring(0, 0, 100, 64) }, green = () => [40, 80, 45];
  assert.ok(lineStrength(a, green) > 0.5);
  assert.equal(lineStrength(a, (x, z) => (Math.abs(x % 8) < 0.5 || Math.abs(z % 8) < 0.5 ? [200, 205, 200] : [40, 80, 45])), 0);
  assert.equal(lineStrength(a, () => [180, 160, 120]), 0);
  assert.equal(lineStrength({ sport: 'soccer', ring: ring(0, 0, 30, 18) }, green), 0);
});

test('the road is found beside the map line, with its centre mark, and does not jump to one of its halves', () => {
  // 14 m of asphalt whose middle is 2 m to the right (south) of the map line; one stretch has parked cars.
  const photo = (x, z) => {
    if (Math.abs(z - 2) > 7) return [35, 70, 38];
    if (Math.abs(z - 2) < 0.4) return [190, 190, 185];
    if (x > 40 && x < 80 && z > 6.5) return x % 6 < 5 ? [30, 30, 34] : [120, 120, 118];
    return [120, 120, 118];
  };
  const points = walk([[0, 0], [160, 0]], 1), pieces = [0, 1, 2, 3].map((k) => roadCandidates(points.slice(k * 40, k * 40 + 40), photo, 13.8, 0.75));
  for (const f of chooseChain(pieces)) {
    assert.ok(Math.abs(f.offset - 2) < 1.3 && Math.abs(f.width - 14) < 2, JSON.stringify(f));
    assert.ok(Math.abs(f.ridge - 2) <= 0.25);
  }
  assert.deepEqual(roadCandidates(points.slice(0, 40), () => [35, 70, 38], 13.8), []);
  assert.deepEqual(chooseChain([[], null]), [null, null]);
});

test('traffic direction: right or left side of the road, one-way streets, and no guess away from roads', () => {
  const road = (oneway) => [{ line: [[0, 0], [100, 0]], kind: 'primary', street: true, oneway, width: 13 }]; // to the east
  const at = (left, oneway, z) => { const r = new RoadIndex(left); r.add('a', road(oneway)); const h = r.heading(50, z, 0.05); return h === null ? null : Math.round(Math.cos(h)); };
  assert.deepEqual([at(false, 0, 3), at(false, 0, -3), at(true, 0, 3), at(false, 1, -3), at(false, -1, 3), at(false, 0, 30)], [1, -1, -1, 1, -1, null]);
  assert.deepEqual([drivesLeft(-35.3, 149.1), drivesLeft(49.2, 28.4), drivesLeft(51.5, -0.1), drivesLeft(48.8, 2.3)], [true, false, true, false]);
  const r = new RoadIndex(false);
  r.add('a', road(0), [ring(0, 200, 100, 60)]);
  assert.deepEqual([r.open(10, 190), r.open(50, 4), r.open(50, 6.2), r.open(10, 120)], [true, true, false, false]);
  assert.equal(r.heading(50, 3, Math.PI / 2), null, 'parked across the road');
  r.remove('a');
  assert.equal(r.open(10, 190), false);
  const [tx, ty] = tilePos(O.lat, O.lon, 17), tile = { x: Math.floor(tx), y: Math.floor(ty) };
  const car = { u: tx % 1, v: ty % 1, a: 0, length: 4.5, width: 1.8, score: 0.9, rgb: [9, 9, 9] }, roads = new RoadIndex(false);
  roads.add('a', [{ line: [[-50, 3], [50, 3]], kind: 'primary', street: true, oneway: 0, width: 13 }]); // car is north of the line
  assert.ok(Math.cos(placeVehicles(tile, [car], O, [500, 500], new Obstacles(), roads)[0].a) < -0.99);
});

test('ImageryStream also runs plain square tiles (no pyramid)', async () => {
  const got = [];
  const s = new ImageryStream({ levels: [{ z: 64, n: 2 }, { z: 16, n: 2 }], pyramid: false, locate: (x, z, size) => [x / size, z / size], load: async (size, x, y) => { got.push(`${size}:${x},${y}`); return {}; }, put() {}, blank() {} });
  s.update(1, 1, 5);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.length, 8);
  assert.ok(got.includes('64:-1,-1') && got.includes('16:0,0'));
});

test('every material the ground shader names is there, 1024 x 1024', () => {
  const src = readFileSync(new URL('../web/surface-layer.js', import.meta.url), 'utf8');
  const names = src.match(/const MATERIALS = \[([^\]]+)\]/)[1].match(/[a-z-]+/g);
  assert.equal(names.length, 8);
  for (const n of names) {
    const { width, height } = jpeg.decode(readFileSync(new URL(`../web/textures/${n}.jpg`, import.meta.url)));
    assert.deepEqual([n, width, height], [n, 1024, 1024]);
  }
});
