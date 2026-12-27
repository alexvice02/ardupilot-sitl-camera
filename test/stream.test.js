import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Streamer, DemStream, osmCellsAround, cellBoundsXZ, genChunksAround, osmPieces, genPieces, osmCellBox } from '../web/stream.js';
import { generateChunk, generateLayout } from '../web/layout.js';
import { nedToGeo } from '../web/frames.js';

const ORIGIN = { lat: -35.3633509, lon: 149.1652421 };
const tick = () => new Promise((r) => setTimeout(r, 0));

test('osmCellsAround: 0.05° cells covering +-2.5 km (1-4 of them)', () => {
  const cells = osmCellsAround(ORIGIN.lat, ORIGIN.lon, 2500);
  assert.ok(cells.length >= 1 && cells.length <= 4, `${cells.length} cells`);
  assert.ok(cells.some((c) => c.south <= ORIGIN.lat && ORIGIN.lat < c.north && c.west <= ORIGIN.lon && ORIGIN.lon < c.east));
  assert.equal(new Set(cells.map((c) => c.key)).size, cells.length);
});

test('cellBoundsXZ: a 0.05° cell is ~5.6 km tall and ~4.5 km wide here', () => {
  const b = cellBoundsXZ(osmCellBox(-708, 2983), ORIGIN);
  assert.ok(Math.abs(b.z1 - b.z0 - 5568) < 10, `${b.z1 - b.z0}`);
  assert.ok(Math.abs(b.x1 - b.x0 - 4542) < 10, `${b.x1 - b.x0}`);
});

test('genChunksAround skips the four chunks around Home (the base layout)', () => {
  const near = genChunksAround(0, 0, 1500).map((c) => c.key);
  assert.deepEqual(near, []);
  const far = genChunksAround(5000, 0, 2500).map((c) => c.key);
  assert.ok(far.includes('gen:2:0') && far.includes('gen:3:-1'));
});

test('generateChunk: deterministic, stays inside its chunk, differs between chunks', () => {
  const a = generateChunk(3, -2);
  assert.deepEqual(generateChunk(3, -2), a);
  assert.ok(a.trees.length > 100 && a.trees.every((t) => t.x >= 6000 && t.x < 8000 && t.z >= -4000 && t.z < -2000));
  assert.ok(a.buildings.every((b) => b.x >= 6000 && b.x < 8000));
  assert.notDeepEqual(generateChunk(3, -1).trees.slice(0, 3), a.trees.slice(0, 3));
  assert.equal(generateLayout().trees.length, 2159, 'the base layout around Home is unchanged');
});

/** A Streamer with fake loading: resolves when told to, records adds/removes. */
function fakeStreamer(opts = {}) {
  const log = [];
  const pending = new Map();
  const g = genPieces(2500);
  const s = new Streamer({
    ...g,
    load: (c) => new Promise((res, rej) => pending.set(c.key, { res, rej })),
    onAdd: (c) => log.push(`+${c.key}`),
    onRemove: (k) => log.push(`-${k}`),
    ...opts,
  });
  return { s, log, pending };
}

test('Streamer: loads nearest first, at most 2 at a time, unloads far pieces', async () => {
  const { s, log, pending } = fakeStreamer();
  s.update(6500, 500); // inside chunk (3, 0)
  assert.equal(pending.size, 2, 'two loads in flight');
  const first = [...pending.keys()];
  assert.ok(first.includes('gen:3:0'), `nearest first: ${first}`);
  for (const k of first) pending.get(k).res({});
  await tick(); await tick();
  assert.ok(pending.size >= 3, 'next ones started');
  for (const [, p] of pending) p.res({});
  for (let i = 0; i < 10; i++) { await tick(); for (const [, p] of pending) p.res({}); }
  const loaded = s.loadedKeys.length;
  assert.ok(loaded >= 6, `${loaded} loaded`);
  s.update(-20000, 0); // flew far away
  assert.ok(log.filter((l) => l.startsWith('-')).length === loaded, 'all old pieces unloaded');
});

test('Streamer: failed loads are retried later, not immediately', async () => {
  let t = 0;
  const { s, pending } = fakeStreamer({ now: () => t, concurrency: 1 });
  s.update(6000, 0);
  const [k] = pending.keys();
  pending.get(k).rej(new Error('offline'));
  pending.delete(k);
  await tick(); await tick();
  t = 10_000; s.update(6000, 0);
  assert.equal([...s.state.values()].find((v) => v.piece.key === k).status, 'failed');
  t = 40_000; s.update(6000, 0);
  assert.notEqual([...s.state.values()].find((v) => v.piece.key === k).status, 'failed');
});

test('Streamer.clear removes everything and stops', async () => {
  const { s, log, pending } = fakeStreamer();
  s.update(6000, 0);
  for (const [, p] of pending) p.res({});
  await tick(); await tick();
  const n = s.loadedKeys.length;
  s.clear();
  assert.equal(log.filter((l) => l.startsWith('-')).length, n);
  s.update(6000, 0);
  assert.equal(s.state.size, 0);
});

test('osmPieces: cells around the drone follow it', () => {
  const op = osmPieces(ORIGIN, 2500);
  const here = new Set(op.pieces(0, 0).map((c) => c.key));
  const there = op.pieces(8000, 0).map((c) => c.key); // 8 km east
  assert.ok(there.every((k) => !here.has(k)));
  const [lat, lon] = nedToGeo(ORIGIN, 0, 8000);
  assert.ok(op.pieces(8000, 0).some((c) => c.south <= lat && lat < c.north && c.west <= lon && lon < c.east));
});

test('DemStream: loads missing tiles once, reports when new ones arrived, retries failures later', async () => {
  const tiles = new Map();
  const calls = [];
  let fail = true;
  const ds = new DemStream({ tiles, loadTile: async (z, x, y) => { calls.push(`${x}/${y}`); if (fail && calls.length === 1) throw new Error('x'); return new Float32Array(1); } });
  const changed = await ds.ensure(ORIGIN.lat, ORIGIN.lon, 3000);
  assert.equal(changed, true);
  const n = tiles.size;
  assert.ok(n >= 3, `${n} tiles`);
  assert.equal(await ds.ensure(ORIGIN.lat, ORIGIN.lon, 3000), false, 'nothing new (the failed one waits 30 s)');
  fail = false;
  const [lat, lon] = nedToGeo(ORIGIN, 0, 9000);
  assert.equal(await ds.ensure(lat, lon, 3000), true, 'flying east brings new tiles');
});
