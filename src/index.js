// Entry point: parse arguments, start server + telemetry source + headless renderer, clean shutdown.

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { MjpegHub } from './mjpeg.js';
import { createServer } from './server.js';
import { Renderer } from './renderer.js';
import { DemoSource } from './demo.js';
import { MavlinkSource } from './mavlink.js';
import { DemTiles } from './tiles.js';
import { ApTerrain } from './ap-terrain.js';
import { OsmData } from './osm.js';
import { Vehicles } from './vehicles.js';
import { ImageryTiles, chooseProviders, readMapboxToken } from './imagery.js';

const HELP = `ArduPilot SITL Camera: FPV picture of an ArduPilot SITL flight as MJPEG for Mission Planner.

Usage: npm start -- [options]      (npm run demo  = fake flight without SITL)

  --sitl host:port   SITL MAVLink TCP port            (default 127.0.0.1:5763)
  --port N           HTTP port, 127.0.0.1 only        (default 8090)
  --camera fpv|chase camera                           (default fpv)
  --fov DEG          horizontal field of view         (default 90)
  --tilt DEG         FPV camera up-tilt               (default 0)
  --size WxH         frame size                       (default 960x540)
  --fps N            frames per second                (default 25)
  --quality Q        JPEG quality 0..1                (default 0.75)
  --terrain on|off   relief from elevation data       (default on; use off if SITL has SIM_TERRAIN=0)
  --world osm|generated  real buildings/woods from OpenStreetMap, or the made-up villages (default osm)
  --imagery auto|mapbox|act|off  photos on the ground (default auto: ACT aerial photos around Canberra,
                     Mapbox elsewhere if mapbox-token.txt exists)
  --vehicles on|off  3D vehicles where the photos show them (default on; needs photos and --world osm)
  --demo             fake telemetry, no SITL needed
  --no-browser       do not start the headless renderer (debug: open / in a browser)
  --browser PATH     explicit Chrome/Chromium executable
  -h, --help
`;

export function parseConfig(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      sitl: { type: 'string', default: '127.0.0.1:5763' },
      port: { type: 'string', default: '8090' },
      camera: { type: 'string', default: 'fpv' },
      fov: { type: 'string', default: '90' },
      tilt: { type: 'string', default: '0' },
      size: { type: 'string', default: '960x540' },
      fps: { type: 'string', default: '25' },
      quality: { type: 'string', default: '0.75' },
      terrain: { type: 'string', default: 'on' },
      world: { type: 'string', default: 'osm' },
      imagery: { type: 'string', default: 'auto' },
      vehicles: { type: 'string', default: 'on' },
      'ground-details': { type: 'string', default: 'on' },
      demo: { type: 'boolean', default: false },
      'no-browser': { type: 'boolean', default: false },
      browser: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  const num = (name, v, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`--${name} must be a number in ${min}..${max}, got "${v}"`);
    return n;
  };
  const size = /^(\d+)x(\d+)$/i.exec(values.size);
  if (!size) throw new Error(`--size must look like 960x540, got "${values.size}"`);
  if (!['fpv', 'chase'].includes(values.camera)) throw new Error(`--camera must be fpv or chase, got "${values.camera}"`);
  if (!['on', 'off'].includes(values.terrain)) throw new Error(`--terrain must be on or off, got "${values.terrain}"`);
  if (!['osm', 'generated'].includes(values.world)) throw new Error(`--world must be osm or generated, got "${values.world}"`);
  if (!['auto', 'mapbox', 'act', 'off'].includes(values.imagery)) throw new Error(`--imagery must be auto, mapbox, act or off, got "${values.imagery}"`);
  if (!['on', 'off'].includes(values.vehicles)) throw new Error(`--vehicles must be on or off, got "${values.vehicles}"`);
  const [sitlHost, sitlPort] = values.sitl.split(':');

  return {
    help: values.help,
    demo: values.demo,
    browser: !values['no-browser'],
    browserPath: values.browser,
    imagery: values.demo ? 'off' : values.imagery, // the demo has no map position
    port: num('port', values.port, 1, 65535),
    sitl: { host: sitlHost || '127.0.0.1', port: num('sitl port', sitlPort ?? '5763', 1, 65535) },
    // Sent to the page via /api/config:
    render: {
      demo: values.demo,
      camera: values.camera,
      fov: num('fov', values.fov, 10, 170),
      tilt: num('tilt', values.tilt, -90, 90),
      width: num('size', size[1], 64, 3840),
      height: num('size', size[2], 64, 2160),
      fps: num('fps', values.fps, 1, 60),
      quality: num('quality', values.quality, 0.1, 1),
      terrain: values.terrain === 'on' && !values.demo, // the demo has no map position
      world: values.demo ? 'generated' : values.world,
      imagery: !values.demo && values.imagery !== 'off',
      vehicles: !values.demo && values.imagery !== 'off' && values.world === 'osm' && values.vehicles === 'on',
      groundDetails: !values.demo && values.imagery !== 'off' && values.world === 'osm' && values['ground-details'] === 'on',
    },
  };
}

const log = (msg) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

async function main() {
  let cfg;
  try {
    cfg = parseConfig(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (cfg.help) return console.log(HELP);

  let imagery = null;
  if (cfg.imagery !== 'off') {
    try {
      const token = cfg.imagery === 'act' ? null : readMapboxToken();
      imagery = new ImageryTiles({ providers: chooseProviders(cfg.imagery, token), log });
      log(`imagery: ${imagery.sources.map((s) => s.name).join(', then ')}${cfg.imagery === 'auto' && !token ? ' (Canberra only; for other places add mapbox-token.txt, see README)' : ''}`);
    } catch (e) {
      console.error(e.message);
      process.exit(2);
    }
  }

  let source;
  if (cfg.demo) {
    source = new DemoSource();
    log('demo telemetry: circling Home, 60 m radius, 10-40 m altitude');
  } else {
    // Mission Planner holds SITL's first port (5760); we take the third one, 5763, and 5762 as a spare.
    const fallbackPort = cfg.sitl.port === 5763 ? 5762 : null;
    source = new MavlinkSource({ ...cfg.sitl, fallbackPort, log });
    log(`SITL: connecting to ${cfg.sitl.host}:${cfg.sitl.port}${fallbackPort ? ` (or ${fallbackPort})` : ''}`);
  }

  const hub = new MjpegHub();
  const tiles = cfg.render.terrain ? new DemTiles({ log }) : null;
  const ground = cfg.render.terrain ? new ApTerrain({ log }) : null;
  const osm = cfg.render.world === 'osm' ? new OsmData({ log }) : null;
  const vehicles = cfg.render.vehicles ? new Vehicles({ imagery, log }) : null;
  const server = createServer({ hub, config: cfg.render, source, tiles, osm, imagery, vehicles, ground, log });
  source.start(); // after createServer, so the server sees the first 'link' message
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', resolve);
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `port ${cfg.port} is busy: is another copy running? Try --port.` : e.message);
    process.exit(1);
  });

  const base = `http://127.0.0.1:${cfg.port}`;
  log(`MJPEG for Mission Planner: ${base}/camera.mjpg`);
  log(`debug view: ${base}/   status: ${base}/api/status`);

  let renderer = null;
  if (cfg.browser) {
    renderer = new Renderer({
      url: `${base}/?headless=1`,
      width: cfg.render.width,
      height: cfg.render.height,
      executablePath: cfg.browserPath,
      lastFrameAt: () => hub.lastFrameAt,
      log,
    });
    renderer.start().catch((e) => {
      log(`headless renderer failed: ${e.message}`);
      log('the MJPEG stream keeps serving the placeholder image.');
    });
  }

  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${sig}: shutting down`);
    const force = setTimeout(() => process.exit(1), 5000);
    source.stop();
    await renderer?.stop();
    await server.closeAll();
    clearTimeout(force);
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => shutdown(sig));
}

// Run only when started directly (tests import parseConfig without starting anything).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
