import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { MjpegHub } from '../src/mjpeg.js';
import { createServer } from '../src/server.js';
import { DemoSource } from '../src/demo.js';
import { WebSocket } from 'ws';

const config = { demo: true, camera: 'fpv', fov: 90, tilt: 0, width: 960, height: 540, fps: 25, quality: 0.75 };

async function start() {
  const source = new DemoSource();
  source.start();
  const server = createServer({ hub: new MjpegHub(), config, source });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(async () => { source.stop(); await server.closeAll(); });
  return `127.0.0.1:${server.address().port}`;
}

test('serves page, scripts, three.js; blocks path escapes', async () => {
  const host = await start();
  for (const p of ['/', '/main.js', '/scene.js', '/frames.js', '/vendor/three/three.module.js', '/vendor/three/three.core.js']) {
    const r = await fetch(`http://${host}${p}`);
    assert.equal(r.status, 200, p);
    await r.arrayBuffer();
  }
  assert.match((await fetch(`http://${host}/main.js`)).headers.get('content-type'), /javascript/);
  for (const p of ['/..%2fpackage.json', '/vendor/three/..%2f..%2f..%2fpackage.json', '/nope.js']) {
    assert.equal((await fetch(`http://${host}${p}`)).status, 404, p);
  }
});

test('/api/config and /api/status', async () => {
  const host = await start();
  assert.deepEqual(await (await fetch(`http://${host}/api/config`)).json(), config);
  await new Promise((r) => setTimeout(r, 1100)); // let the demo send a heartbeat
  const s = await (await fetch(`http://${host}/api/status`)).json();
  assert.equal(s.source, 'demo');
  assert.equal(s.mode, 'Auto');
  assert.equal(s.armed, true);
  assert.equal(s.viewers, 0);
  assert.ok(s.lastMessageAgeMs < 500);
  for (const k of ['fps', 'sitlConnected', 'lastFrameAgeMs']) assert.ok(k in s, k);
});

test('WS /telemetry streams demo messages at ~50 Hz', async () => {
  const host = await start();
  const ws = new WebSocket(`ws://${host}/telemetry`);
  const counts = {};
  ws.on('message', (d) => { const m = JSON.parse(d); counts[m.t] = (counts[m.t] ?? 0) + 1; });
  await new Promise((r) => setTimeout(r, 1000));
  ws.close();
  assert.ok(counts.att >= 35 && counts.att <= 60, `att ${counts.att}`);
  assert.ok(counts.pos >= 35, `pos ${counts.pos}`);
  assert.ok(counts.gps >= 3, `gps ${counts.gps}`);
});
