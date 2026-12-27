import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateLayout, mulberry32, CLEAR_RADIUS } from '../web/layout.js';

const layout = generateLayout();

test('PRNG is deterministic and in [0, 1)', () => {
  const a = mulberry32(42), b = mulberry32(42);
  for (let i = 0; i < 1000; i++) {
    const x = a();
    assert.equal(x, b());
    assert.ok(x >= 0 && x < 1);
  }
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
});

test('same seed, same world; different seed, different world', () => {
  assert.deepEqual(generateLayout(), layout);
  assert.notDeepEqual(generateLayout({ seed: 7 }).trees.slice(0, 5), layout.trees.slice(0, 5));
});

test('hundreds of trees and buildings, with both tree kinds and both roof kinds', () => {
  assert.ok(layout.trees.length >= 500, `trees ${layout.trees.length}`);
  assert.ok(layout.buildings.length >= 150, `buildings ${layout.buildings.length}`);
  assert.ok(layout.trees.some((t) => t.conifer) && layout.trees.some((t) => !t.conifer));
  assert.ok(layout.buildings.some((b) => b.roof === 'gable') && layout.buildings.some((b) => b.roof === 'flat'));
});

test('nothing stands inside the 30 m circle around the takeoff point (counting its size)', () => {
  for (const t of layout.trees) assert.ok(Math.hypot(t.x, t.z) - t.radius > CLEAR_RADIUS, `tree at ${t.x},${t.z}`);
  for (const b of layout.buildings) {
    // Every corner of the (rotated) footprint must be outside the circle.
    for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const lx = (sx * b.width) / 2, lz = (sz * b.depth) / 2;
      const c = Math.cos(b.rotation), s = Math.sin(b.rotation);
      const x = b.x + lx * c + lz * s, z = b.z - lx * s + lz * c;
      assert.ok(Math.hypot(x, z) > CLEAR_RADIUS, `building corner at ${x.toFixed(1)},${z.toFixed(1)}`);
    }
  }
});

test('everything is on the 4 x 4 km ground', () => {
  for (const o of [...layout.trees, ...layout.buildings]) {
    assert.ok(Math.abs(o.x) < 2000 && Math.abs(o.z) < 2000);
  }
});

test('buildings do not overlap each other, trees do not grow out of buildings', () => {
  const rad = (b) => Math.hypot(b.width, b.depth) / 2;
  const bs = layout.buildings;
  for (let i = 0; i < bs.length; i++) {
    for (let j = i + 1; j < bs.length; j++) {
      assert.ok(Math.hypot(bs[i].x - bs[j].x, bs[i].z - bs[j].z) >= rad(bs[i]) + rad(bs[j]), `buildings ${i} and ${j}`);
    }
  }
  for (const t of layout.trees) {
    for (const b of bs) {
      if (Math.abs(t.x - b.x) > 40 || Math.abs(t.z - b.z) > 40) continue;
      assert.ok(Math.hypot(t.x - b.x, t.z - b.z) >= rad(b) + t.radius - 1e-9, 'tree inside a building');
    }
  }
});

test('sizes are plausible', () => {
  for (const t of layout.trees) assert.ok(t.height >= 5 && t.height <= 21 && t.radius > 0.5 && t.radius < 7);
  for (const b of layout.buildings) {
    assert.ok(b.height >= 3 && b.height <= 21, `height ${b.height}`);
    assert.ok(b.width >= 6 && b.depth >= 5);
  }
});

test('most objects are near Home, where the flying happens', () => {
  const near = layout.trees.filter((t) => Math.hypot(t.x, t.z) < 600).length;
  assert.ok(near > layout.trees.length * 0.3, `${near} of ${layout.trees.length} trees within 600 m`);
});
