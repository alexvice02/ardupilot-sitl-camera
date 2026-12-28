// Render loop. Two modes:
//   /?headless=1  (the background Chrome started by renderer.js): fixed-rate render, each frame
//                 encoded with canvas.toBlob('image/jpeg') and sent to WS /frames.
//   /             (a normal browser, for debugging): same scene on requestAnimationFrame, sends nothing.

import * as THREE from 'three';
import { createWorld } from './scene.js';
import { nedToThree, nedToGeo, quatToThree, hfovToVfov, yawFromQuat, TelemetryBuffer, missionToPath } from './frames.js';
import { ApSampler, blocksAround, fetchApBlock } from './ap-grid.js';
import { fetchDemTile, DemSampler, groundModel } from './terrain.js';
import { makeImageryLayer } from './imagery-layer.js';
import { Obstacles, metresPerPixel, photoTreePieces, placePhotoTrees, tileToGeo } from './photo-trees.js';
import { CANOPY_ZOOM } from './canopy.js';
import { placeVehicles } from './vehicles.js';
import { makeSurfaceLayer } from './surface-layer.js';
import { RoadIndex, drivesLeft } from './surface.js';
import { osmToScene } from './osm.js';
import { generateChunk } from './layout.js';
import { Streamer, DemStream, osmPieces, genPieces, cellBoundsXZ } from './stream.js';

const headless = new URLSearchParams(location.search).has('headless');
document.body.classList.toggle('headless', headless);
const info = document.getElementById('info');

const cfg = await (await fetch('/api/config')).json();

// --- renderer ------------------------------------------------------------------------------
// Logarithmic depth: the near plane must be a few cm (a landed drone's camera sits 15 cm above a slope)
// while the far plane is kilometres away; a normal depth buffer would flicker in the distance.
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', logarithmicDepthBuffer: true });
renderer.setPixelRatio(1);
renderer.autoClear = false; // we draw the world, then the status notice on top
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.appendChild(renderer.domElement);

{
  // Which GPU are we on? renderer.js logs this and warns about SwiftShader (= CPU rendering).
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  window.__gpu = {
    vendor: String(gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
    renderer: String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
  };
}

const imagery = cfg.imagery ? makeImageryLayer(renderer) : null;
const surface = cfg.groundDetails ? makeSurfaceLayer(renderer, onGroundCell) : null;
const world = createWorld({ imagery, surface });
const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.05, 5000);

// --- status notice drawn into the frame ("Waiting for position" etc.) ---------------------------
// Not a HUD (Mission Planner draws its own); just a line of text when there is nothing real to show.
const notice = (() => {
  const canvas = document.createElement('canvas');
  canvas.width = 1024; canvas.height = 96;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
  const scene = new THREE.Scene();
  scene.add(mesh);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
  let text = null;
  return {
    set(t) {
      if (t === text) return;
      text = t;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!t) return;
      ctx.font = '600 44px system-ui, "Segoe UI", sans-serif';
      const w = Math.min(canvas.width, ctx.measureText(t).width + 64);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.beginPath(); ctx.roundRect((canvas.width - w) / 2, 8, w, 80, 16); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(t, canvas.width / 2, 50);
      tex.needsUpdate = true;
    },
    /** Place the strip near the bottom, 1024x96 px at 960 px frame width (scaled with the frame). */
    resize(w, h) {
      const k = Math.min(1, w / 1100);
      mesh.scale.set((1024 * k * 2) / w, (96 * k * 2) / h, 1);
      mesh.position.set(0, -1 + (96 * k * 2.2) / h, 0);
    },
    draw() { if (text) renderer.render(scene, cam); },
  };
})();

function resize() {
  const w = headless ? cfg.width : innerWidth;
  const h = headless ? cfg.height : innerHeight;
  renderer.setSize(w, h, !headless);
  camera.aspect = w / h;
  camera.fov = hfovToVfov(cfg.fov, camera.aspect); // --fov is horizontal, three.js wants vertical
  camera.updateProjectionMatrix();
  notice.resize(w, h);
  world.mission.setResolution(w, h);
}
resize();
if (!headless) addEventListener('resize', resize);

// --- telemetry -----------------------------------------------------------------------------
const buffer = new TelemetryBuffer({ delayMs: 100 });
const link = { connected: false, mode: null, armed: null, relAlt: null };
const geo = { origin: null, home: null, items: null, key: null, ground: null, demKey: null, demVersion: 0, apTerrain: null, osmKey: null, osmCells: 0, osmOk: false };
const r7 = (v) => Math.round(v * 1e7);

/** Rebuild the waypoint layer when the mission, the origin, Home or the terrain actually changed. */
function updateMission() {
  if (!geo.origin || !geo.home || !geo.items) return;
  const key = JSON.stringify([geo.items, r7(geo.origin.lat), r7(geo.origin.lon), Math.round(geo.origin.alt * 10),
    r7(geo.home.lat), r7(geo.home.lon), Math.round(geo.home.alt * 10), geo.ground ? `${geo.demKey}#${geo.demVersion}` : null]);
  if (key === geo.key) return;
  geo.key = key;
  world.mission.setPath(missionToPath(geo.items, geo.origin, geo.home, geo.ground ? geo.ground.amsl : undefined));
}

// --- the world around the drone -----------------------------------------------------------------
// Everything is loaded in pieces around the drone and dropped far behind it (web/stream.js), so the
// world never ends: made-up chunks (no map position needed), OpenStreetMap cells, elevation tiles.

const gen = genPieces();
const genStream = new Streamer({
  ...gen,
  load: (c) => generateChunk(c.ci, c.cj),
  onAdd: (c, data) => world.addGeneratedPiece(c.key, data, gen.centre(c)),
  onRemove: (key) => world.removePiece(key),
  concurrency: 1,
});
let osmStream = null, treeStream = null, vehicleStream = null;

/** Trees of a photo tile, found by the background thread. */
const findTreesInTile = (() => {
  if (!cfg.imagery || cfg.world !== 'osm') return null;
  const worker = new Worker('/canopy-worker.js', { type: 'module' }), waiting = new Map();
  let nextId = 0;
  worker.onmessage = ({ data: { id, trees, error } }) => { const w = waiting.get(id); waiting.delete(id); if (error) w.reject(new Error(error)); else w.resolve(trees); };
  worker.onerror = (e) => console.warn(`photo trees: ${e.message}`);
  return (t) => new Promise((resolve, reject) => {
    waiting.set(++nextId, { resolve, reject });
    worker.postMessage({ id: nextId, z: CANOPY_ZOOM, x: t.x, y: t.y, mpp: metresPerPixel(tileToGeo(t.x, t.y)[0]) });
  });
})();

/** Roads and small things of a map cell arrived from the ground thread (or it has none: then without them). */
function onGroundCell({ cell, roads, fields, props, error }) {
  const key = `osm:${cell[0]}:${cell[1]}`, w = geo.streets;
  if (!w?.wanted.has(key)) return;
  if (error) { w.failed.add(key); setTimeout(() => { if (geo.streets === w && w.wanted.has(key)) surface.loadCell(...cell); }, 60_000); return; }
  w.failed.delete(key);
  w.roads.add(key, roads, fields);
  w.ready.add(key);
  world.addStreet(`street:${key}`, props, w.centre(w.wanted.get(key)));
}

/** Start (or restart, if SITL moved) streaming OpenStreetMap cells around the drone. */
function startOsm() {
  if (cfg.world !== 'osm' || !geo.origin || !geo.home) return;
  const key = JSON.stringify([r7(geo.origin.lat), r7(geo.origin.lon), r7(geo.home.lat), r7(geo.home.lon)]);
  if (key === geo.osmKey) return;
  geo.osmKey = key;
  osmStream?.clear();
  treeStream?.clear();
  vehicleStream?.clear();
  const obstacles = new Obstacles();
  const origin = geo.origin;
  for (const k of geo.streets?.wanted.keys() ?? []) world.removePiece(`street:${k}`);
  geo.streets = { wanted: new Map(), ready: new Set(), failed: new Set(), roads: new RoadIndex(drivesLeft(origin.lat, origin.lon)), centre: null };
  const streets = geo.streets;
  surface?.setOrigin(origin);
  const [hx, , hz] = nedToThree(geo.home.ned[0], geo.home.ned[1], 0);
  const op = osmPieces(origin);
  streets.centre = op.centre;
  osmStream = new Streamer({
    ...op,
    load: async (c) => {
      const res = await fetch(`/api/osm?i=${c.i}&j=${c.j}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return osmToScene(await res.json(), origin, { home: [hx, hz], cell: c, bounds: cellBoundsXZ(c, origin) });
    },
    onAdd: (c, objs) => {
      if (!geo.osmOk) { // real map data works: the made-up world steps aside for good
        geo.osmOk = true;
        genStream.clear();
        world.setBaseVisible(false);
      }
      world.addOsmPiece(c.key, objs, op.centre(c));
      obstacles.add(c.key, objs);
      if (surface) { streets.wanted.set(c.key, c); surface.loadCell(c.i, c.j); }
      geo.osmCells++;
    },
    onRemove: (k) => { world.removePiece(k); obstacles.remove(k); geo.osmCells--; streets.wanted.delete(k); streets.ready.delete(k); streets.roads.remove(k); world.removePiece(`street:${k}`); },
  });
  const cells = osmStream;
  const cellReady = (k) => cells.state.get(k)?.status === 'loaded' && (!surface || streets.ready.has(k) || streets.failed.has(k));
  if (cfg.vehicles) {
    const vp = photoTreePieces(origin, cellReady, 800, 'vehicles');
    geo.vehicles = new Map();
    vehicleStream = new Streamer({
      ...vp,
      load: async (t) => {
        const res = await fetch(`/api/vehicles/${t.x}/${t.y}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return placeVehicles(t, await res.json(), origin, [hx, hz], obstacles, streets.roads);
      },
      onAdd: (t, list) => { geo.vehicles.set(t.key, list); if (list.length) world.addVehicles(t.key, list, vp.centre(t)); },
      onRemove: (k) => { geo.vehicles.delete(k); world.removePiece(k); },
      unloadRadius: 1300,
    });
  }
  if (!findTreesInTile) return;
  const tp = photoTreePieces(origin, cellReady);
  geo.photoTrees = new Map();
  treeStream = new Streamer({
    ...tp,
    load: async (t) => placePhotoTrees(t, await findTreesInTile(t), origin, [hx, hz], obstacles).filter((o) => !streets.roads.open(o.x, o.z)),
    onAdd: (t, trees) => { geo.photoTrees.set(t.key, trees.length); if (trees.length) world.addPhotoTrees(t.key, trees, tp.centre(t)); },
    onRemove: (k) => { geo.photoTrees.delete(k); world.removePiece(k); },
    unloadRadius: 1900,
  });
}

// Heights: ArduPilot's own grid, so the ground is where SITL has it; if that is unavailable, AWS Terrain Tiles.
const apBlocks = new Map(), demTiles = new Map();
const HEIGHTS = [
  { name: 'ArduPilot SRTM1', stream: new DemStream({ tiles: apBlocks, needed: blocksAround, loadKey: fetchApBlock }), sampler: new ApSampler(apBlocks) },
  { name: 'AWS Terrain Tiles', stream: new DemStream({ tiles: demTiles, loadTile: fetchDemTile }), sampler: new DemSampler(demTiles) },
];
let heights = HEIGHTS[0];

/**
 * Terrain: once origin and Home are known, load the elevation tiles around Home and shape the ground
 * the way SITL does (Home altitude + terrain difference to Home). More tiles follow the drone.
 */
async function startTerrain() {
  if (!cfg.terrain || !geo.origin || !geo.home) return;
  const key = JSON.stringify([r7(geo.origin.lat), r7(geo.origin.lon), Math.round(geo.origin.alt * 10),
    r7(geo.home.lat), r7(geo.home.lon), Math.round(geo.home.alt * 10)]);
  if (key === geo.demKey) return;
  geo.demKey = key;
  let model = null;
  for (const source of HEIGHTS) {
    await source.stream.ensure(geo.home.lat, geo.home.lon, 3000);
    if (key !== geo.demKey) return; // superseded while loading
    model = groundModel(source.sampler, geo.origin, geo.home);
    if (model) { heights = source; break; }
  }
  if (!model) {
    console.warn('terrain unavailable (no elevation data at Home), ground stays flat');
    geo.ground = null;
    world.setTerrain(null);
  } else {
    geo.ground = model;
    world.setTerrain((x, z) => model.sceneY(-z, x)); // scene x = East, z = South
  }
  updateMission();
}

/** Twice a second: load what is near the drone, drop what is far, extend the terrain. */
let streamBusy = false;
setInterval(async () => {
  if (streamBusy) return;
  streamBusy = true;
  try {
    genStream.update(pos.x, pos.z);
    osmStream?.update(pos.x, pos.z);
    treeStream?.update(pos.x, pos.z);
    vehicleStream?.update(pos.x, pos.z);
    if (geo.ground && geo.origin) {
      const [lat, lon] = nedToGeo(geo.origin, -pos.z, pos.x);
      if (await heights.stream.ensure(lat, lon, 3000)) {
        world.refreshTerrain();
        geo.demVersion++;
        updateMission();
      }
    }
  } finally {
    streamBusy = false;
  }
}, 500);

// Aerial photos: on their own timer, so waiting for elevation tiles never holds them up.
if (imagery) {
  setInterval(() => {
    if (geo.origin && buffer.has('pos')) imagery.update(geo.origin, pos.x, pos.z, pos.y - world.groundY(pos.x, pos.z));
    if (geo.origin && buffer.has('pos')) surface?.update(pos.x, pos.z, pos.y - world.groundY(pos.x, pos.z));
  }, 250);
}

function onTelemetry(m) {
  switch (m.t) {
    case 'att': buffer.push('att', m.ms, m.q); break;
    case 'pos': buffer.push('pos', m.ms, m.ned); break;
    case 'gps': link.relAlt = m.relAlt; break;
    case 'hb': link.mode = m.mode; link.armed = m.armed; world.drone.userData.setArmed(m.armed); break;
    case 'link':
      link.connected = m.connected;
      break;
    case 'origin': geo.origin = m; startTerrain(); startOsm(); updateMission(); break;
    case 'home': {
      geo.home = m;
      const [x, , z] = nedToThree(m.ned[0], m.ned[1], 0);
      world.setHome(x, z);
      startTerrain();
      startOsm();
      updateMission();
      break;
    }
    case 'terrain': geo.apTerrain = m; break;
    case 'mission': geo.items = m.items; updateMission(); break;
    case 'mcur': world.mission.setCurrent(m.seq, m.state === 3 || m.state === 4); break; // ACTIVE or PAUSED
  }
}

function connect(path, setup) {
  const ws = new WebSocket(`ws://${location.host}${path}`);
  setup(ws);
  ws.addEventListener('close', () => setTimeout(() => connect(path, setup), 1000));
  return ws;
}
connect('/telemetry', (ws) => ws.addEventListener('message', (e) => onTelemetry(JSON.parse(e.data))));

// --- camera --------------------------------------------------------------------------------
const FPV_OFFSET = new THREE.Vector3(0, 0.03, -0.15);       // on the nose, in drone axes
const CHASE_OFFSET = new THREE.Vector3(0, 2, 6);            // 6 m behind (+Z is aft), 2 m up
const MIN_EYE_HEIGHT = 0.15;                                // keep the lens above the ground (3x the near plane)
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const tiltQ = new THREE.Quaternion().setFromAxisAngle(AXIS_X, THREE.MathUtils.degToRad(cfg.tilt));
const yawQ = new THREE.Quaternion();
const CHASE_YAW_TAU = 0.35;                                 // s, how lazily the chase camera follows heading
let chaseYaw = null;
let lastFrameAt = performance.now();
world.drone.userData.setShadowOnly(cfg.camera !== 'chase'); // FPV: invisible, but casts its shadow
const pos = new THREE.Vector3();
const quat = new THREE.Quaternion();
const tmp = new THREE.Vector3();
let qNed = [1, 0, 0, 0];

function updateState() {
  buffer.advance(performance.now());
  const q = buffer.sample('att');
  if (q) { qNed = q; quat.set(...quatToThree(...q)); }
  const p = buffer.sample('pos');
  if (p) pos.set(...nedToThree(...p));
  else pos.set(0, 0, 0); // no EKF position yet: sit at Home

  notice.set(!link.connected ? 'No connection to SITL' : !p ? 'Waiting for position' : null);
}

function placeCamera() {
  const { drone } = world;
  drone.position.copy(pos);
  drone.quaternion.copy(quat);

  const now = performance.now();
  const dt = Math.min(0.5, (now - lastFrameAt) / 1000);
  lastFrameAt = now;

  if (cfg.camera === 'chase') {
    // Follow heading only (no roll/pitch, horizon stays level), smoothed so hover jitter doesn't shake it.
    const yaw = yawFromQuat(...qNed);
    if (chaseYaw == null) chaseYaw = yaw;
    const diff = Math.atan2(Math.sin(yaw - chaseYaw), Math.cos(yaw - chaseYaw)); // shortest way round
    chaseYaw += diff * (1 - Math.exp(-dt / CHASE_YAW_TAU));
    yawQ.setFromAxisAngle(AXIS_Y, -chaseYaw);
    camera.position.copy(CHASE_OFFSET).applyQuaternion(yawQ).add(pos);
    camera.position.y = Math.max(camera.position.y, world.floorY(camera.position.x, camera.position.z) + 0.5);
    camera.lookAt(tmp.copy(pos).addScaledVector(AXIS_Y, 0.5));
  } else {
    camera.position.copy(FPV_OFFSET).applyQuaternion(quat).add(pos);
    camera.position.y = Math.max(camera.position.y, world.floorY(camera.position.x, camera.position.z) + MIN_EYE_HEIGHT);
    camera.quaternion.copy(quat).multiply(tiltQ);
  }
}

/** Diagnostics: where the camera, the drone and the ground are (used by test scripts via page.evaluate). */
window.__debugState = () => ({
  camera: camera.position.toArray().map((v) => +v.toFixed(2)),
  drone: pos.toArray().map((v) => +v.toFixed(2)),
  floorY: +world.floorY(camera.position.x, camera.position.z).toFixed(2),
  groundY: +world.groundY(camera.position.x, camera.position.z).toFixed(2),
  hasTerrain: geo.ground ? heights.name : null,
  pieces: world.pieceCount(),
  imagery: imagery?.stream.counts() ?? null,
  surface: surface?.stream?.counts() ?? null,
  streetCells: geo.streets?.ready.size ?? 0,
  photoTrees: geo.photoTrees ? { tiles: geo.photoTrees.size, trees: [...geo.photoTrees.values()].reduce((a, b) => a + b, 0) } : null,
  vehicles: geo.vehicles ? { tiles: geo.vehicles.size, vehicles: [...geo.vehicles.values()].reduce((a, b) => a + b.length, 0) } : null,
  meshY: (() => { // where the drawn ground really is under the camera
    const g = world.scene.getObjectByName('ground');
    const rc = new THREE.Raycaster(new THREE.Vector3(camera.position.x, 5000, camera.position.z), new THREE.Vector3(0, -1, 0));
    const hit = rc.intersectObject(g)[0];
    return hit ? +hit.point.y.toFixed(2) : null;
  })(),
  groundCenter: world.scene.getObjectByName('ground').position.toArray(),
});

function renderFrame() {
  updateState();
  placeCamera();
  world.update(camera, performance.now() / 1000);
  imagery?.flush();
  surface?.flush();
  renderer.clear();
  renderer.render(world.scene, camera);
  notice.draw();
}

// --- loops ---------------------------------------------------------------------------------
if (headless) {
  let framesWs; // replaced on every reconnect
  connect('/frames', (ws) => { framesWs = ws; });
  const interval = 1000 / cfg.fps;
  let busy = false;
  let next = performance.now();
  // Timing stats, sent to the server every 2 s and shown in /api/status.
  const stats = { frames: 0, renderMs: 0, encodeMs: 0, maxRenderMs: 0 };
  setInterval(() => {
    if (!stats.frames || framesWs.readyState !== WebSocket.OPEN) return;
    framesWs.send(JSON.stringify({
      t: 'stats',
      renderMs: +(stats.renderMs / stats.frames).toFixed(2),
      maxRenderMs: +stats.maxRenderMs.toFixed(2),
      encodeMs: +(stats.encodeMs / stats.frames).toFixed(2),
    }));
    Object.assign(stats, { frames: 0, renderMs: 0, encodeMs: 0, maxRenderMs: 0 });
  }, 2000);

  const tick = () => {
    const now = performance.now();
    next += interval;
    if (next < now) next = now; // fell behind: don't try to catch up with a burst
    setTimeout(tick, next - now);

    // One encode at a time; if the previous toBlob is still running, skip this frame entirely.
    if (busy || framesWs.readyState !== WebSocket.OPEN || framesWs.bufferedAmount > 4_000_000) return;
    const t0 = performance.now();
    renderFrame();
    renderer.getContext().finish(); // wait for the GPU, so renderMs is the real cost of a frame
    const t1 = performance.now();
    busy = true;
    // toBlob snapshots the drawing buffer synchronously, right after render() in the same task.
    renderer.domElement.toBlob((blob) => {
      const t2 = performance.now();
      stats.frames++;
      stats.renderMs += t1 - t0;
      stats.maxRenderMs = Math.max(stats.maxRenderMs, t1 - t0);
      stats.encodeMs += t2 - t1;
      busy = false;
      if (blob && framesWs.readyState === WebSocket.OPEN) framesWs.send(blob);
    }, 'image/jpeg', cfg.quality);
  };
  tick();
} else {
  const MODES = { 0: 'Stabilize', 1: 'Acro', 2: 'AltHold', 3: 'Auto', 4: 'Guided', 5: 'Loiter', 6: 'RTL', 9: 'Land', 16: 'PosHold', 17: 'Brake' };
  let frames = 0, fps = 0, lastFpsAt = performance.now();
  /** Ground under the drone: ArduPilot's terrain database (TERRAIN_REPORT) vs. what we draw. */
  const terrainLine = () => {
    if (!cfg.terrain) return 'terrain off (flat ground)';
    if (!geo.ground) return 'terrain: loading or unavailable (flat ground)';
    const t = geo.apTerrain;
    if (!t) return 'terrain: ours loaded, no TERRAIN_REPORT yet';
    const ours = geo.ground.amsl(t.lat, t.lon);
    // SITL's ground is Home alt + (terrain here - terrain at Home); compare like with like via differences.
    return `terrain (${heights.name}) under drone: ArduPilot ${t.height.toFixed(1)} m, ours ${ours?.toFixed(1) ?? '—'} m AMSL (ours is relative to Home)`;
  };
  const imageryLine = () => {
    if (!imagery) return 'photos off';
    const c = imagery.stream.counts();
    return `photos: ${c.ok} tiles, ${c.waiting} waiting, ${c.absent} not available, ${c.failed} failed`;
  };
  renderer.setAnimationLoop(() => {
    renderFrame();
    frames++;
    const now = performance.now();
    if (now - lastFpsAt >= 1000) { fps = frames; frames = 0; lastFpsAt = now; }
    const lag = buffer.latestMs - buffer.playMs;
    info.textContent = [
      `debug view (not streamed)   ${fps} fps   GPU: ${window.__gpu.renderer}`,
      `camera ${cfg.camera}   fov ${cfg.fov}°   tilt ${cfg.tilt}°`,
      `link ${link.connected ? 'up' : 'DOWN'}   mode ${link.mode == null ? '—' : MODES[link.mode] ?? link.mode}   ${link.armed ? 'ARMED' : 'disarmed'}`,
      buffer.has('pos')
        ? `E ${pos.x.toFixed(1)}  N ${(-pos.z).toFixed(1)}  Up ${pos.y.toFixed(1)} m   heading ${((THREE.MathUtils.radToDeg(yawFromQuat(...qNed)) + 360) % 360).toFixed(0)}°`
        : 'waiting for position…',
      `playback ${Number.isFinite(lag) ? lag.toFixed(0) : '—'} ms behind newest sample   buffer resets ${buffer.resets}`,
      terrainLine(),
      imageryLine(),
      cfg.world !== 'osm' ? 'world: generated (fake villages and woods)'
        : geo.osmOk ? `world: OpenStreetMap, ${geo.osmCells} cells loaded around the drone   © OpenStreetMap contributors`
          : 'world: generated, waiting for OpenStreetMap data',
    ].join('\n');
  });
}
