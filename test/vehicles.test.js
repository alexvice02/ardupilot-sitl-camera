import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { bodyColour, decode, inputSize, resample } from '../src/vehicles-detect.js';
import { Detector, Vehicles } from '../src/vehicles.js';
import { footprint, paintOf, placeVehicles } from '../web/vehicles.js';
import { Obstacles } from '../web/photo-trees.js';
import { tilePos } from '../web/imagery.js';

const O = { lat: 49.2344693, lon: 28.4192061, alt: 287 };
const logit = (p) => Math.log(p / (1 - p));

test('decode: peaks become vehicles in metres, doubles and weak ones are dropped', () => {
  const h = 20, w = 30, s = h * w, maps = new Float32Array(5 * s).fill(0).fill(-9, 0, s);
  const put = (i, j, p, a, l) => { const k = i * w + j; maps[k] = logit(p); maps[s + k] = Math.cos(2 * a); maps[2 * s + k] = Math.sin(2 * a); maps[3 * s + k] = Math.log(l / 4.5); };
  put(5, 10, 0.9, 1, 5.4);
  put(5, 12, 0.6, 1, 4.5);   // 1 m away: the same vehicle
  put(15, 3, 0.2, 0, 4.5);   // too weak
  put(15, 25, 0.5, 0, 4.5);
  const v = decode(maps, h, w);
  assert.equal(v.length, 2);
  assert.deepEqual([v[0].x, v[0].y], [5.25, 2.75]);
  assert.ok(Math.abs(v[0].a - 1) < 1e-5 && Math.abs(v[0].length - 5.4) < 1e-5 && Math.abs(v[0].score - 0.9) < 1e-5);
});

test('resample keeps positions and brightness; the input size suits the model', () => {
  const size = 64, src = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) src.set([x * 4, y * 4, 100], (y * size + x) * 3);
  const n = 32, out = resample(src, size, 10, 0.8, n); // output pixel i is at 10 + (i + 0.5) * 0.8 - 0.5
  // (this bicubic, unlike a = -0.5, is up to ~0.1 pixel off on a slope)
  assert.ok(Math.abs(out[5 * n + 7] * 255 - (10 + 7.5 * 0.8 - 0.5) * 4) < 0.6);
  assert.ok(Math.abs(out[n * n + 5 * n + 7] * 255 - (10 + 5.5 * 0.8 - 0.5) * 4) < 0.6);
  assert.ok(Math.abs(out[2 * n * n] * 255 - 100) < 0.01);
  assert.equal(inputSize(200) % 16, 0);
  assert.ok(inputSize(200) * 0.25 >= 216);
});

test('paint: a small red car on grey asphalt is red, a white one with dark windows is white', () => {
  const n = 40, make = (body) => {
    const img = new Float32Array(3 * n * n).fill(0.42);
    for (let y = 17; y < 23; y++) for (let x = 11; x < 29; x++) { const c = x > 17 && x < 23 ? [0.1, 0.1, 0.12] : body; c.forEach((v, i) => { img[(i * n + y) * n + x] = v; }); }
    return paintOf(bodyColour(img, n, { x: 5, y: 5, a: 0, length: 4.6, width: 1.8 }));
  };
  assert.equal(make([0.6, 0.2, 0.2]), 'red');
  assert.equal(make([0.95, 0.95, 0.95]), 'white');
  assert.equal(make([0.1, 0.1, 0.1]), 'black');
  assert.equal(make([0.2, 0.3, 0.6]), 'blue');
});

test('vehicles on buildings and on the takeoff point are not placed', () => {
  const [tx, ty] = tilePos(O.lat, O.lon, 17), tile = { x: Math.floor(tx), y: Math.floor(ty) };
  const car = { u: tx % 1, v: ty % 1, a: 0, length: 4.5, width: 1.8, score: 0.9, rgb: [240, 240, 240] };
  const none = new Obstacles(), built = new Obstacles(), beside = new Obstacles();
  const square = (x0, z0, x1, z1) => ({ ring: [[x0, z0], [x1, z0], [x1, z1], [x0, z1]], height: 6, levels: 2, kind: 'yes', tags: {} });
  built.add('a', { buildings: [square(1.5, -10, 20, 10)], trees: [] });   // only the bonnet is inside
  beside.add('a', { buildings: [square(3.5, -10, 20, 10)], trees: [] });
  const placed = placeVehicles(tile, [car], O, [500, 500], none);
  assert.equal(placed.length, 1);
  assert.ok(Math.hypot(placed[0].x, placed[0].z) < 0.05);
  assert.equal(placed[0].paint, 'white');
  assert.equal(footprint(placed[0]).length, 9);
  assert.equal(placeVehicles(tile, [car], O, [500, 500], built).length, 0);
  assert.equal(placeVehicles(tile, [car], O, [500, 500], beside).length, 1);
  assert.equal(placeVehicles(tile, [car], O, [0, 0], none).length, 0);
});

test('a place is analysed once, again only when its photos change, and works offline from the cache', async () => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'veh-'));
  let photo = Buffer.from('one'), online = true, runs = 0;
  const make = () => new Vehicles({
    cacheDir,
    imagery: { get: async () => { if (!online) throw new Error('offline'); return photo; } },
    detector: { find: async (tiles) => { runs++; assert.equal(tiles.length, 16); return [{ u: 0.5, v: 0.5 }]; } },
  });
  const v = make();
  await Promise.all([v.get(5, 6), v.get(5, 6)]);
  assert.equal(runs, 1);
  await make().get(5, 6);
  assert.equal(runs, 1);
  photo = Buffer.from('two');
  await make().get(5, 6);
  assert.equal(runs, 2);
  online = false;
  assert.equal((await make().get(5, 6)).length, 1);
  await assert.rejects(make().get(7, 7), /offline/);
  assert.equal(runs, 2);
});

test('the real model finds a drawn car and nothing on empty asphalt', async () => {
  const tile = (draw) => {
    const data = Buffer.alloc(256 * 256 * 4, 255);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) data.set(draw(x, y), (y * 256 + x) * 4);
    return jpeg.encode({ data, width: 256, height: 256 }, 92).data;
  };
  const road = [96, 98, 96], empty = tile(() => road), dx = (x) => x - 100;
  const car = tile((x, y) => (dx(x) >= 0 && dx(x) < 12 && y >= 100 && y < 105 ? ((dx(x) > 2 && dx(x) < 4) || (dx(x) > 7 && dx(x) < 9) ? [40, 45, 50] : [235, 236, 235]) : y === 105 && dx(x) >= 0 && dx(x) < 12 ? [35, 36, 38] : road));
  const d = new Detector(), tiles = Array(16).fill(empty);
  try {
    assert.deepEqual(await d.find(tiles, 0.39), []);
    tiles[5] = car;
    const found = await d.find(tiles, 0.39);
    assert.equal(found.length, 1);
    assert.ok(Math.abs(found[0].u - 106 / 512) < 0.006 && Math.abs(found[0].v - 102.5 / 512) < 0.006, JSON.stringify(found));
    assert.ok(Math.abs(Math.sin(found[0].a)) < 0.2);
  } finally { await d.stop(); }
});
