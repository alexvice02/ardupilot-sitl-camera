// HTTP + WebSocket server.
//   GET  /               scene page (debug view in a normal browser; ?headless=1 is the renderer)
//   GET  /<file>.js      files from web/
//   GET  /vendor/three/  three.js build (and /vendor/three/addons/ -> examples/jsm)
//   GET  /camera.mjpg    MJPEG stream for Mission Planner
//   GET  /api/status     health/status JSON
//   GET  /api/config     render settings for the page
//   WS   /telemetry      server -> page, JSON telemetry messages
//   WS   /frames         page -> server, binary JPEG frames

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

export const COPTER_MODES = {
  0: 'Stabilize', 1: 'Acro', 2: 'AltHold', 3: 'Auto', 4: 'Guided', 5: 'Loiter', 6: 'RTL',
  9: 'Land', 16: 'PosHold', 17: 'Brake',
};

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const THREE_BUILD = path.dirname(fileURLToPath(import.meta.resolve('three')));
const THREE_ADDONS = path.join(THREE_BUILD, '..', 'examples', 'jsm');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
};

/** Resolve `rel` inside `root`; null if it escapes the root. */
function safeJoin(root, rel) {
  const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  return p.startsWith(path.resolve(root)) ? p : null;
}

async function sendFile(res, file) {
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}

/**
 * @param {object} o
 * @param {import('./mjpeg.js').MjpegHub} o.hub
 * @param {object} o.config      render config sent to the page (/api/config)
 * @param {object} [o.source]    telemetry source (EventEmitter 'msg'), e.g. DemoSource
 * @param {(msg:string)=>void} [o.log]
 */
export function createServer({ hub, config, source, tiles = null, osm = null, imagery = null, vehicles = null, ground = null, log = () => {} }) {
  const state = {
    source: source ? (config.demo ? 'demo' : 'sitl') : 'none',
    lastMsgAt: 0,
    mode: null,
    armed: null,
    last: {},          // last message of each type, replayed to new pages
    fps: 0,
    render: null,
  };

  // Rolling frames-per-second from the renderer.
  let framesAtLastTick = hub.framesIn;
  const fpsTimer = setInterval(() => {
    state.fps = hub.framesIn - framesAtLastTick;
    framesAtLastTick = hub.framesIn;
  }, 1000);
  fpsTimer.unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();

    if (p === '/camera.mjpg') return hub.add(req, res);

    if (p === '/api/status') {
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        source: state.source,
        sitlConnected: state.source === 'sitl' && Boolean(source?.connected),
        sitlEndpoint: state.last.link?.endpoint ?? null,
        lastMessageAgeMs: state.lastMsgAt ? Date.now() - state.lastMsgAt : null,
        mode: state.mode == null ? null : (COPTER_MODES[state.mode] ?? `mode ${state.mode}`),
        armed: state.armed,
        fps: state.fps,
        lastFrameAgeMs: hub.lastFrameAt ? Date.now() - hub.lastFrameAt : null,
        origin: state.last.origin ? { lat: state.last.origin.lat, lon: state.last.origin.lon, alt: state.last.origin.alt } : null,
        missionItems: state.last.mission?.items.length ?? null,
        missionCurrent: state.last.mcur?.seq ?? null,
        terrain: state.last.terrain ? { apHeight: state.last.terrain.height, aboveGround: state.last.terrain.above } : null,
        terrainTiles: tiles?.stats ?? null,
        apTerrain: ground?.stats ?? null,
        osm: osm?.stats ?? null,
        imagery: imagery?.status() ?? null,
        vehicles: vehicles?.stats ?? null,
        render: state.render,   // page timings: GPU render and JPEG encode per frame, ms
        viewers: hub.viewerCount,
        skippedFrames: hub.skipped,
      }, null, 2));
    }

    if (p === '/api/config') {
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(config));
    }

    if (p === '/' || p === '/index.html') return sendFile(res, path.join(WEB_ROOT, 'index.html'));
    if (p === '/favicon.ico') return res.writeHead(204).end();
    if (p.startsWith('/tiles/dem/')) return tiles ? tiles.handle(req, res, p) : res.writeHead(404).end();
    if (p.startsWith('/tiles/img/')) return imagery ? imagery.handle(req, res, p) : res.writeHead(404).end();
    if (p.startsWith('/api/vehicles/')) return vehicles ? vehicles.handle(req, res, p) : res.writeHead(404).end();
    if (p.startsWith('/api/ground/')) return ground ? ground.handle(req, res, p) : res.writeHead(404).end();
    if (p === '/api/osm') return osm ? osm.handle(req, res, url) : res.writeHead(404).end();

    if (p.startsWith('/vendor/three/addons/')) {
      const f = safeJoin(THREE_ADDONS, p.slice('/vendor/three/addons/'.length));
      return f ? sendFile(res, f) : res.writeHead(404).end();
    }
    if (p.startsWith('/vendor/three/')) {
      const f = safeJoin(THREE_BUILD, p.slice('/vendor/three/'.length));
      return f ? sendFile(res, f) : res.writeHead(404).end();
    }

    const f = safeJoin(WEB_ROOT, p);
    return f ? sendFile(res, f) : res.writeHead(404).end();
  });

  // --- WebSockets -------------------------------------------------------------------------
  const wssTelemetry = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const wssFrames = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const wss = pathname === '/telemetry' ? wssTelemetry : pathname === '/frames' ? wssFrames : null;
    if (!wss) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wssTelemetry.on('connection', (ws) => {
    for (const msg of Object.values(state.last)) ws.send(JSON.stringify(msg));
  });

  wssFrames.on('connection', (ws) => {
    log('renderer connected to /frames');
    ws.on('message', (data, isBinary) => {
      if (isBinary) return hub.push(Buffer.isBuffer(data) ? data : Buffer.concat(data));
      try {
        const m = JSON.parse(data.toString());
        if (m.t === 'stats') state.render = { renderMs: m.renderMs, maxRenderMs: m.maxRenderMs, encodeMs: m.encodeMs };
      } catch { /* ignore junk */ }
    });
    ws.on('close', () => log('renderer disconnected from /frames'));
  });

  const onMsg = (msg) => {
    state.lastMsgAt = Date.now();
    state.last[msg.t] = msg;
    if (msg.t === 'hb') { state.mode = msg.mode; state.armed = msg.armed; }
    const text = JSON.stringify(msg);
    for (const ws of wssTelemetry.clients) {
      // A page that cannot keep up simply misses samples; never let a queue grow.
      if (ws.readyState === ws.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(text);
    }
  };
  source?.on('msg', onMsg);

  server.closeAll = () => {
    clearInterval(fpsTimer);
    source?.off('msg', onMsg);
    for (const ws of [...wssTelemetry.clients, ...wssFrames.clients]) ws.terminate();
    hub.close();
    server.closeAllConnections?.();
    return new Promise((r) => server.close(() => r()));
  };
  server.state = state;
  return server;
}
