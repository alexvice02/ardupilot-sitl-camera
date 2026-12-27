import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocket } from 'ws';
import { MjpegHub, framePart, PLACEHOLDER_JPEG } from '../src/mjpeg.js';
import { createServer } from '../src/server.js';

/** A fake but structurally valid JPEG: SOI ... EOI, with a payload that makes each one unique. */
const fakeJpeg = (n, size = 5000) => {
  const b = Buffer.alloc(size, n & 0xff);
  b[0] = 0xff; b[1] = 0xd8; b[size - 2] = 0xff; b[size - 1] = 0xd9;
  b.writeUInt32BE(n, 2);
  return b;
};

/** Byte reader over a raw TCP socket, like .NET's BinaryReader over the response stream. */
class Reader {
  constructor(socket) {
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); });
    socket.on('close', () => { this.closed = true; this._wake(); });
  }
  _wake() { for (const w of this.waiters.splice(0)) w(); }
  async need(n, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < n) {
      if (this.closed) throw new Error('stream closed');
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${n} bytes`);
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, 100); });
    }
  }
  async bytes(n) { await this.need(n); const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out; }
  /** Mission Planner's ReadLine: bytes up to and including '\n', then strip "\r\n". */
  async line() {
    let s = '';
    for (;;) {
      const b = (await this.bytes(1))[0];
      s += String.fromCharCode(b);
      if (b === 0x0a) break;
    }
    return s.replaceAll('\r\n', '');
  }
  /** Mission Planner's getHeader: lines until an empty one; keep "a: b" lines (exactly one ':'). */
  async header() {
    const h = {};
    let l;
    do {
      l = await this.line();
      const items = l.split(':').filter(Boolean);
      if (items.length === 2) h[items[0].trim()] = items[1].trim();
    } while (l !== '');
    return h;
  }
  /** One frame exactly as CaptureMJPEG.cs reads it. */
  async frame() {
    const h = await this.header();
    assert.ok('Content-Length' in h, `no case-exact Content-Length in ${JSON.stringify(h)}`);
    const jpeg = await this.bytes(Number(h['Content-Length']));
    assert.equal(await this.line(), '', 'exactly one CRLF must follow the JPEG');
    return Buffer.from(jpeg);
  }
}

/** Open /camera.mjpg on a raw socket; return the status/header text and a Reader positioned at the body. */
async function openStream(port) {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((r) => socket.once('connect', r));
  socket.write('GET /camera.mjpg HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip,deflate\r\n\r\n');
  const reader = new Reader(socket);
  // Read the HTTP response head (up to the blank line); this part is what .NET's HttpWebRequest parses.
  let head = '';
  while (!head.endsWith('\r\n\r\n')) head += String.fromCharCode((await reader.bytes(1))[0]);
  return { socket, reader, head };
}

async function startServer(hubOpts) {
  const hub = new MjpegHub(hubOpts);
  const server = createServer({ hub, config: { width: 960, height: 540 } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.closeAll());
  return { hub, server, port: server.address().port };
}

test('framePart has the exact layout Mission Planner expects', () => {
  const jpeg = fakeJpeg(1, 10);
  const part = framePart(jpeg);
  const head = '--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 10\r\n\r\n';
  assert.equal(part.subarray(0, head.length).toString('latin1'), head);
  assert.deepEqual(part.subarray(head.length, head.length + 10), jpeg);
  assert.equal(part.subarray(head.length + 10).toString('latin1'), '\r\n');
});

test('placeholder is a real JPEG', () => {
  assert.equal(PLACEHOLDER_JPEG.readUInt16BE(0), 0xffd8);
  assert.equal(PLACEHOLDER_JPEG.readUInt16BE(PLACEHOLDER_JPEG.length - 2), 0xffd9);
});

test('stream: headers, body starts with --frame, placeholder first, then 3 whole JPEGs from /frames', async () => {
  const { port } = await startServer();
  const { socket, reader, head } = await openStream(port);
  try {
    assert.match(head, /^HTTP\/1\.1 200 /);
    assert.match(head, /\r\nContent-Type: multipart\/x-mixed-replace; boundary=frame\r\n/i);
    assert.doesNotMatch(head, /Transfer-Encoding|Content-Encoding/i, 'no chunking, no gzip');

    // Very first body bytes are the boundary, no blank line before it.
    await reader.need(9);
    assert.equal(reader.buf.subarray(0, 9).toString('latin1'), '--frame\r\n');

    // Nothing rendered yet: the placeholder is served instead of an error.
    assert.deepEqual(await reader.frame(), PLACEHOLDER_JPEG);

    // Renderer sends frames over WS /frames, exactly like the headless page does.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/frames`);
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    const sent = [fakeJpeg(11), fakeJpeg(12), fakeJpeg(13)];
    for (const j of sent) { ws.send(j); await new Promise((r) => setTimeout(r, 20)); }

    const got = [await reader.frame(), await reader.frame(), await reader.frame()];
    assert.deepEqual(got, sent);
    ws.close();
  } finally {
    socket.destroy();
  }
});

test('stream keeps going when the renderer goes quiet (last frame repeated)', async () => {
  const { hub, port } = await startServer({ repeatMs: 150 });
  const { socket, reader } = await openStream(port);
  try {
    await reader.frame(); // placeholder
    const j = fakeJpeg(42);
    hub.push(j);
    const t0 = Date.now();
    assert.deepEqual(await reader.frame(), j);
    assert.deepEqual(await reader.frame(), j); // repeated, nobody pushed it
    assert.deepEqual(await reader.frame(), j);
    assert.ok(Date.now() - t0 >= 250, 'repeats are paced by repeatMs, not a busy loop');
  } finally {
    socket.destroy();
  }
});

test('placeholder is repeated too, so a viewer never times out before the first render', async () => {
  const { port } = await startServer({ repeatMs: 100 });
  const { socket, reader } = await openStream(port);
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(await reader.frame(), PLACEHOLDER_JPEG);
  } finally {
    socket.destroy();
  }
});

test('slow viewer: frames are skipped, not queued', () => {
  const hub = new MjpegHub({ repeatMs: 1e9 });
  const writes = { fast: 0, slow: 0 };
  const fakeRes = (name, needDrain) => ({
    writableNeedDrain: needDrain, destroyed: false, socket: null,
    writeHead() {}, on() {}, write() { writes[name]++; return true; }, destroy() {},
  });
  hub.add({}, fakeRes('fast', false));
  hub.add({}, fakeRes('slow', true));
  writes.fast = writes.slow = 0; // ignore the initial placeholder write
  for (let i = 0; i < 5; i++) hub.push(fakeJpeg(i, 100));
  assert.equal(writes.fast, 5);
  assert.equal(writes.slow, 0);
  assert.equal(hub.skipped, 5);
  hub.close();
});

test('two viewers get the same frames; disconnect is noticed', async () => {
  const { hub, port } = await startServer();
  const a = await openStream(port);
  const b = await openStream(port);
  await a.reader.frame(); await b.reader.frame();
  assert.equal(hub.viewerCount, 2);
  const j = fakeJpeg(7);
  hub.push(j);
  assert.deepEqual(await a.reader.frame(), j);
  assert.deepEqual(await b.reader.frame(), j);
  a.socket.destroy();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hub.viewerCount, 1);
  b.socket.destroy();
});
