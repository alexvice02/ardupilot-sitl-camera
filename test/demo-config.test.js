import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoState } from '../src/demo.js';
import { parseConfig } from '../src/index.js';
import { yawFromQuat } from '../web/frames.js';

test('demo: nose follows velocity, right-hand turn banks right, altitude 10..40 m', () => {
  for (let t = 0; t < 120; t += 0.7) {
    const s = demoState(t);
    const [vn, ve] = s.vel;
    const [w, x, y, z] = s.q;
    assert.ok(Math.abs(Math.hypot(w, x, y, z) - 1) < 1e-9, 'unit quaternion');
    const yaw = yawFromQuat(w, x, y, z);
    const err = Math.atan2(Math.sin(yaw - Math.atan2(ve, vn)), Math.cos(yaw - Math.atan2(ve, vn)));
    assert.ok(Math.abs(err) < 1e-6, `heading matches velocity at t=${t}`);
    const roll = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
    assert.ok(roll > 0, 'banked right');
    const alt = -s.ned[2];
    assert.ok(alt >= 10 - 1e-9 && alt <= 40 + 1e-9, `alt ${alt}`);
    assert.ok(Math.abs(Math.hypot(s.ned[0], s.ned[1]) - 60) < 1e-9, 'on the 60 m circle');
  }
});

test('config defaults match the spec', () => {
  const c = parseConfig([]);
  assert.equal(c.port, 8090);
  assert.deepEqual(c.sitl, { host: '127.0.0.1', port: 5763 });
  assert.deepEqual(c.render, { demo: false, camera: 'fpv', fov: 90, tilt: 0, width: 960, height: 540, fps: 25, quality: 0.75, terrain: true, world: 'osm', imagery: true, vehicles: true, groundDetails: true });
  assert.equal(parseConfig(['--demo']).render.world, 'generated');
  assert.equal(parseConfig(['--world', 'generated']).render.world, 'generated');
  assert.throws(() => parseConfig(['--world', 'mars']), /world/);
  assert.equal(parseConfig(['--terrain', 'off']).render.terrain, false);
  assert.equal(parseConfig(['--demo']).render.terrain, false);
  assert.throws(() => parseConfig(['--terrain', 'maybe']), /terrain/);
  assert.equal(c.imagery, 'auto');
  assert.equal(parseConfig(['--imagery', 'off']).render.imagery, false);
  assert.equal(parseConfig(['--demo']).imagery, 'off');
  assert.throws(() => parseConfig(['--imagery', 'google']), /imagery/);
  assert.equal(c.render.vehicles, true);
  for (const off of [['--vehicles', 'off'], ['--imagery', 'off'], ['--world', 'generated'], ['--demo']]) assert.equal(parseConfig(off).render.vehicles, false);
  assert.throws(() => parseConfig(['--vehicles', 'some']), /vehicles/);
  assert.equal(c.browser, true);
});

test('config parses options and rejects nonsense', () => {
  const c = parseConfig(['--camera', 'chase', '--size', '640x360', '--fps', '15', '--sitl', '127.0.0.1:5763', '--demo']);
  assert.equal(c.render.camera, 'chase');
  assert.equal(c.render.width, 640);
  assert.equal(c.render.height, 360);
  assert.equal(c.render.fps, 15);
  assert.equal(c.sitl.port, 5763);
  assert.equal(c.demo, true);
  assert.throws(() => parseConfig(['--camera', 'top']), /camera/);
  assert.throws(() => parseConfig(['--size', '960']), /size/);
  assert.throws(() => parseConfig(['--fps', '0']), /fps/);
  assert.throws(() => parseConfig(['--bogus']));
});
