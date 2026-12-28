import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { nedToThree, quatToThree, eulerToQuat, yawFromQuat, hfovToVfov, slerpQuat, TelemetryBuffer, geoToNed, missionToPath } from '../web/frames.js';

const deg = (d) => (d * Math.PI) / 180;
const NOSE = new THREE.Vector3(0, 0, -1);  // model's forward axis
const RIGHT = new THREE.Vector3(1, 0, 0);  // model's right axis

/** Attitude from Euler (ArduPilot convention) -> THREE.Quaternion via the code under test. */
const attitude = (rollDeg, pitchDeg, yawDeg) =>
  new THREE.Quaternion(...quatToThree(...eulerToQuat(deg(rollDeg), deg(pitchDeg), deg(yawDeg))));

const near = (v, [x, y, z], eps = 1e-9) => {
  assert.ok(Math.abs(v.x - x) < eps && Math.abs(v.y - y) < eps && Math.abs(v.z - z) < eps,
    `expected (${x}, ${y}, ${z}), got (${v.x.toFixed(4)}, ${v.y.toFixed(4)}, ${v.z.toFixed(4)})`);
};

test('nedToThree: north is -Z, east is +X, down is -Y', () => {
  assert.deepEqual(nedToThree(1, 0, 0), [0, -0, -1]);
  assert.deepEqual(nedToThree(0, 1, 0), [1, -0, -0]);
  assert.deepEqual(nedToThree(0, 0, 1), [0, -1, -0]);
  assert.deepEqual(nedToThree(0, 0, -20), [0, 20, -0]); // 20 m altitude is +20 Y
});

test('no rotation: nose points north (-Z)', () => {
  near(NOSE.clone().applyQuaternion(attitude(0, 0, 0)), [0, 0, -1]);
});

test('heading 90°: nose points east (+X)', () => {
  near(NOSE.clone().applyQuaternion(attitude(0, 0, 90)), [1, 0, 0]);
});

test('heading 180° and 270°: south (+Z) and west (-X)', () => {
  near(NOSE.clone().applyQuaternion(attitude(0, 0, 180)), [0, 0, 1]);
  near(NOSE.clone().applyQuaternion(attitude(0, 0, 270)), [-1, 0, 0]);
});

test('pitch +30°: nose goes up (+Y)', () => {
  const n = NOSE.clone().applyQuaternion(attitude(0, 30, 0));
  near(n, [0, Math.sin(deg(30)), -Math.cos(deg(30))]);
  assert.ok(n.y > 0);
});

test('roll +30° (right): right side goes down', () => {
  const r = RIGHT.clone().applyQuaternion(attitude(30, 0, 0));
  near(r, [Math.cos(deg(30)), -Math.sin(deg(30)), 0]);
  assert.ok(r.y < 0);
  near(NOSE.clone().applyQuaternion(attitude(30, 0, 0)), [0, 0, -1]); // nose unaffected
});

test('combined: heading east, pitch up 30° -> nose east and up', () => {
  near(NOSE.clone().applyQuaternion(attitude(0, 30, 90)), [Math.cos(deg(30)), Math.sin(deg(30)), 0]);
});

test('quatToThree matches rotating NED vectors and converting them', () => {
  // For random attitudes: convert(R_ned * v) == R_three * convert(v)
  for (let i = 0; i < 50; i++) {
    const [w, x, y, z] = eulerToQuat(Math.random() * 6 - 3, Math.random() * 3 - 1.5, Math.random() * 6 - 3);
    const qNed = new THREE.Quaternion(x, y, z, w); // plain math quaternion in NED axes
    const v = new THREE.Vector3(Math.random(), Math.random(), Math.random());
    const rotatedNed = v.clone().applyQuaternion(qNed);
    const expected = new THREE.Vector3(...nedToThree(rotatedNed.x, rotatedNed.y, rotatedNed.z));
    const got = new THREE.Vector3(...nedToThree(v.x, v.y, v.z)).applyQuaternion(new THREE.Quaternion(...quatToThree(w, x, y, z)));
    assert.ok(got.distanceTo(expected) < 1e-9);
  }
});

test('yawFromQuat inverts eulerToQuat', () => {
  for (const yd of [0, 45, 90, 135, -90, -170]) {
    const q = eulerToQuat(deg(10), deg(-5), deg(yd));
    assert.ok(Math.abs(yawFromQuat(...q) - deg(yd)) < 1e-9, `yaw ${yd}`);
  }
});

test('hfovToVfov: 90° horizontal at 16:9 is ~58.7° vertical; square aspect unchanged', () => {
  assert.ok(Math.abs(hfovToVfov(90, 16 / 9) - 58.715) < 0.01);
  assert.ok(Math.abs(hfovToVfov(70, 1) - 70) < 1e-9);
});

// --- smoothing ---------------------------------------------------------------------------------

test('slerpQuat: halfway between heading 0° and 90° is 45°; takes the short way for -q', () => {
  const a = eulerToQuat(0, 0, 0), b = eulerToQuat(0, 0, deg(90));
  const mid = slerpQuat(a, b, 0.5);
  assert.ok(Math.abs(yawFromQuat(...mid) - deg(45)) < 1e-9);
  const midNeg = slerpQuat(a, b.map((v) => -v), 0.5); // same rotation written as -q
  assert.ok(Math.abs(yawFromQuat(...midNeg) - deg(45)) < 1e-9);
  assert.ok(Math.abs(Math.hypot(...mid) - 1) < 1e-12);
});

test('TelemetryBuffer: interpolates position and attitude between samples', () => {
  const b = new TelemetryBuffer();
  b.push('pos', 1000, [0, 0, -10]);
  b.push('pos', 1020, [2, 0, -12]);
  b.push('att', 1000, eulerToQuat(0, 0, 0));
  b.push('att', 1020, eulerToQuat(0, 0, deg(10)));
  assert.deepEqual(b.sample('pos', 1010), [1, 0, -11]);
  assert.ok(Math.abs(yawFromQuat(...b.sample('att', 1005)) - deg(2.5)) < 1e-9);
  assert.deepEqual(b.sample('pos', 5000), [2, 0, -12], 'holds the last sample, no extrapolation');
  assert.deepEqual(b.sample('pos', 0), [0, 0, -10]);
  assert.equal(new TelemetryBuffer().sample('pos', 1), null);
});

test('TelemetryBuffer: playback runs ~100 ms behind and stays smooth under jitter', () => {
  const b = new TelemetryBuffer({ delayMs: 100 });
  // 50 Hz samples arriving with ±8 ms jitter; frames at 25 fps.
  let wall = 0, ms = 0, prevPlay = null, maxStep = 0;
  const lags = [];
  for (let frame = 0; frame < 500; frame++) {
    wall += 40;
    while (ms <= wall - 8 + 16 * Math.random()) { b.push('pos', ms, [ms / 100, 0, 0]); ms += 20; }
    const play = b.advance(wall);
    if (prevPlay != null) maxStep = Math.max(maxStep, Math.abs(play - prevPlay - 40));
    prevPlay = play;
    if (frame > 50) lags.push(b.latestMs - play);
  }
  const avg = lags.reduce((s, x) => s + x, 0) / lags.length;
  assert.ok(avg > 80 && avg < 130, `average lag ${avg.toFixed(1)} ms`);
  assert.ok(maxStep < 10, `playback step deviates from 40 ms by at most ${maxStep.toFixed(1)} ms`);
});

test('TelemetryBuffer: follows SITL running at 2x speed', () => {
  const b = new TelemetryBuffer({ delayMs: 100 });
  let wall = 0, ms = 0;
  for (let frame = 0; frame < 300; frame++) {
    wall += 40;
    while (ms <= wall * 2) { b.push('att', ms, [1, 0, 0, 0]); ms += 20; }
    b.advance(wall);
  }
  const lag = b.latestMs - b.playMs;
  assert.ok(lag > 100 && lag < 1000, `lag ${lag} ms stays bounded`);
});

test('TelemetryBuffer: time_boot_ms going backwards clears everything', () => {
  const b = new TelemetryBuffer();
  b.push('pos', 90_000, [5, 5, -50]);
  b.push('att', 90_000, [1, 0, 0, 0]);
  b.advance(0);
  b.push('att', 120, [1, 0, 0, 0]); // SITL restarted
  assert.equal(b.resets, 1);
  assert.equal(b.has('pos'), false, 'old position is gone ("Waiting for position" again)');
  assert.equal(b.latestMs, 120);
  assert.equal(b.advance(40), 20);
});

// --- map coordinates and mission ------------------------------------------------------------------

test('geoToNed: 0.001° of latitude is 111.32 m; longitude shrinks with cos(lat)', () => {
  const o = { lat: -35.3633509, lon: 149.1652421 };
  const [n] = geoToNed(o, o.lat + 0.001, o.lon);
  assert.ok(Math.abs(n - 111.3188) < 0.001, `n ${n}`);
  const [, e] = geoToNed(o, o.lat, o.lon + 0.001);
  assert.ok(Math.abs(e - 111.3188 * Math.cos((o.lat * Math.PI) / 180)) < 0.01, `e ${e}`);
  // The SITL's own numbers: Home is reported 9.23 m N, -10.66 m E of the origin.
  const [hn, he] = geoToNed(o, -35.363268, 149.1651247);
  assert.ok(Math.abs(hn - 9.23) < 0.02 && Math.abs(he - -10.66) < 0.02, `${hn}, ${he}`);
});

const ORIGIN = { lat: -35.3633509, lon: 149.1652421, alt: 587.15 };
const HOME = { lat: -35.363268, lon: 149.1651247, alt: 587.31 };

test('missionToPath: skips Home and actions, inherits position for 0/0, relative alt is above Home', () => {
  const items = [
    { seq: 0, command: 16, frame: 0, lat: HOME.lat, lon: HOME.lon, alt: 587.31 },
    { seq: 1, command: 22, frame: 3, lat: 0, lon: 0, alt: 20 },           // takeoff over Home
    { seq: 2, command: 16, frame: 3, lat: -35.3628541, lon: 149.1651803, alt: 30 },
    { seq: 3, command: 178, frame: 2, lat: 0, lon: 0, alt: 0 },           // DO_CHANGE_SPEED
    { seq: 4, command: 16, frame: 0, lat: -35.3628541, lon: 149.1655, alt: 650 }, // AMSL
    { seq: 5, command: 21, frame: 3, lat: 0, lon: 0, alt: 0 },            // land right there
  ];
  const { start, points } = missionToPath(items, ORIGIN, HOME);
  assert.deepEqual(points.map((p) => p.seq), [1, 2, 4, 5]);
  const [hn, he] = geoToNed(ORIGIN, HOME.lat, HOME.lon);
  assert.ok(Math.abs(start[0] - hn) < 1e-9 && start[2] === -0);                  // Home, on flat ground
  assert.ok(Math.abs(points[0].ned[0] - hn) < 1e-9 && Math.abs(points[0].ned[1] - he) < 1e-9); // takeoff over Home
  assert.ok(Math.abs(points[0].ned[2] - -(20 + 587.31 - 587.15)) < 1e-9);         // 20 m above Home
  assert.ok(Math.abs(points[1].ned[2] - -(30 + 0.16)) < 1e-9);
  assert.ok(Math.abs(points[2].ned[2] - -(650 - 587.15)) < 1e-9);                 // AMSL frame
  assert.deepEqual(points[3].ned.slice(0, 2), points[2].ned.slice(0, 2));          // land where #4 was
  assert.equal(points[3].ned[2], points[3].groundD);                               // ...on the ground
  for (const p of points) assert.equal(p.groundD, -0);
});

test('missionToPath: RTL goes back over Home; terrain frame uses ground height when known', () => {
  const items = [
    { seq: 1, command: 16, frame: 3, lat: -35.3628541, lon: 149.1651803, alt: 30 },
    { seq: 2, command: 16, frame: 10, lat: -35.36, lon: 149.17, alt: 25 },  // 25 m above terrain
    { seq: 3, command: 20, frame: 3, lat: 0, lon: 0, alt: 0 },
  ];
  const flat = missionToPath(items, ORIGIN, HOME);
  assert.equal(flat.points[1].approxAlt, true, 'no terrain: altitude is a guess');
  const hills = missionToPath(items, ORIGIN, HOME, (lat) => (lat > -35.361 ? 640 : null));
  assert.ok(Math.abs(hills.points[1].ned[2] - -(640 + 25 - 587.15)) < 1e-9);
  assert.ok(Math.abs(hills.points[1].groundD - -(640 - 587.15)) < 1e-9);
  assert.equal(hills.points[1].approxAlt, false);
  const rtl = hills.points[2];
  const [hn, he] = geoToNed(ORIGIN, HOME.lat, HOME.lon);
  assert.ok(Math.abs(rtl.ned[0] - hn) < 1e-9 && Math.abs(rtl.ned[1] - he) < 1e-9);
  assert.equal(rtl.ned[2], hills.points[1].ned[2], 'RTL keeps the current height');
});
