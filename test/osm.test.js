import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assembleRings, buildingHeight, parseOverpass, osmCell, cellIndexOf, overpassQuery, OsmData } from '../src/osm.js';
import { osmToScene, pointInRing, ringTester } from '../web/osm.js';
import { nedToGeo } from '../web/frames.js';
import { CLEAR_RADIUS } from '../web/layout.js';

const ORIGIN = { lat: -35.3633509, lon: 149.1652421 };
/** Square ring of half-size h metres centred n/e metres from ORIGIN, as Overpass geometry. */
const square = (n, e, h) => [[n - h, e - h], [n - h, e + h], [n + h, e + h], [n + h, e - h], [n - h, e - h]]
  .map(([a, b]) => { const [lat, lon] = nedToGeo(ORIGIN, a, b); return { lat, lon }; });

test('assembleRings joins split ways in any direction and drops open ones', () => {
  const a = [[0, 0], [0, 1]], b = [[1, 1], [0, 1]], c = [[1, 1], [1, 0], [0, 0]]; // b reversed
  const rings = assembleRings([a, b, c, [[5, 5], [6, 6]]]);
  assert.equal(rings.length, 1);
  assert.deepEqual(rings[0], [[0, 0], [0, 1], [1, 1], [1, 0]]);
});

test('buildingHeight: height tag, then levels, then a guess by type', () => {
  assert.equal(buildingHeight({ building: 'yes', height: '12.5' }), 12.5);
  assert.equal(buildingHeight({ building: 'yes', height: '7,5 m' }), 7.5);
  assert.equal(buildingHeight({ building: 'apartments', 'building:levels': '4' }), 13);
  assert.equal(buildingHeight({ building: 'house' }), 6);
  assert.equal(buildingHeight({ building: 'shed' }), 3);
  assert.equal(buildingHeight({ building: 'yes' }), 5);
  assert.equal(buildingHeight({ building: 'yes', height: 'tall' }), 5);
});

const OVERPASS = {
  elements: [
    { type: 'way', id: 1, tags: { building: 'house' }, geometry: square(300, 300, 6) },
    { type: 'way', id: 2, tags: { building: 'no' }, geometry: square(300, 400, 6) },
    { type: 'relation', id: 3, tags: { building: 'industrial', type: 'multipolygon', 'building:levels': '2' }, members: [
      { type: 'way', role: 'outer', geometry: square(-400, 0, 30).slice(0, 3) },
      { type: 'way', role: 'outer', geometry: square(-400, 0, 30).slice(2) },
      { type: 'way', role: 'inner', geometry: square(-400, 0, 10) },
    ] },
    { type: 'way', id: 4, tags: { landuse: 'forest', leaf_type: 'needleleaved' }, geometry: square(-100, 500, 60) },
    { type: 'relation', id: 5, tags: { natural: 'wood', type: 'multipolygon' }, members: [
      { type: 'way', role: 'outer', geometry: square(600, -600, 80) },
      { type: 'way', role: 'inner', geometry: square(600, -600, 40) },
    ] },
    { type: 'node', id: 6, lat: nedToGeo(ORIGIN, 100, 100)[0], lon: nedToGeo(ORIGIN, 100, 100)[1], tags: { natural: 'tree' } },
    { type: 'node', id: 7, lat: nedToGeo(ORIGIN, 5, 5)[0], lon: nedToGeo(ORIGIN, 5, 5)[1], tags: { natural: 'tree' } }, // by Home
    { type: 'way', id: 8, tags: { natural: 'tree_row' }, geometry: [nedToGeo(ORIGIN, 200, -300), nedToGeo(ORIGIN, 200, -230)].map(([lat, lon]) => ({ lat, lon })) },
    { type: 'way', id: 9, tags: { highway: 'residential' }, geometry: square(0, 0, 500) },
  ],
};

test('parseOverpass: buildings (incl. multipolygon with courtyard), woods, trees, tree rows', () => {
  const d = parseOverpass(OVERPASS);
  assert.deepEqual(d.buildings.map((b) => [b.id, b.kind, b.height]), [[1, 'house', 6], [3, 'industrial', 7]]);
  assert.equal(d.buildings[0].outer.length, 4);
  assert.equal(d.buildings[1].holes.length, 1, 'courtyard kept');
  assert.deepEqual(d.woods.map((w) => [w.id, w.dense, w.leaf, w.outers.length, w.inners.length]), [[4, true, 'needle', 1, 0], [5, false, null, 1, 1]]);
  assert.deepEqual(d.trees.map((t) => t.id), [6, 7]);
  assert.equal(d.treeRows.length, 1);
});

test('osmToScene: metres, woods filled but not their clearings, nothing in the takeoff circle or in buildings', () => {
  const scene = osmToScene(parseOverpass(OVERPASS), ORIGIN);
  const house = scene.buildings.find((b) => b.id === 1);
  const cx = house.ring.reduce((s, p) => s + p[0], 0) / 4, cz = house.ring.reduce((s, p) => s + p[1], 0) / 4;
  assert.ok(Math.abs(cx - 300) < 0.01 && Math.abs(cz - -300) < 0.01, `house centre ${cx}, ${cz}`); // 300 m E, 300 m N
  const inSquare = (t, n, e, h) => Math.abs(t.x - e) < h && Math.abs(-t.z - n) < h;
  const forest = scene.trees.filter((t) => inSquare(t, -100, 500, 60));
  assert.ok(forest.length > 200 && forest.length < 400, `dense forest: ${forest.length} trees on 1.44 ha`);
  assert.ok(forest.every((t) => t.conifer), 'needleleaved');
  const wood = scene.trees.filter((t) => inSquare(t, 600, -600, 80));
  assert.ok(wood.length > 100, `wood: ${wood.length}`);
  assert.equal(wood.filter((t) => inSquare(t, 600, -600, 39)).length, 0, 'clearing stays empty');
  assert.equal(scene.trees.filter((t) => Math.hypot(t.x, t.z) < CLEAR_RADIUS).length, 0, 'takeoff circle');
  assert.ok(scene.trees.some((t) => Math.abs(t.x - 100) < 0.01 && Math.abs(t.z + 100) < 0.01), 'mapped single tree');
  assert.ok(scene.trees.filter((t) => inSquare(t, 200, -265, 40)).length >= 9, 'tree row of 70 m');
  for (const b of scene.buildings) for (const t of scene.trees) assert.ok(!pointInRing(t.x, t.z, b.ring), 'tree inside a building');
});

test('osmToScene is deterministic and respects the scene size', () => {
  const a = osmToScene(parseOverpass(OVERPASS), ORIGIN);
  assert.deepEqual(osmToScene(parseOverpass(OVERPASS), ORIGIN), a);
  const small = osmToScene(parseOverpass(OVERPASS), ORIGIN, { radius: 350 });
  assert.ok(small.trees.every((t) => Math.abs(t.x) <= 350 && Math.abs(t.z) <= 350));
  assert.deepEqual(small.buildings.map((b) => b.id), [1]);
});

test('osmCell: 0.05° cells; the query asks exactly for the cell box', () => {
  assert.deepEqual(cellIndexOf(-35.3633509, 149.1652421), [-708, 2983]);
  const c = osmCell(-708, 2983);
  assert.equal(c.key, 'c0.05_-708_2983');
  assert.ok(c.south <= -35.3633509 && -35.3633509 < c.north && c.west <= 149.1652421 && 149.1652421 < c.east);
  assert.match(overpassQuery(c), /\(-35\.400000,149\.150000,-35\.350000,149\.200000\)/);
});

test('osmToScene with a cell: neighbouring cells split objects exactly, nothing twice, nothing lost', () => {
  const d = parseOverpass(OVERPASS);
  const all = osmToScene(d, ORIGIN, { radius: 3000 });
  // Cut the same area along the parallel through the origin into two "cells".
  const north = { south: ORIGIN.lat, north: ORIGIN.lat + 1, west: ORIGIN.lon - 1, east: ORIGIN.lon + 1 };
  const south = { south: ORIGIN.lat - 1, north: ORIGIN.lat, west: ORIGIN.lon - 1, east: ORIGIN.lon + 1 };
  const big = { x0: -3000, x1: 3000, z0: -3000, z1: 3000 };
  const a = osmToScene(d, ORIGIN, { cell: north, bounds: big });
  const b = osmToScene(d, ORIGIN, { cell: south, bounds: big });
  assert.deepEqual([...a.buildings, ...b.buildings].map((x) => x.id).sort(), all.buildings.map((x) => x.id).sort());
  assert.ok(a.trees.every((t) => t.z < 0) && b.trees.every((t) => t.z >= 0), 'north cell has only northern trees');
  assert.equal(a.trees.length + b.trees.length, all.trees.length);
});

// --- cache and endpoints, with a fake Overpass -----------------------------------------------------

async function fakeOverpass(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { hits.push(body); handler(req, res); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  after(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}/api/interpreter`, hits };
}
async function tempDir() {
  const d = await mkdtemp(path.join(tmpdir(), 'ardupilot-sitl-camera-osm-'));
  after(() => rm(d, { recursive: true, force: true }));
  return d;
}

test('OsmData: downloads once per cell, caches to disk, reuses after restart', async () => {
  const up = await fakeOverpass((req, res) => res.end(JSON.stringify(OVERPASS)));
  const cacheDir = await tempDir();
  const osm = new OsmData({ cacheDir, endpoints: [up.url] });
  const [a, b] = await Promise.all([osm.get(-708, 2983), osm.get(-708, 2983)]);
  assert.equal(a, b);
  assert.equal(a.cell.key, 'c0.05_-708_2983');
  assert.equal(up.hits.length, 1);
  assert.match(decodeURIComponent(up.hits[0]), /way\["building"\]/);
  const file = JSON.parse(await readFile(path.join(cacheDir, 'osm', 'c0.05_-708_2983.json'), 'utf8'));
  assert.equal(file.raw.elements.length, OVERPASS.elements.length);
  await osm.get(-708, 2984);
  assert.equal(up.hits.length, 2, 'another cell, another query');

  const restarted = new OsmData({ cacheDir, endpoints: [up.url] });
  assert.equal((await restarted.get(-708, 2983)).buildings.length, 2);
  assert.equal(up.hits.length, 2);
});

test('OsmData: falls back to the second endpoint; uses a stale cache if all fail; errors if nothing', async () => {
  const down = await fakeOverpass((req, res) => res.writeHead(429).end());
  const up = await fakeOverpass((req, res) => res.end(JSON.stringify(OVERPASS)));
  const osm = new OsmData({ cacheDir: await tempDir(), endpoints: [down.url, up.url] });
  assert.equal((await osm.get(-708, 2983)).buildings.length, 2);
  assert.equal(down.hits.length, 1);

  const cacheDir = await tempDir();
  await mkdir(path.join(cacheDir, 'osm'), { recursive: true });
  await writeFile(path.join(cacheDir, 'osm', 'c0.05_-708_2983.json'), JSON.stringify({ fetchedAt: 0, raw: OVERPASS })); // very old
  const stale = new OsmData({ cacheDir, endpoints: [down.url] });
  assert.equal((await stale.get(-708, 2983)).buildings.length, 2);
  assert.equal(stale.stats.stale, 1);

  const none = new OsmData({ cacheDir: await tempDir(), endpoints: [down.url] });
  await assert.rejects(none.get(-708, 2983), /unavailable/);
});

test('OsmData: one query at a time; after 429 it backs off for Retry-After instead of hammering', async () => {
  let running = 0, maxRunning = 0, status = 200;
  const up = await fakeOverpass((req, res) => {
    running++; maxRunning = Math.max(maxRunning, running);
    setTimeout(() => {
      running--;
      if (status === 429) res.writeHead(429, { 'Retry-After': '120' }).end();
      else res.end(JSON.stringify(OVERPASS));
    }, 30);
  });
  const osm = new OsmData({ cacheDir: await tempDir(), endpoints: [up.url] });
  await Promise.all([osm.get(1, 1), osm.get(1, 2), osm.get(1, 3)]);
  assert.equal(maxRunning, 1, 'never two Overpass queries at once');
  status = 429;
  await assert.rejects(osm.get(2, 1), /429, backing off 120 s/);
  const hitsBefore = up.hits.length;
  await assert.rejects(osm.get(2, 2), /slow down, next try in 1[12]\d s/);
  assert.equal(up.hits.length, hitsBefore, 'no request sent while backing off');
  assert.equal(osm.stats.rateLimited, 1);
});

test('ringTester answers exactly as pointInRing', () => {
  const ring = Array.from({ length: 400 }, (_, i) => { const a = (i / 400) * 2 * Math.PI, r = 200 + 90 * Math.sin(a * 17); return [r * Math.cos(a), Math.round(r * Math.sin(a))]; });
  const within = ringTester(ring);
  for (let x = -300; x <= 300; x += 7) for (let z = -300; z <= 300; z += 5) assert.equal(within(x, z), pointInRing(x, z, ring), `${x}, ${z}`);
});
