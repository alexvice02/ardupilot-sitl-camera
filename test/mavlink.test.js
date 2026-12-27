import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync, readdirSync } from 'node:fs';
import { MavLinkProtocolV2, createMavLinkStream, minimal, common } from 'node-mavlink';
import { MavlinkSource, OUR_SYSID, OUR_COMPID, MISSION_REFRESH_MS } from '../src/mavlink.js';

const REG = { ...minimal.REGISTRY, ...common.REGISTRY };

/** A pretend SITL serial port: TCP server that sends MAVLink and records everything it receives. */
class FakeSitl {
  constructor() {
    this.sockets = new Set();
    this.received = []; // { header, name, data }
    this.connections = 0;
    this.seq = 0;
    this.mission = [];        // MissionItemInt-like objects the fake autopilot holds
    this.dropRequests = 0;    // ignore this many mission item requests (lossy link)
    this.silent = false;      // don't answer mission requests at all
    this.server = net.createServer((s) => {
      this.connections++;
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
      s.on('error', () => {});
      createMavLinkStream(s).on('data', (p) => {
        const clazz = REG[p.header.msgid];
        const data = clazz ? p.protocol.data(p.payload, clazz) : null;
        this.received.push({ header: p.header, name: clazz?.MSG_NAME, data });
        this._answerMission(clazz, data, p.header);
      });
    });
  }
  listen(port = 0) {
    return new Promise((r) => this.server.listen(port, '127.0.0.1', () => r(this.server.address().port)));
  }
  send(msg, sysid = 1, compid = 1) {
    const buf = new MavLinkProtocolV2(sysid, compid).serialize(msg, this.seq++ & 0xff);
    for (const s of this.sockets) s.write(buf);
  }
  dropAll() { for (const s of this.sockets) s.destroy(); }
  close() { this.dropAll(); return new Promise((r) => this.server.close(() => r())); }
  intervalRequests() { return this.received.filter((r) => r.name === 'COMMAND_LONG' && r.data.command === 511); }
  named(name) { return this.received.filter((r) => r.name === name); }

  /** Behave like ArduPilot's mission download: COUNT for a list request, ITEM_INT for each request. */
  _answerMission(clazz, d, header) {
    if (this.silent) return;
    if (clazz === common.MissionRequestList) {
      const c = new common.MissionCount();
      Object.assign(c, { targetSystem: header.sysid, targetComponent: header.compid, count: this.mission.length, missionType: 0, opaqueId: 0 });
      this.send(c);
    } else if (clazz === common.MissionRequestInt) {
      if (this.dropRequests > 0) { this.dropRequests--; return; }
      const it = this.mission[d.seq];
      const m = new common.MissionItemInt();
      Object.assign(m, { targetSystem: header.sysid, targetComponent: header.compid, seq: d.seq, frame: it.frame, command: it.command,
        current: 0, autocontinue: 1, param1: 0, param2: 0, param3: 0, param4: 0, x: it.x, y: it.y, z: it.z, missionType: 0 });
      this.send(m);
    }
  }
}

const MISSION = [
  { command: 16, frame: 0, x: -353632680, y: 1491651247, z: 587.31 },  // 0: Home, AMSL
  { command: 22, frame: 3, x: 0, y: 0, z: 20 },                         // 1: takeoff to 20 m
  { command: 16, frame: 3, x: -353628541, y: 1491651803, z: 30 },       // 2: waypoint
  { command: 178, frame: 2, x: 0, y: 0, z: 0 },                         // 3: DO_CHANGE_SPEED
  { command: 20, frame: 3, x: 0, y: 0, z: 0 },                          // 4: RTL
];

const heartbeat = ({ gcs = false, armed = false, mode = 0 } = {}) => {
  const hb = new minimal.Heartbeat();
  hb.type = gcs ? minimal.MavType.GCS : minimal.MavType.QUADROTOR;
  hb.autopilot = gcs ? minimal.MavAutopilot.INVALID : minimal.MavAutopilot.ARDUPILOTMEGA;
  hb.baseMode = minimal.MavModeFlag.CUSTOM_MODE_ENABLED | (armed ? minimal.MavModeFlag.SAFETY_ARMED : 0);
  hb.customMode = mode;
  hb.systemStatus = minimal.MavState.ACTIVE;
  hb.mavlinkVersion = 3;
  return hb;
};
const attitude = (ms, q = [1, 0, 0, 0]) => {
  const m = new common.AttitudeQuaternion();
  m.timeBootMs = ms; [m.q1, m.q2, m.q3, m.q4] = q; m.reprOffsetQ = [0, 0, 0, 0];
  return m;
};
const localPos = (ms, [x, y, z]) => {
  const m = new common.LocalPositionNed();
  Object.assign(m, { timeBootMs: ms, x, y, z, vx: 1, vy: 2, vz: -0.5 });
  return m;
};

async function waitFor(cond, timeoutMs = 3000, what = 'condition') {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cleanup = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

async function setup({ sourceOpts = {} } = {}) {
  const sitl = new FakeSitl();
  const port = await sitl.listen();
  const msgs = [];
  const logs = [];
  const src = new MavlinkSource({ host: '127.0.0.1', port, reconnectMs: 200, log: (s) => logs.push(s), ...sourceOpts });
  src.on('msg', (m) => msgs.push(m));
  src.start();
  cleanup.push(() => src.stop(), () => sitl.close(), () => assertOnlyAllowedTraffic(sitl));
  await waitFor(() => sitl.sockets.size === 1, 3000, 'TCP connection');
  return { sitl, src, msgs, logs, port };
}

/**
 * Every byte we ever sent must be from sysid 245 and either COMMAND_LONG(SET_MESSAGE_INTERVAL) or one
 * of the three mission *reading* messages (for the flight plan, not fence/rally). No heartbeats,
 * no mission writing, no other commands.
 */
const READ_MISSION = new Set(['MISSION_REQUEST_LIST', 'MISSION_REQUEST_INT', 'MISSION_ACK']);
function assertOnlyAllowedTraffic(sitl) {
  for (const r of sitl.received) {
    assert.equal(r.header.sysid, OUR_SYSID, 'our sysid is 245');
    assert.equal(r.header.compid, OUR_COMPID);
    if (r.name === 'COMMAND_LONG') assert.equal(r.data.command, common.MavCmd.SET_MESSAGE_INTERVAL);
    else {
      assert.ok(READ_MISSION.has(r.name), `unexpected outgoing ${r.name}`);
      assert.equal(r.data.missionType, 0);
    }
  }
}

test('defaults: reconnect every 1.5 s', () => {
  assert.equal(new MavlinkSource({ host: 'x', port: 1 }).reconnectMs, 1500);
});

test("ignores Mission Planner's heartbeat; requests 50/50/5 Hz from the autopilot's sysid/compid", async () => {
  const { sitl, msgs } = await setup();
  sitl.send(heartbeat({ gcs: true }), 255, 190); // Mission Planner, routed by SITL to our port
  await sleep(300);
  assert.equal(sitl.received.length, 0, 'nothing sent before the autopilot heartbeat');
  assert.ok(!msgs.some((m) => m.t === 'link' && m.connected));

  sitl.send(heartbeat({ armed: true, mode: 4 }), 7, 1); // vehicle with a non-default sysid
  await waitFor(() => sitl.intervalRequests().length === 7, 2000, 'interval requests');
  const req = sitl.intervalRequests().map((r) => r.data);
  for (const r of req) {
    assert.equal(r.targetSystem, 7);
    assert.equal(r.targetComponent, 1);
  }
  assert.deepEqual(req.map((r) => [r._param1, r._param2]),
    [[31, 20000], [32, 20000], [33, 200000], [42, 1000000], [49, 2000000], [242, 2000000], [136, 1000000]]);
  assert.ok(msgs.some((m) => m.t === 'link' && m.connected));
  assert.deepEqual(msgs.find((m) => m.t === 'hb'), { t: 'hb', mode: 4, armed: true });
});

test('converts ATTITUDE_QUATERNION, LOCAL_POSITION_NED, GLOBAL_POSITION_INT; ignores other systems', async () => {
  const { sitl, msgs } = await setup();
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);
  const q = [0.9238795, 0, 0, 0.3826834]; // yaw 45°
  sitl.send(attitude(1000, q));
  sitl.send(localPos(1000, [10, -5, -20]));
  const g = new common.GlobalPositionInt();
  Object.assign(g, { timeBootMs: 1000, lat: 504501234, lon: 305234567, alt: 190000, relativeAlt: 20500, vx: 0, vy: 0, vz: 0, hdg: 4500 });
  sitl.send(g);
  sitl.send(attitude(1000, [0, 1, 0, 0]), 2, 1); // another vehicle: must be ignored
  await waitFor(() => msgs.some((m) => m.t === 'gps'), 2000, 'gps');
  await sleep(100);

  const att = msgs.filter((m) => m.t === 'att');
  assert.equal(att.length, 1);
  assert.equal(att[0].ms, 1000);
  att[0].q.forEach((v, i) => assert.ok(Math.abs(v - q[i]) < 1e-6));
  const pos = msgs.find((m) => m.t === 'pos');
  assert.deepEqual(pos.ned, [10, -5, -20]);
  assert.deepEqual(pos.vel, [1, 2, -0.5]);
  const gps = msgs.find((m) => m.t === 'gps');
  assert.ok(Math.abs(gps.lat - 50.4501234) < 1e-9 && Math.abs(gps.lon - 30.5234567) < 1e-9);
  assert.equal(gps.relAlt, 20.5);
  assert.equal(gps.hdg, 45);
});

test('connection drop: link goes down, reconnects, asks for the rates again', async () => {
  const { sitl, msgs } = await setup();
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);

  sitl.dropAll();
  await waitFor(() => msgs.some((m) => m.t === 'link' && !m.connected), 2000, 'link down');
  await waitFor(() => sitl.connections === 2 && sitl.sockets.size === 1, 3000, 'reconnect');
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 14, 2000, 'second round of interval requests');
  assert.equal(msgs.filter((m) => m.t === 'link' && m.connected).length, 2);
});

test('SITL not started yet: keeps retrying without crashing, connects when it appears', async () => {
  // Find a free port, then leave it closed.
  const probe = net.createServer();
  const port = await new Promise((r) => probe.listen(0, '127.0.0.1', () => r(probe.address().port)));
  await new Promise((r) => probe.close(r));

  const src = new MavlinkSource({ host: '127.0.0.1', port, reconnectMs: 100 });
  src.start();
  cleanup.push(() => src.stop());
  await sleep(450); // several refused attempts

  const sitl = new FakeSitl();
  await sitl.listen(port);
  cleanup.push(() => sitl.close(), () => assertOnlyAllowedTraffic(sitl));
  await waitFor(() => sitl.sockets.size === 1, 2000, 'late connection');
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);
  assert.equal(src.connected, true);
});

test('falls back to the spare port (5763 role) when the primary is closed', async () => {
  const probe = net.createServer();
  const closedPort = await new Promise((r) => probe.listen(0, '127.0.0.1', () => r(probe.address().port)));
  await new Promise((r) => probe.close(r));
  const sitl = new FakeSitl();
  const spare = await sitl.listen();
  const src = new MavlinkSource({ host: '127.0.0.1', port: closedPort, fallbackPort: spare, reconnectMs: 100 });
  src.start();
  cleanup.push(() => src.stop(), () => sitl.close(), () => assertOnlyAllowedTraffic(sitl));
  await waitFor(() => sitl.sockets.size === 1, 2000, 'connection on the spare port');
});

test('SITL restarted behind a live TCP link (time_boot_ms backwards): rates requested again', async () => {
  const { sitl } = await setup();
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);
  sitl.send(attitude(60_000));
  sitl.send(attitude(60_020));
  sitl.send(attitude(150)); // rebooted
  await waitFor(() => sitl.intervalRequests().length === 14, 2000, 're-request after reboot');
});

test('no data after the request: asks again', async () => {
  const { sitl } = await setup({ sourceOpts: { streamTimeoutMs: 500 } });
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);
  const keepAlive = setInterval(() => sitl.send(heartbeat()), 200);
  cleanup.push(() => clearInterval(keepAlive));
  await waitFor(() => sitl.intervalRequests().length === 14, 2500, 're-request after silence');
});

test('heartbeat timeout marks the link down even if TCP stays open', async () => {
  const { sitl, src } = await setup({ sourceOpts: { heartbeatTimeoutMs: 400 } });
  sitl.send(heartbeat());
  await waitFor(() => src.connected);
  await waitFor(() => !src.connected, 2000, 'link down after silence');
  assert.equal(sitl.sockets.size, 1);
});

test('refuses to send anything but SET_MESSAGE_INTERVAL', () => {
  const src = new MavlinkSource({ host: '127.0.0.1', port: 1 });
  const arm = new common.ComponentArmDisarmCommand(1, 1);
  assert.throws(() => src._send(arm), /not allowed/);
  assert.throws(() => src._send(heartbeat()), /not allowed/);
  const mode = new common.SetMode();
  assert.throws(() => src._send(mode), /not allowed/);
});

test('only src/mavlink.js talks MAVLink (no other module imports node-mavlink or serializes)', () => {
  for (const dir of ['src', 'web']) {
    for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url))) {
      if (!f.endsWith('.js') || `${dir}/${f}` === 'src/mavlink.js') continue;
      const code = readFileSync(new URL(`../${dir}/${f}`, import.meta.url), 'utf8');
      assert.doesNotMatch(code, /node-mavlink|\.serialize\(/, `${dir}/${f}`);
    }
  }
});

// --- stage 4a: map anchor and mission ------------------------------------------------------------

test('origin and Home are converted to degrees and metres', async () => {
  const { sitl, msgs } = await setup();
  sitl.send(heartbeat());
  await waitFor(() => sitl.intervalRequests().length === 7);
  const o = new common.GpsGlobalOrigin();
  Object.assign(o, { latitude: -353633509, longitude: 1491652421, altitude: 587150, timeUsec: 0n });
  sitl.send(o);
  const h = new common.HomePosition();
  Object.assign(h, { latitude: -353632680, longitude: 1491651247, altitude: 587310, x: 9.23, y: -10.66, z: -0.16, q: [1, 0, 0, 0], approachX: 0, approachY: 0, approachZ: 0, timeUsec: 0n });
  sitl.send(h);
  await waitFor(() => msgs.some((m) => m.t === 'home'), 2000, 'home');
  assert.deepEqual(msgs.find((m) => m.t === 'origin'), { t: 'origin', lat: -35.3633509, lon: 149.1652421, alt: 587.15 });
  const home = msgs.find((m) => m.t === 'home');
  assert.equal(home.alt, 587.31);
  assert.ok(Math.abs(home.ned[0] - 9.23) < 1e-5);
});

test('reads the whole mission, acknowledges it, emits it once', async () => {
  const { sitl, msgs } = await setup();
  sitl.mission = MISSION;
  sitl.send(heartbeat());
  await waitFor(() => msgs.some((m) => m.t === 'mission'), 3000, 'mission');
  const mission = msgs.find((m) => m.t === 'mission');
  assert.equal(mission.items.length, 5);
  assert.deepEqual(mission.items.map((i) => i.command), [16, 22, 16, 178, 20]);
  assert.ok(Math.abs(mission.items[2].lat - -35.3628541) < 1e-9 && Math.abs(mission.items[2].lon - 149.1651803) < 1e-9);
  assert.equal(mission.items[2].alt, 30);
  assert.equal(mission.items[2].frame, 3);
  await waitFor(() => sitl.named('MISSION_ACK').length === 1, 1000, 'ack');
  assert.equal(sitl.named('MISSION_ACK')[0].data.type, 0);
  assert.deepEqual(sitl.named('MISSION_REQUEST_INT').map((r) => r.data.seq), [0, 1, 2, 3, 4]);
  for (const r of [...sitl.named('MISSION_REQUEST_LIST'), ...sitl.named('MISSION_REQUEST_INT')]) {
    assert.equal(r.data.targetSystem, 1);
  }
});

test('lost mission request is retried', async () => {
  const { sitl, msgs } = await setup();
  sitl.mission = MISSION;
  sitl.dropRequests = 1;
  sitl.send(heartbeat());
  await waitFor(() => msgs.some((m) => m.t === 'mission'), 4000, 'mission despite a lost request');
  assert.deepEqual(sitl.named('MISSION_REQUEST_INT').map((r) => r.data.seq), [0, 0, 1, 2, 3, 4]);
});

test('a new upload (MISSION_CURRENT total changes) is read again; the same mission is not re-emitted', async () => {
  const { sitl, msgs } = await setup();
  sitl.mission = MISSION;
  sitl.send(heartbeat());
  await waitFor(() => msgs.some((m) => m.t === 'mission'));
  const cur = (total, seq = 1) => { const c = new common.MissionCurrent(); Object.assign(c, { seq, total, missionState: 3, missionMode: 1, missionId: 0, fenceId: 0, rallyPointsId: 0 }); return c; };
  sitl.send(cur(4));
  sitl.send(cur(4, 2));
  await sleep(200);
  assert.equal(sitl.named('MISSION_REQUEST_LIST').length, 1, 'same count: no re-read');
  assert.deepEqual(msgs.filter((m) => m.t === 'mcur').at(-1), { t: 'mcur', seq: 2, total: 4, state: 3 });

  sitl.mission = MISSION.slice(0, 3); // "uploaded" a shorter mission
  sitl.send(cur(2));
  await waitFor(() => msgs.filter((m) => m.t === 'mission').length === 2, 3000, 'second mission');
  assert.equal(msgs.filter((m) => m.t === 'mission')[1].items.length, 3);
});

test('mission answers addressed to Mission Planner are ignored', async () => {
  const { sitl, msgs, src } = await setup();
  sitl.send(heartbeat());
  await waitFor(() => msgs.some((m) => m.t === 'mission'), 3000, 'empty mission');
  sitl.silent = true; // our own request stays unanswered, so only MP's COUNT arrives
  src._startMissionDownload();
  assert.equal(src.fetch?.step, 'count');
  const c = new common.MissionCount();
  Object.assign(c, { targetSystem: 255, targetComponent: 190, count: 7, missionType: 0, opaqueId: 0 }); // for MP
  sitl.send(c);
  await sleep(200);
  assert.equal(sitl.named('MISSION_REQUEST_INT').length, 0, 'did not start reading 7 items meant for MP');
  assert.equal(src.fetch?.step, 'count', 'still waiting for our own answer');
});

test('mission refresh interval is 15 s', () => assert.equal(MISSION_REFRESH_MS, 15000));

test('refuses to write a mission', () => {
  const src = new MavlinkSource({ host: '127.0.0.1', port: 1 });
  assert.throws(() => src._send(new common.MissionCount()), /not allowed/);
  assert.throws(() => src._send(new common.MissionItemInt()), /not allowed/);
  assert.throws(() => src._send(new common.MissionClearAll()), /not allowed/);
  assert.throws(() => src._send(new common.MissionSetCurrent()), /not allowed/);
});
