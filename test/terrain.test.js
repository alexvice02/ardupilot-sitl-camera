import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lonLatToPixel, decodeTerrarium, tilesAround, DemSampler, groundModel, DEM_ZOOM } from '../web/terrain.js';
import { geoToNed, nedToGeo } from '../web/frames.js';
import { DemTiles, parseTilePath } from '../src/tiles.js';
import { MjpegHub } from '../src/mjpeg.js';
import { createServer } from '../src/server.js';

const ORIGIN = { lat: -35.3633509, lon: 149.1652421, alt: 587.15 };
const HOME = { lat: -35.363268, lon: 149.1651247, alt: 587.31 };

test('nedToGeo inverts geoToNed to well under a millimetre over 2 km', () => {
  for (const [n, e] of [[0, 0], [1500, -700], [-2000, 2000], [37.5, 12.25]]) {
    const [lat, lon] = nedToGeo(ORIGIN, n, e);
    const [n2, e2] = geoToNed(ORIGIN, lat, lon);
    assert.ok(Math.abs(n2 - n) < 1e-4 && Math.abs(e2 - e) < 1e-4, `${n},${e} -> ${n2},${e2}`);
  }
});

test('lonLatToPixel: the tile with Home at z13 is 7490/4957 (checked against the real server)', () => {
  const [px, py] = lonLatToPixel(HOME.lat, HOME.lon, 13);
  assert.equal(Math.floor(px / 256), 7490);
  assert.equal(Math.floor(py / 256), 4957);
});

test('decodeTerrarium: R*256 + G + B/256 - 32768', () => {
  const rgba = new Uint8ClampedArray([128, 0, 0, 255, 130, 73, 128, 255]); // 0 m and 585.5 m
  assert.deepEqual([...decodeTerrarium(rgba)], [0, 2 * 256 + 73 + 0.5]);
});

test('tilesAround covers +-2.1 km with 2-3 tiles per side at z13', () => {
  const tiles = tilesAround(ORIGIN, 2100);
  assert.ok(tiles.length >= 4 && tiles.length <= 9, `${tiles.length} tiles`);
  assert.ok(tiles.some((t) => t.x === 7490 && t.y === 4957));
});

/** Synthetic tiles: a uniform eastward slope, 0.1 m per pixel, 500 m at the west edge of tile x=7490. */
const X0 = 7490 * 256;
function slopeSampler(tilesList) {
  const tiles = new Map();
  for (const { x, y } of tilesList) {
    const h = new Float32Array(256 * 256);
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) h[j * 256 + i] = 500 + 0.1 * (x * 256 + i - X0);
    tiles.set(`${x}/${y}`, h);
  }
  return new DemSampler(tiles, DEM_ZOOM);
}

test('DemSampler: bilinear between pixel centres, seamless across tile borders, null outside', () => {
  const s = slopeSampler([{ x: 7490, y: 4957 }, { x: 7491, y: 4957 }]);
  const [px, py] = lonLatToPixel(HOME.lat, HOME.lon);
  const h = s.heightAt(HOME.lat, HOME.lon);
  assert.ok(Math.abs(h - (500 + 0.1 * (px - 0.5 - X0))) < 1e-3, `h ${h}`);
  // Walk east across the border at x = 7491*256: heights keep rising smoothly.
  let prev = null;
  for (let e = 0; e < 4000; e += 50) {
    const [lat, lon] = nedToGeo(ORIGIN, -50, e);
    const v = s.heightAt(lat, lon);
    if (v == null) break;
    if (prev != null) assert.ok(v > prev && v - prev < 1, `step ${v - prev} at ${e} m`);
    prev = v;
  }
  assert.equal(s.heightAt(10, 10), null);
  assert.ok(py > 0);
});

test('groundModel: like SITL, Home altitude + terrain difference to Home; scene height above origin', () => {
  const s = slopeSampler(tilesAround(ORIGIN, 2100));
  const g = groundModel(s, ORIGIN, HOME);
  assert.ok(Math.abs(g.amsl(HOME.lat, HOME.lon) - HOME.alt) < 1e-6, 'ground at Home is Home altitude');
  const [hn, he] = geoToNed(ORIGIN, HOME.lat, HOME.lon);
  assert.ok(Math.abs(g.sceneY(hn, he) - (HOME.alt - ORIGIN.alt)) < 1e-3);
  // 1 km east: the slope adds 0.1 m per pixel; at z13 ~15.6 m/pixel -> ~6.4 m higher.
  const [lat, lon] = nedToGeo(ORIGIN, hn, he + 1000);
  const rise = g.amsl(lat, lon) - HOME.alt;
  assert.ok(rise > 5 && rise < 8, `rise ${rise}`);
  assert.equal(groundModel(slopeSampler([]), ORIGIN, HOME), null, 'no data at Home');
});

test('parseTilePath accepts only sane tile URLs', () => {
  assert.deepEqual(parseTilePath('/tiles/dem/13/7490/4957.png'), { z: 13, x: 7490, y: 4957 });
  for (const bad of ['/tiles/dem/13/7490/4957.jpg', '/tiles/dem/16/1/1.png', '/tiles/dem/3/8/1.png', '/tiles/dem/../../x.png', '/tiles/dem/13/a/b.png']) {
    assert.equal(parseTilePath(bad), null, bad);
  }
});

// --- tile cache, against a fake upstream -----------------------------------------------------------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake tile body')]);

async function fakeUpstream(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => { hits.push(req.url); handler(req, res); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  after(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}/terrarium`, hits };
}
async function tempDir() {
  const d = await mkdtemp(path.join(tmpdir(), 'ardupilot-sitl-camera-cache-'));
  after(() => rm(d, { recursive: true, force: true }));
  return d;
}

test('DemTiles: downloads once, then serves from disk; parallel requests share one download', async () => {
  const up = await fakeUpstream((req, res) => setTimeout(() => res.end(PNG), 50));
  const cacheDir = await tempDir();
  const tiles = new DemTiles({ cacheDir, upstream: up.url });
  const t = { z: 13, x: 7490, y: 4957 };
  const [a, b, c] = await Promise.all([tiles.get(t), tiles.get(t), tiles.get(t)]);
  assert.deepEqual(a, PNG); assert.deepEqual(b, PNG); assert.deepEqual(c, PNG);
  assert.deepEqual(up.hits, ['/terrarium/13/7490/4957.png']);
  assert.deepEqual(await readFile(path.join(cacheDir, 'dem', 'terrarium', '13', '7490', '4957.png')), PNG);
  assert.deepEqual(await readdir(path.join(cacheDir, 'dem', 'terrarium', '13', '7490')), ['4957.png'], 'no temp files left');

  const again = new DemTiles({ cacheDir, upstream: up.url }); // e.g. after a restart, or offline
  assert.deepEqual(await again.get(t), PNG);
  assert.equal(up.hits.length, 1);
  assert.equal(again.stats.hits, 1);
});

test('DemTiles: upstream errors and non-PNG answers are not cached', async () => {
  let mode = 'error';
  const up = await fakeUpstream((req, res) => (mode === 'error' ? res.writeHead(503).end() : res.end('<html>oops</html>')));
  const cacheDir = await tempDir();
  const tiles = new DemTiles({ cacheDir, upstream: up.url });
  await assert.rejects(tiles.get({ z: 13, x: 1, y: 1 }), /HTTP 503/);
  mode = 'html';
  await assert.rejects(tiles.get({ z: 13, x: 1, y: 1 }), /not a PNG/);
  await assert.rejects(readdir(path.join(cacheDir, 'dem')), 'nothing written');
});

test('server: /tiles/dem/... serves PNGs, 400 for junk, 502 when the source is down', async () => {
  let up = 'ok';
  const fake = await fakeUpstream((req, res) => (up === 'ok' ? res.end(PNG) : res.writeHead(500).end()));
  const tiles = new DemTiles({ cacheDir: await tempDir(), upstream: fake.url });
  const server = createServer({ hub: new MjpegHub(), config: {}, tiles });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.closeAll());
  const base = `http://127.0.0.1:${server.address().port}`;
  const ok = await fetch(`${base}/tiles/dem/13/7490/4957.png`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG);
  assert.equal((await fetch(`${base}/tiles/dem/99/1/1.png`)).status, 400);
  up = 'down';
  assert.equal((await fetch(`${base}/tiles/dem/13/1/2.png`)).status, 502);
});
