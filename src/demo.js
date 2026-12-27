// Fake telemetry without SITL: the drone flies a circle around Home, slowly climbing and descending.
// It emits the same messages as the MAVLink source (src/mavlink.js), in MAVLink frames, SI units:
//   { t: 'link', connected, endpoint }
//   { t: 'hb',  mode, armed }
//   { t: 'att', ms, q: [w, x, y, z] }            ATTITUDE_QUATERNION, body FRD -> NED
//   { t: 'pos', ms, ned: [n, e, d], vel: [vn, ve, vd] }   LOCAL_POSITION_NED, metres from Home
//   { t: 'gps', ms, lat, lon, relAlt, hdg }       GLOBAL_POSITION_INT (degrees, metres)

import { EventEmitter } from 'node:events';
import { eulerToQuat } from '../web/frames.js';

const G = 9.81;

/** Pure: demo state at time t seconds. Exported for tests. */
export function demoState(t, { radius = 60, speed = 10, altMid = 25, altAmp = 15, altPeriod = 60 } = {}) {
  const w = speed / radius;                    // angular rate, rad/s
  const a = w * t;
  const n = radius * Math.cos(a);
  const e = radius * Math.sin(a);              // N -> E: clockwise seen from above, i.e. right turn
  const alt = altMid + altAmp * Math.sin((2 * Math.PI * t) / altPeriod);
  const vn = -radius * w * Math.sin(a);
  const ve = radius * w * Math.cos(a);
  const vd = -altAmp * ((2 * Math.PI) / altPeriod) * Math.cos((2 * Math.PI * t) / altPeriod);
  const yaw = Math.atan2(ve, vn);              // nose along the velocity
  const roll = Math.atan((speed * speed) / (radius * G)); // coordinated right turn: right side down
  const pitch = -0.08;                         // a copter leans nose-down to fly forward
  return { ned: [n, e, -alt], vel: [vn, ve, vd], q: eulerToQuat(roll, pitch, yaw), yaw };
}

// Home somewhere neutral; only used for the GPS-like message.
const HOME = { lat: 50.4501, lon: 30.5234 };
const M_PER_DEG_LAT = 111_320;

export class DemoSource extends EventEmitter {
  constructor({ rateHz = 50 } = {}) {
    super();
    this.rateHz = rateHz;
    this.connected = true;
  }

  start() {
    this.emit('msg', { t: 'link', connected: true, endpoint: 'demo' });
    const t0 = Date.now();
    let tick = 0;
    this._timer = setInterval(() => {
      const ms = Date.now() - t0;              // plays the role of time_boot_ms
      const s = demoState(ms / 1000);
      this.emit('msg', { t: 'att', ms, q: s.q });
      this.emit('msg', { t: 'pos', ms, ned: s.ned, vel: s.vel });
      if (tick % Math.round(this.rateHz / 5) === 0) {
        const lat = HOME.lat + s.ned[0] / M_PER_DEG_LAT;
        const lon = HOME.lon + s.ned[1] / (M_PER_DEG_LAT * Math.cos((HOME.lat * Math.PI) / 180));
        const hdg = ((s.yaw * 180) / Math.PI + 360) % 360;
        this.emit('msg', { t: 'gps', ms, lat, lon, relAlt: -s.ned[2], hdg });
      }
      if (tick % this.rateHz === 0) this.emit('msg', { t: 'hb', mode: 3, armed: true }); // Auto
      tick++;
    }, 1000 / this.rateHz);
  }

  stop() { clearInterval(this._timer); }
}
