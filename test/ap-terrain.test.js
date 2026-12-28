import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { ApTerrain, squareName, unzipFirst } from '../src/ap-terrain.js';
import { ApSampler, blockKey, blocksAround, gridInfo } from '../web/ap-grid.js';
import { nedToGeo } from '../web/frames.js';

/** Zip with one deflated file, enough of the format for a reader. */
function zipOf(name, data) {
  const z = deflateRawSync(data), nm = Buffer.from(name);
  const local = Buffer.alloc(30); local.write('PK\x03\x04', 0, 'latin1'); local.writeUInt16LE(8, 8); local.writeUInt16LE(nm.length, 26);
  const dir = Buffer.alloc(46); dir.write('PK\x01\x02', 0, 'latin1'); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(z.length, 20); dir.writeUInt16LE(nm.length, 28);
  const end = Buffer.alloc(22); end.write('PK\x05\x06', 0, 'latin1'); end.writeUInt32LE(30 + nm.length + z.length, 16);
  return Buffer.concat([local, nm, z, dir, nm, end]);
}
/** 101 x 101 square whose height rises 10 m per row to the south, from 100. */
function slopeHgt() {
  const n = 101, b = Buffer.alloc(n * n * 2);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) b.writeInt16BE(100 + i * 10, 2 * (i * n + j));
  return b;
}

test('squareName: south-west corner, all hemispheres', () => {
  assert.equal(squareName(49, 28), 'N49E028');
  assert.equal(squareName(-36, 149), 'S36E149');
  assert.equal(squareName(5, -61), 'N05W061');
});

test('gridInfo: indices stay in range and points south/west of zero use the right square', () => {
  const g = gridInfo(-35.363262, 149.165237);
  assert.deepEqual([g.lat0, g.lon0], [-36, 149]);
  for (const [la, lo] of [[49.2344693, 28.4192061], [-35.363262, 149.165237], [10.0001, -60.0001]]) {
    const q = gridInfo(la, lo);
    assert.ok(q.i >= 0 && q.i < 24 && q.j >= 0 && q.j < 28 && q.fx >= 0 && q.fx < 1 && q.fy >= 0 && q.fy < 1);
  }
});

test('ground blocks: download once, right heights, no jumps between blocks, 404 = no data', async () => {
  const zip = zipOf('N49E028.hgt', slopeHgt()), hits = [];
  assert.equal((await unzipFirst(zip)).length, 101 * 101 * 2);
  const srv = http.createServer((req, res) => { hits.push(req.url); if (req.url.includes('N49E028')) res.end(zip); else res.writeHead(404).end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'ardupilot-sitl-camera-ap-'));
  after(async () => { srv.closeAllConnections(); srv.close(); await rm(cacheDir, { recursive: true, force: true }); });
  const make = () => new ApTerrain({ cacheDir, upstream: `http://127.0.0.1:${srv.address().port}` });
  const ap = make(), home = [49.5, 28.5];
  const blocks = new Map();
  for (const k of blocksAround(...home, 3000)) {
    const b = await ap.block(...k.split('/').map(Number));
    blocks.set(k, new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
  }
  await make().block(49, 28, 1, 1);
  assert.equal(hits.length, 1, 'cached on disk');
  const s = new ApSampler(blocks);
  let prev = null;
  for (let n = -3000; n <= 3000; n += 20) {
    const [lat, lon] = nedToGeo({ lat: home[0], lon: home[1] }, n, 700);
    const h = s.heightAt(lat, lon), exact = 100 + (50 - lat) * 100 * 10;
    assert.ok(h <= exact + 1e-6 && h > exact - 1.01, `${h} vs ${exact}`); // the fraction is dropped at nodes
    if (prev != null) assert.ok(Math.abs(h - prev) < 0.5, 'smooth');
    prev = h;
  }
  assert.equal(s.heightAt(49.9, 28.9), null);
  assert.equal(await ap.block(0, 0, 0, 0), null);
  assert.ok(blocks.has(blockKey(gridInfo(...home))));
});
