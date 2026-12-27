// Coordinate frames. Pure functions, no imports: used by the browser page, the demo source and tests.
//
// ArduPilot world frame is NED: x = North, y = East, z = Down.
// ArduPilot body frame is FRD: x = Forward (nose), y = Right, z = Down.
// Three.js: Y is up, a camera looks along -Z. We choose East = +X, North = -Z (so South = +Z).
//
// So a vector (n, e, d) becomes (e, -d, -n). That is a proper rotation (det = +1), which means
// the same mapping applied to the vector part of a quaternion converts an attitude quaternion.
// The drone model in the scene is built with the same convention: nose -Z, right +X, top +Y.

export const nedToThree = (n, e, d) => [e, -d, -n];

// ATTITUDE_QUATERNION: q1=w, q2=x, q3=y, q4=z (rotation body FRD -> world NED).
// Returns [x, y, z, w] in the order THREE.Quaternion.set() takes.
export const quatToThree = (w, x, y, z) => [y, -z, -x, w];

/**
 * Euler angles (radians, ArduPilot/aerospace convention: yaw, then pitch, then roll; Z-Y-X intrinsic)
 * to a NED quaternion [w, x, y, z], i.e. the same layout ATTITUDE_QUATERNION uses.
 * roll > 0: right wing down; pitch > 0: nose up; yaw: heading from North, clockwise (90 = East).
 */
export function eulerToQuat(roll, pitch, yaw) {
  const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2);
  const cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
  return [
    cr * cp * cy + sr * sp * sy,
    sr * cp * cy - cr * sp * sy,
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
  ];
}

/** Heading (yaw, radians, 0 = North, +pi/2 = East) from a NED quaternion [w, x, y, z]. */
export const yawFromQuat = (w, x, y, z) => Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));

/** Horizontal field of view -> vertical (what THREE.PerspectiveCamera.fov wants), degrees. */
export function hfovToVfov(hfovDeg, aspect) {
  const h = (hfovDeg * Math.PI) / 180;
  return (2 * Math.atan(Math.tan(h / 2) / aspect) * 180) / Math.PI;
}

// ---------------------------------------------------------------------------------------------
// Smoothing. Telemetry arrives at ~50 Hz with network jitter, frames are drawn at 25 fps at
// unrelated moments. Drawing "the latest sample" therefore stutters. Instead we keep a short
// history stamped with time_boot_ms and draw the state ~100 ms in the past, interpolated.

/** Spherical interpolation between unit quaternions [w, x, y, z] (shortest path). */
export function slerpQuat(a, b, t) {
  let [bw, bx, by, bz] = b;
  let dot = a[0] * bw + a[1] * bx + a[2] * by + a[3] * bz;
  if (dot < 0) { bw = -bw; bx = -bx; by = -by; bz = -bz; dot = -dot; } // q and -q are the same rotation
  let wa, wb;
  if (dot > 0.9995) { // nearly identical: plain lerp is accurate and avoids dividing by ~0
    wa = 1 - t; wb = t;
  } else {
    const th = Math.acos(dot), s = Math.sin(th);
    wa = Math.sin((1 - t) * th) / s; wb = Math.sin(t * th) / s;
  }
  const r = [wa * a[0] + wb * bw, wa * a[1] + wb * bx, wa * a[2] + wb * by, wa * a[3] + wb * bz];
  const n = Math.hypot(...r);
  return r.map((v) => v / n);
}

export const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/**
 * Time-stamped history of attitude ('att', value [w,x,y,z]) and position ('pos', value [n,e,d]),
 * plus a playback clock that runs ~delayMs behind the newest sample.
 *
 * The playback clock advances with wall time and is gently pulled towards (newest - delay), so it
 * absorbs network jitter and also follows SITL running faster or slower than real time.
 * If time_boot_ms goes backwards (SITL restarted) everything is cleared.
 */
export class TelemetryBuffer {
  constructor({ delayMs = 100, keepMs = 2000, smoothMs = 300, snapMs = 1000 } = {}) {
    Object.assign(this, { delayMs, keepMs, smoothMs, snapMs });
    this.clear();
    this.resets = 0;
  }

  clear() {
    this.series = { att: [], pos: [] };
    this.latestMs = -Infinity;
    this.playMs = null;
    this.lastWall = null;
  }

  push(kind, ms, value) {
    const s = this.series[kind];
    const last = s[s.length - 1];
    if (last && ms < last.ms) { // clock went backwards: SITL restarted
      this.clear();
      this.resets++;
      return this.push(kind, ms, value);
    }
    if (last && ms === last.ms) last.value = value;
    else s.push({ ms, value });
    if (ms > this.latestMs) this.latestMs = ms;
    // Forget old samples, but always keep two for interpolation.
    const cutoff = this.latestMs - this.keepMs;
    while (s.length > 2 && s[0].ms < cutoff) s.shift();
  }

  has(kind) { return this.series[kind].length > 0; }

  /** Advance the playback clock to wall time `wallMs` (performance.now()); returns playback time_boot_ms. */
  advance(wallMs) {
    if (this.latestMs === -Infinity) return null;
    const target = this.latestMs - this.delayMs;
    const dt = this.lastWall == null ? 0 : wallMs - this.lastWall;
    this.lastWall = wallMs;
    if (this.playMs == null || Math.abs(target - this.playMs) > this.snapMs || dt > this.snapMs) {
      this.playMs = target;
    } else {
      this.playMs += dt;
      this.playMs += (target - this.playMs) * (1 - Math.exp(-dt / this.smoothMs));
    }
    if (this.playMs > this.latestMs) this.playMs = this.latestMs; // never extrapolate
    return this.playMs;
  }

  /** Interpolated value of a series at time `ms` (clamped to the available range); null if empty. */
  sample(kind, ms = this.playMs) {
    const s = this.series[kind];
    if (s.length === 0) return null;
    if (ms == null || ms >= s[s.length - 1].ms) return s[s.length - 1].value;
    if (ms <= s[0].ms) return s[0].value;
    let i = s.length - 2;
    while (i > 0 && s[i].ms > ms) i--;
    const a = s[i], b = s[i + 1];
    const t = (ms - a.ms) / (b.ms - a.ms);
    return kind === 'att' ? slerpQuat(a.value, b.value, t) : lerp3(a.value, b.value, t);
  }
}

// ---------------------------------------------------------------------------------------------
// Map coordinates. Same flat-earth maths as ArduPilot (Location::get_distance_NE), which is
// millimetre-accurate over the few kilometres of our scene.

const LOCATION_SCALING = 0.011131884502145034; // metres per 1e-7 degree of latitude (ArduPilot)

/** North/East metres of (lat, lon) from origin {lat, lon}. */
export function geoToNed(origin, lat, lon) {
  const n = (lat - origin.lat) * 1e7 * LOCATION_SCALING;
  const scale = Math.max(0.01, Math.cos((((lat + origin.lat) / 2) * Math.PI) / 180));
  const e = (lon - origin.lon) * 1e7 * LOCATION_SCALING * scale;
  return [n, e];
}

/** Inverse of geoToNed: (lat, lon) of a point n metres north and e metres east of origin. */
export function nedToGeo(origin, n, e) {
  const lat = origin.lat + n / (1e7 * LOCATION_SCALING);
  const scale = Math.max(0.01, Math.cos((((lat + origin.lat) / 2) * Math.PI) / 180));
  return [lat, origin.lon + e / (1e7 * LOCATION_SCALING * scale)];
}

// MAV_CMD values that put the vehicle somewhere (others are actions like DO_CHANGE_SPEED).
export const CMD = { WAYPOINT: 16, LOITER_UNLIM: 17, LOITER_TURNS: 18, LOITER_TIME: 19, RTL: 20, LAND: 21, TAKEOFF: 22, LOITER_TO_ALT: 31, SPLINE_WAYPOINT: 82, PAYLOAD_PLACE: 94 };
const NAV_WITH_POSITION = new Set([16, 17, 18, 19, 21, 22, 31, 82, 94]);
// MAV_FRAME of a mission item's altitude.
const FRAME_AMSL = new Set([0, 5]);          // GLOBAL, GLOBAL_INT: above mean sea level
const FRAME_RELATIVE = new Set([3, 6]);      // GLOBAL_RELATIVE_ALT(_INT): above Home
const FRAME_TERRAIN = new Set([10, 11]);     // GLOBAL_TERRAIN_ALT(_INT): above the ground below

/**
 * Turn downloaded mission items into points in the local NED frame of the EKF origin.
 * ArduPilot conventions: item 0 is Home (skipped); lat = lon = 0 means "where the previous item was";
 * LAND comes down to the ground; RTL flies back over Home.
 *
 * @param {Array} items     from the 'mission' message
 * @param {{lat,lon,alt}} origin   EKF origin (alt AMSL)
 * @param {{lat,lon,alt}} home
 * @param {(lat:number, lon:number) => number|null} [groundAmsl]  terrain height, null/absent = flat ground at origin altitude
 * @returns {{ start: number[], points: Array<{seq, command, ned: number[], groundD: number, approxAlt: boolean}> }}
 *          start: Home on the ground (where the mission line begins). groundD: NED down of the ground under the point.
 */
export function missionToPath(items, origin, home, groundAmsl = () => null) {
  const ground = (lat, lon) => groundAmsl(lat, lon) ?? origin.alt;
  const toD = (amsl) => -(amsl - origin.alt);
  const [hn, he] = geoToNed(origin, home.lat, home.lon);
  const start = [hn, he, toD(ground(home.lat, home.lon))];
  const points = [];
  let prev = { lat: home.lat, lon: home.lon, amsl: ground(home.lat, home.lon) };

  for (const it of items) {
    if (it.seq === 0) continue; // Home
    let lat = it.lat, lon = it.lon, amsl, approxAlt = false;
    if (it.command === CMD.RTL) {
      lat = home.lat; lon = home.lon; amsl = prev.amsl; // back over Home at the current height (RTL_ALT is a parameter we don't read)
      approxAlt = true;
    } else if (NAV_WITH_POSITION.has(it.command)) {
      if (lat === 0 && lon === 0) { lat = prev.lat; lon = prev.lon; }
      if (it.command === CMD.LAND) amsl = ground(lat, lon);
      else if (FRAME_AMSL.has(it.frame)) amsl = it.alt;
      else if (FRAME_TERRAIN.has(it.frame)) {
        const g = groundAmsl(lat, lon);
        amsl = (g ?? home.alt) + it.alt;
        approxAlt = g == null;
      } else amsl = home.alt + it.alt; // relative to Home (also the fallback for unusual frames)
    } else {
      continue; // DO_* actions, conditions: no position
    }
    const [n, e] = geoToNed(origin, lat, lon);
    points.push({ seq: it.seq, command: it.command, ned: [n, e, toD(amsl)], groundD: toD(ground(lat, lon)), approxAlt });
    prev = { lat, lon, amsl };
  }
  return { start, points };
}
