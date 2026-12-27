// MAVLink connection to SITL over TCP. Read-only: we only ask for message rates and read the mission.
//
// Short glossary:
//  - sysid/compid: every MAVLink sender has a system id (the vehicle is usually 1, Mission Planner 255)
//    and a component id (the autopilot itself is 1). We use sysid 245 so we are never mistaken for
//    Mission Planner (ArduPilot's GCS failsafe watches sysid 255 heartbeats). We never send HEARTBEAT.
//  - HEARTBEAT: 1 Hz "I'm alive" from everyone. Mission Planner's heartbeats are routed by SITL to our
//    port too, so the autopilot is recognised by type != GCS and autopilot != INVALID.
//  - SET_MESSAGE_INTERVAL (MAV_CMD 511, sent inside COMMAND_LONG): "send me message X every N µs".
//    ArduPilot applies it only to the link it came in on, so Mission Planner's rates are untouched.
//  - time_boot_ms: autopilot's clock since boot. Going backwards means SITL was restarted.
//  - LOCAL_POSITION_NED appears only once the EKF (the position estimator) has a position.
//  - GPS_GLOBAL_ORIGIN: lat/lon/alt of the EKF origin, i.e. of LOCAL_POSITION_NED (0,0,0). Ties the scene to the map.
//  - Mission download: MISSION_REQUEST_LIST -> MISSION_COUNT, then MISSION_REQUEST_INT(seq) ->
//    MISSION_ITEM_INT for every item, then MISSION_ACK. Item 0 is Home in ArduPilot.
//    MISSION_CURRENT tells which item is active (and the item count, so we notice a new upload).

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { MavLinkProtocolV2, createMavLinkStream, minimal, common } from 'node-mavlink';

export const OUR_SYSID = 245;
export const OUR_COMPID = 25; // MAV_COMP_ID_USER1

/** Messages we ask for and their interval in microseconds. HEARTBEAT keeps its default rate. */
export const STREAMS = [
  { msg: common.AttitudeQuaternion, intervalUs: 20_000 },  // 31, 50 Hz
  { msg: common.LocalPositionNed, intervalUs: 20_000 },    // 32, 50 Hz
  { msg: common.GlobalPositionInt, intervalUs: 200_000 },  // 33,  5 Hz
  { msg: common.MissionCurrent, intervalUs: 1_000_000 },   // 42,  1 Hz
  { msg: common.GpsGlobalOrigin, intervalUs: 2_000_000 },  // 49,  0.5 Hz
  { msg: common.HomePosition, intervalUs: 2_000_000 },     // 242, 0.5 Hz
  { msg: common.TerrainReport, intervalUs: 1_000_000 },    // 136, 1 Hz: ground height under the drone, per ArduPilot
];

/** The only commands this program is allowed to send. */
export const ALLOWED_COMMANDS = new Set([common.MavCmd.SET_MESSAGE_INTERVAL]);
/** The only other messages it may send: reading the mission (never writing it). */
export const ALLOWED_MESSAGES = [common.MissionRequestList, common.MissionRequestInt, common.MissionAck];

const MISSION = common.MavMissionType.MISSION; // 0: the flight plan, not fence/rally points
const MISSION_STEP_TIMEOUT_MS = 1000;
const MISSION_MAX_TRIES = 5;
export const MISSION_REFRESH_MS = 15_000;

const REGISTRY = {
  [minimal.Heartbeat.MSG_ID]: minimal.Heartbeat,
  [common.AttitudeQuaternion.MSG_ID]: common.AttitudeQuaternion,
  [common.LocalPositionNed.MSG_ID]: common.LocalPositionNed,
  [common.GlobalPositionInt.MSG_ID]: common.GlobalPositionInt,
  [common.CommandAck.MSG_ID]: common.CommandAck,
  [common.MissionCurrent.MSG_ID]: common.MissionCurrent,
  [common.GpsGlobalOrigin.MSG_ID]: common.GpsGlobalOrigin,
  [common.HomePosition.MSG_ID]: common.HomePosition,
  [common.TerrainReport.MSG_ID]: common.TerrainReport,
  [common.MissionCount.MSG_ID]: common.MissionCount,
  [common.MissionItemInt.MSG_ID]: common.MissionItemInt,
};

const ARMED_FLAG = minimal.MavModeFlag.SAFETY_ARMED; // 128

export const isAutopilotHeartbeat = (hb) =>
  hb.type !== minimal.MavType.GCS && hb.autopilot !== minimal.MavAutopilot.INVALID;

/**
 * Emits 'msg' with the same objects as DemoSource:
 *   { t: 'link', connected, endpoint }   TCP + autopilot heartbeat state
 *   { t: 'hb', mode, armed }
 *   { t: 'att', ms, q: [w, x, y, z] }
 *   { t: 'pos', ms, ned: [n, e, d], vel: [vn, ve, vd] }
 *   { t: 'gps', ms, lat, lon, relAlt, hdg }
 *   { t: 'origin', lat, lon, alt }               EKF origin (alt AMSL, m)
 *   { t: 'home', lat, lon, alt, ned: [n, e, d] } Home (alt AMSL, m; ned relative to the origin)
 *   { t: 'mission', items: [{ seq, command, frame, lat, lon, alt, params: [p1..p4] }] }  emitted when it changes
 *   { t: 'mcur', seq, total, state }             MISSION_CURRENT
 *   { t: 'terrain', lat, lon, height, above }    TERRAIN_REPORT: ground AMSL under the drone, height above it
 */
export class MavlinkSource extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.host
   * @param {number} o.port
   * @param {number|null} [o.fallbackPort]   tried in turn with `port` while neither answers
   * @param {number} [o.reconnectMs]
   * @param {number} [o.heartbeatTimeoutMs]  no autopilot heartbeat for this long = link lost
   * @param {number} [o.streamTimeoutMs]     no ATTITUDE_QUATERNION this long after the request = ask again
   * @param {(s: string) => void} [o.log]
   */
  constructor({ host, port, fallbackPort = null, reconnectMs = 1500, heartbeatTimeoutMs = 3000, streamTimeoutMs = 5000, log = () => {} }) {
    super();
    Object.assign(this, { host, port, fallbackPort, reconnectMs, heartbeatTimeoutMs, streamTimeoutMs, log });
    this.protocol = new MavLinkProtocolV2(OUR_SYSID, OUR_COMPID);
    this.seq = 0;
    this.socket = null;
    this.target = null;        // { sysid, compid } of the autopilot on this connection
    this.connected = false;    // TCP up AND autopilot heartbeat seen recently
    this.stopped = true;
    this.attempt = 0;
    this.stats = { connects: 0, intervalRequests: 0, packets: 0, missionDownloads: 0 };
  }

  get endpoint() {
    return this.socket ? `${this.host}:${this.socket.remotePort ?? this._port}` : null;
  }

  start() {
    this.stopped = false;
    this._connect();
    this._watch = setInterval(() => this._checkHealth(), 500);
    this._watch.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this._watch);
    clearTimeout(this._retry);
    this.socket?.destroy();
    this.socket = null;
  }

  _nextPort() {
    if (!this.fallbackPort) return this.port;
    return this.attempt++ % 2 === 0 ? this.port : this.fallbackPort;
  }

  _connect() {
    if (this.stopped) return;
    const port = this._nextPort();
    this._port = port;
    const socket = net.connect({ host: this.host, port });
    socket.setNoDelay(true);
    this.socket = socket;
    let opened = false;

    socket.once('connect', () => {
      opened = true;
      this.attempt = 0; // next time start again from the primary port
      this.stats.connects++;
      this.log(`SITL: TCP connected to ${this.host}:${port}, waiting for autopilot heartbeat`);
      this._resetSession();
      const stream = createMavLinkStream(socket);
      stream.on('data', (packet) => this._onPacket(packet));
      stream.on('error', (e) => this.log(`SITL: parse error: ${e.message}`));
    });
    socket.on('error', (e) => {
      if (opened) this.log(`SITL: connection error: ${e.message}`);
    });
    socket.once('close', () => {
      if (this.socket === socket) this.socket = null;
      if (opened) this.log(`SITL: connection to ${this.host}:${port} closed`);
      this._setConnected(false);
      if (!this.stopped) {
        clearTimeout(this._retry);
        this._retry = setTimeout(() => this._connect(), this.reconnectMs);
      }
    });
  }

  _resetSession() {
    this.target = null;
    this.lastHeartbeatAt = 0;
    this.lastAttAt = 0;
    this.requestedAt = 0;
    this.lastBootMs = -1;
    this.fetch = null;          // mission download in progress
    this.lastMissionAt = 0;
    this.missionKey = null;     // JSON of the last emitted mission, to emit only on change
    this.lastTotal = null;
  }

  _setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('msg', { t: 'link', connected: v, endpoint: v ? `${this.host}:${this._port}` : null });
  }

  _checkHealth() {
    if (!this.socket || !this.target) return;
    const now = Date.now();
    if (now - this.lastHeartbeatAt > this.heartbeatTimeoutMs) this._setConnected(false);
    // Rates requested but nothing arrives (lost command, SITL busy booting): ask again.
    if (this.requestedAt && now - Math.max(this.lastAttAt, this.requestedAt) > this.streamTimeoutMs) {
      this.log('SITL: no attitude data since the rate request, asking again');
      this._requestStreams();
    }
    // Mission: retry a lost step; re-read now and then in case it changed without us noticing.
    if (this.fetch && now > this.fetch.deadline) {
      if (++this.fetch.tries >= MISSION_MAX_TRIES) {
        this.log('SITL: mission download timed out, will try again later');
        this.fetch = null;
        this.lastMissionAt = now;
      } else {
        this._missionSendStep();
      }
    }
    if (!this.fetch && now - this.lastMissionAt > MISSION_REFRESH_MS) this._startMissionDownload();
  }

  _onPacket(packet) {
    this.stats.packets++;
    const { sysid, compid, msgid } = packet.header;
    const clazz = REGISTRY[msgid];
    if (!clazz) return;

    if (!this.target) {
      if (msgid !== minimal.Heartbeat.MSG_ID) return;
      const hb = packet.protocol.data(packet.payload, clazz);
      if (!isAutopilotHeartbeat(hb)) return; // e.g. Mission Planner's own heartbeat routed to us
      this.target = { sysid, compid };
      this.log(`SITL: autopilot found, sysid ${sysid} compid ${compid}`);
      this.lastHeartbeatAt = Date.now();
      this._setConnected(true);
      this._requestStreams();
      this._startMissionDownload();
    }
    if (sysid !== this.target.sysid || compid !== this.target.compid) return;

    const m = packet.protocol.data(packet.payload, clazz);
    switch (msgid) {
      case minimal.Heartbeat.MSG_ID: {
        if (!isAutopilotHeartbeat(m)) return;
        this.lastHeartbeatAt = Date.now();
        this._setConnected(true);
        this.emit('msg', { t: 'hb', mode: m.customMode, armed: (m.baseMode & ARMED_FLAG) !== 0 });
        break;
      }
      case common.AttitudeQuaternion.MSG_ID:
        this._bootClock(m.timeBootMs);
        this.lastAttAt = Date.now();
        this.emit('msg', { t: 'att', ms: m.timeBootMs, q: [m.q1, m.q2, m.q3, m.q4] });
        break;
      case common.LocalPositionNed.MSG_ID:
        this._bootClock(m.timeBootMs);
        this.emit('msg', { t: 'pos', ms: m.timeBootMs, ned: [m.x, m.y, m.z], vel: [m.vx, m.vy, m.vz] });
        break;
      case common.GlobalPositionInt.MSG_ID:
        this._bootClock(m.timeBootMs);
        this.emit('msg', {
          t: 'gps', ms: m.timeBootMs,
          lat: m.lat / 1e7, lon: m.lon / 1e7,               // degE7 -> degrees
          relAlt: m.relativeAlt / 1000,                     // mm -> m above Home
          hdg: m.hdg === 65535 ? null : m.hdg / 100,        // cdeg -> deg, 65535 = unknown
        });
        break;
      case common.GpsGlobalOrigin.MSG_ID:
        this.emit('msg', { t: 'origin', lat: m.latitude / 1e7, lon: m.longitude / 1e7, alt: m.altitude / 1000 });
        break;
      case common.HomePosition.MSG_ID:
        this.emit('msg', { t: 'home', lat: m.latitude / 1e7, lon: m.longitude / 1e7, alt: m.altitude / 1000, ned: [m.x, m.y, m.z] });
        break;
      case common.TerrainReport.MSG_ID:
        if (m.pending > 0 && m.terrainHeight === 0) return; // data not loaded yet
        this.emit('msg', { t: 'terrain', lat: m.lat / 1e7, lon: m.lon / 1e7, height: m.terrainHeight, above: m.currentHeight });
        break;
      case common.MissionCurrent.MSG_ID:
        this.emit('msg', { t: 'mcur', seq: m.seq, total: m.total, state: m.missionState });
        // A different item count means someone uploaded a new mission: read it again.
        if (this.lastTotal != null && m.total !== this.lastTotal && !this.fetch) this._startMissionDownload();
        this.lastTotal = m.total;
        break;
      case common.MissionCount.MSG_ID:
      case common.MissionItemInt.MSG_ID:
        // Answers to Mission Planner's own requests are addressed to it, not us.
        if (m.targetSystem !== OUR_SYSID || m.missionType !== MISSION) return;
        this._onMissionPacket(msgid, m);
        break;
      case common.CommandAck.MSG_ID:
        if (m.command === common.MavCmd.SET_MESSAGE_INTERVAL && m.result !== common.MavResult.ACCEPTED) {
          this.log(`SITL: SET_MESSAGE_INTERVAL rejected, result ${m.result}`);
        }
        break;
    }
  }

  /**
   * Track time_boot_ms across all messages. A jump backwards by more than a second means the
   * autopilot rebooted while our TCP link stayed up: its new boot forgot our rates, so ask again.
   * (The page notices the same jump and clears its interpolation buffer.)
   */
  _bootClock(ms) {
    const back = this.lastBootMs >= 0 && ms < this.lastBootMs - 1000;
    this.lastBootMs = ms;
    if (back) {
      this.log('SITL: time_boot_ms went backwards (autopilot restarted), requesting rates again');
      this._requestStreams();
    }
  }

  _requestStreams() {
    this.requestedAt = Date.now();
    this.stats.intervalRequests++;
    for (const { msg, intervalUs } of STREAMS) {
      const cmd = new common.SetMessageIntervalCommand(this.target.sysid, this.target.compid);
      cmd.messageId = msg.MSG_ID;
      cmd.interval = intervalUs;
      this._send(cmd);
    }
  }

  // --- mission download ---------------------------------------------------------------------

  _startMissionDownload() {
    if (!this.target || !this.socket) return;
    this.fetch = { step: 'count', count: 0, items: [], next: 0, tries: 0, deadline: 0 };
    this._missionSendStep();
  }

  /** (Re)send whatever the download is waiting for. */
  _missionSendStep() {
    const f = this.fetch;
    f.deadline = Date.now() + MISSION_STEP_TIMEOUT_MS;
    const { sysid, compid } = this.target;
    if (f.step === 'count') {
      const r = new common.MissionRequestList();
      Object.assign(r, { targetSystem: sysid, targetComponent: compid, missionType: MISSION });
      this._send(r);
    } else {
      const r = new common.MissionRequestInt();
      Object.assign(r, { targetSystem: sysid, targetComponent: compid, seq: f.next, missionType: MISSION });
      this._send(r);
    }
  }

  _onMissionPacket(msgid, m) {
    const f = this.fetch;
    if (!f) return;
    if (msgid === common.MissionCount.MSG_ID && f.step === 'count') {
      f.count = m.count;
      f.step = 'items';
      f.tries = 0;
      if (f.count === 0) return this._missionDone();
      return this._missionSendStep();
    }
    if (msgid === common.MissionItemInt.MSG_ID && f.step === 'items' && m.seq === f.next) {
      f.items.push({
        seq: m.seq, command: m.command, frame: m.frame,
        lat: m.x / 1e7, lon: m.y / 1e7, alt: m.z,          // degE7 -> degrees; alt in m, meaning depends on frame
        params: [m.param1, m.param2, m.param3, m.param4],
      });
      f.next++;
      f.tries = 0;
      if (f.next < f.count) return this._missionSendStep();
      const ack = new common.MissionAck();
      Object.assign(ack, { targetSystem: this.target.sysid, targetComponent: this.target.compid, type: common.MavMissionResult.ACCEPTED, missionType: MISSION });
      this._send(ack);
      this._missionDone();
    }
  }

  _missionDone() {
    const items = this.fetch.items;
    this.fetch = null;
    this.lastMissionAt = Date.now();
    this.stats.missionDownloads++;
    const key = JSON.stringify(items);
    if (key === this.missionKey) return;
    this.missionKey = key;
    this.log(`SITL: mission read, ${items.length} items`);
    this.emit('msg', { t: 'mission', items });
  }

  /** Single exit point for outgoing data: anything not on the allow lists is a bug. */
  _send(msg) {
    const allowed = msg instanceof common.CommandLong
      ? ALLOWED_COMMANDS.has(msg.command)
      : ALLOWED_MESSAGES.some((c) => msg.constructor === c);
    if (!allowed) {
      throw new Error(`refusing to send ${msg.constructor.MSG_NAME ?? msg.constructor.name}: not allowed`);
    }
    if (!this.socket?.writable) return;
    this.socket.write(this.protocol.serialize(msg, this.seq));
    this.seq = (this.seq + 1) & 0xff;
  }
}
