import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ImageryTiles, actProvider, chooseProviders, parseImagePath, readMapboxToken } from '../src/imagery.js';
import { ImageryStream, TileWindow, tilePos, windowTransform } from '../web/imagery.js';
import { nedToGeo } from '../web/frames.js';
import { MjpegHub } from '../src/mjpeg.js';
import { createServer } from '../src/server.js';

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const CMAC = { lat: -35.363262, lon: 149.165237, alt: 584 };
const T = { z: 18, x: 239691, y: 158540 };
const settle = () => new Promise((r) => setTimeout(r, 20));

async function tempDir() {
  const d = await mkdtemp(path.join(tmpdir(), 'ardupilot-sitl-camera-img-'));
  after(() => rm(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}
/** A fake tile source; reply.status / reply.body can be changed on the fly. */
async function fakeSource(name, extra = {}) {
  const reply = { status: 200, body: JPG }, hits = [];
  const srv = http.createServer((req, res) => { hits.push(req.url); res.writeHead(reply.status).end(reply.body); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  after(() => { srv.closeAllConnections(); srv.close(); });
  const provider = { name, maxAgeMs: 3600_000, covers: () => true, url: (t) => `http://127.0.0.1:${srv.address().port}/${t.z}/${t.x}/${t.y}?access_token=SECRET`, ...extra };
  return { provider, reply, hits };
}

test('parseImagePath accepts only sane tile URLs', () => {
  assert.deepEqual(parseImagePath('/tiles/img/18/239691/158540'), T);
  for (const bad of ['/tiles/img/22/1/1', '/tiles/img/3/8/1', '/tiles/img/18/1/1.jpg', '/tiles/img/../x', '/tiles/img/18/a/1']) assert.equal(parseImagePath(bad), null, bad);
});

test('ACT source covers the default SITL place, not Kyiv; row/column order is ArcGIS z/y/x', () => {
  const act = actProvider();
  const tile = (lat, lon, z) => { const [x, y] = tilePos(lat, lon, z).map(Math.floor); return { z, x, y }; };
  for (const z of [14, 16, 18, 20]) {
    assert.equal(act.covers(tile(CMAC.lat, CMAC.lon, z)), true);
    assert.equal(act.covers(tile(50.45, 30.5, z)), false);
  }
  assert.match(act.url({ z: 1, x: 2, y: 3 }), /tile\/1\/3\/2$/);
});

test('source choice: token adds Mapbox after ACT; --imagery mapbox insists on a token', () => {
  const names = (...a) => chooseProviders(...a).map((p) => p.name);
  assert.deepEqual(names('auto', null), ['act']);
  assert.deepEqual(names('auto', 'pk.x'), ['act', 'mapbox']);
  assert.deepEqual(names('mapbox', 'pk.x'), ['mapbox']);
  assert.throws(() => names('mapbox', null), /mapbox-token/);
});

test('token file: UTF-8, BOM, PowerShell UTF-16; nonsense is refused without quoting it', async () => {
  const file = path.join(await tempDir(), 'mapbox-token.txt');
  assert.equal(readMapboxToken({ env: {}, file }), null);
  for (const data of ['pk.ab.c-d\r\n', '\uFEFFpk.ab.c-d', Buffer.from('\uFEFFpk.ab.c-d\r\n', 'utf16le')]) {
    await writeFile(file, data);
    assert.equal(readMapboxToken({ env: {}, file }), 'pk.ab.c-d');
  }
  await writeFile(file, 'my secret');
  assert.throws(() => readMapboxToken({ env: {}, file }), (e) => /pk\./.test(e.message) && !e.message.includes('secret'));
});

test('ImageryTiles: cached on disk; "no photo" is remembered and the next source is asked', async () => {
  const a = await fakeSource('a'), b = await fakeSource('b');
  a.reply.status = 404;
  const cacheDir = await tempDir();
  const make = () => new ImageryTiles({ providers: [a.provider, b.provider], cacheDir });
  const tiles = make();
  assert.deepEqual((await Promise.all([tiles.get(T), tiles.get(T)]))[1], JPG);
  assert.deepEqual(await make().get(T), JPG); // after a restart
  assert.equal(a.hits.length, 1);
  assert.equal(b.hits.length, 1);
});

test('ImageryTiles: outdated tiles are refreshed, but still used when the source is down', async () => {
  const a = await fakeSource('a');
  const tiles = new ImageryTiles({ providers: [a.provider], cacheDir: await tempDir() });
  await tiles.get(T);
  const old = new Date(Date.now() - 2 * 3600_000);
  await utimes(tiles.file(a.provider, T), old, old);
  a.reply.status = 503;
  assert.deepEqual(await tiles.get(T), JPG);
  a.reply.status = 200; a.reply.body = Buffer.concat([JPG, JPG]);
  assert.equal((await tiles.get(T)).length, 14);
  assert.equal(a.hits.length, 3);
});

test('ImageryTiles: a refused token disables the source and is never logged', async () => {
  const a = await fakeSource('mapbox');
  a.reply.status = 401;
  const lines = [];
  const tiles = new ImageryTiles({ providers: [a.provider], cacheDir: await tempDir(), log: (s) => lines.push(s) });
  assert.equal(await tiles.get(T), null);
  assert.equal(await tiles.get({ ...T, x: 1 }), null);
  assert.equal(a.hits.length, 1);
  assert.equal(lines.length, 1);
  const dead = new ImageryTiles({ providers: [{ ...a.provider, url: () => 'http://127.0.0.1:1/?access_token=SECRET' }], cacheDir: await tempDir() });
  await assert.rejects(dead.get(T), (e) => !e.message.includes('SECRET'));
  assert.ok(!lines.join().includes('SECRET'));
});

test('ImageryTiles: monthly limit holds across restarts and resets next month', async () => {
  const a = await fakeSource('a', { monthlyCap: 2 });
  const cacheDir = await tempDir();
  const now = () => Date.UTC(2026, 11, 27);
  const first = new ImageryTiles({ providers: [a.provider], cacheDir, now });
  for (let x = 0; x < 4; x++) await first.get({ ...T, x });
  assert.equal(a.hits.length, 2);
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(JSON.parse(await readFile(path.join(cacheDir, 'imagery', 'a-usage.json'), 'utf8')), { month: '2026-12', requests: 2 });
  assert.equal(await new ImageryTiles({ providers: [a.provider], cacheDir, now }).get({ ...T, x: 9 }), null);
  assert.deepEqual(await new ImageryTiles({ providers: [a.provider], cacheDir, now: () => Date.UTC(2027, 0, 2) }).get({ ...T, x: 9 }), JPG);
});

test('server: /tiles/img/... 200, 400 junk, 404 no photo, 502 source down', async () => {
  const a = await fakeSource('a');
  const server = createServer({ hub: new MjpegHub(), config: {}, imagery: new ImageryTiles({ providers: [a.provider], cacheDir: await tempDir() }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.closeAll());
  const get = (p) => fetch(`http://127.0.0.1:${server.address().port}/tiles/img/${p}`);
  const ok = await get('18/1/1');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  assert.equal((await get('99/1/1')).status, 400);
  a.reply.status = 404; assert.equal((await get('18/1/2')).status, 404);
  a.reply.status = 500; assert.equal((await get('18/1/3')).status, 502);
});

test('TileWindow: hovering on a border loads nothing; moving one tile replaces one column', () => {
  const w = new TileWindow({ z: 18, n: 8 });
  assert.equal(w.moveTo(100.5, 200.5).length, 64);
  assert.equal(w.moveTo(100.4, 200.6).length, 0);
  assert.equal(w.moveTo(100.6, 200.4).length, 0);
  const changed = w.moveTo(101.8, 200.5);
  assert.equal(changed.length, 8);
  assert.equal(new Set(changed.map((s) => s.x)).size, 1);
});

test('ImageryStream: coarse first; nothing asked below a level without photos or from too high', async () => {
  const calls = [], puts = [];
  const levels = [{ z: 16, n: 8 }, { z: 18, n: 8 }, { z: 20, n: 8, maxHeight: 150 }];
  const s = new ImageryStream({ levels, load: async (z) => { calls.push(z); return z === 18 ? null : {}; }, put: (l) => puts.push(l), blank() {} });
  s.update(CMAC.lat, CMAC.lon, 200);
  await settle();
  assert.deepEqual([calls.filter((z) => z === 16).length, calls.filter((z) => z === 18).length, calls.filter((z) => z === 20).length], [64, 64, 0]);
  assert.ok(calls.lastIndexOf(16) < calls.indexOf(18));
  s.update(CMAC.lat, CMAC.lon, 20);
  await settle();
  assert.equal(calls.includes(20), false, 'no photo at z18, so z20 is not asked');
  assert.equal(puts.length, 64);
  assert.equal(s.counts().waiting, 0);
});

test('ImageryStream: a failed tile is retried after 30 s; one that left the window is dropped', async () => {
  let t = 0, fail = true, calls = 0, puts = 0;
  const s = new ImageryStream({ levels: [{ z: 18, n: 2 }], now: () => t, load: async () => { calls++; if (fail) throw new Error('x'); return {}; }, put: () => puts++, blank() {} });
  s.update(CMAC.lat, CMAC.lon, 0); await settle();
  assert.equal(calls, 4);
  s.update(CMAC.lat, CMAC.lon, 0); await settle();
  assert.equal(calls, 4);
  t = 31_000; fail = false;
  s.update(CMAC.lat, CMAC.lon, 0);
  s.update(CMAC.lat + 1, CMAC.lon, 0); // far away before the answers came
  await settle();
  assert.equal(puts, 4, 'only the tiles of the new place are shown');
});

test('windowTransform matches the exact projection: centimetres nearby, under 0.5 m at 2 km', () => {
  for (const origin of [CMAC, { lat: 50.45, lon: 30.5, alt: 100 }]) {
    const w = new TileWindow({ z: 20, n: 8 });
    const at = (x, z) => tilePos(...nedToGeo(origin, -z, x), 20);
    const [x0, z0] = [3000, -4000];
    w.moveTo(...at(x0, z0));
    const { offset, m } = windowTransform(origin, x0, z0, w);
    for (const [dx, dz, tol] of [[0, 0, 1e-6], [80, -60, 0.01], [1400, 1400, 0.5]]) {
      const exact = at(x0 + dx, z0 + dz);
      const got = [offset[0] + m[0] * dx + m[1] * dz + w.low[0], offset[1] + m[2] * dx + m[3] * dz + w.low[1]];
      const metres = Math.hypot(got[0] - exact[0], got[1] - exact[1]) / m[0];
      assert.ok(metres < tol, `${metres.toFixed(3)} m off at ${dx},${dz}, lat ${origin.lat}`);
    }
  }
});
