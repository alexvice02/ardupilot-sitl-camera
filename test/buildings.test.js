import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBuildings, describe, placeBuildings, ringArea, roofRects, STYLE } from '../web/buildings.js';
import { buildingLooks } from '../src/osm.js';

const rect = (w, d, x = 0, z = 0) => [[x, z], [x + w, z], [x + w, z + d], [x, z + d]];
const turn = (ring, a) => ring.map(([x, z]) => [x * Math.cos(a) - z * Math.sin(a), x * Math.sin(a) + z * Math.cos(a)]);
const L = [[0, 0], [12, 0], [12, 6], [6, 6], [6, 14], [0, 14]];
const rgb = () => [100, 100, 100];
const b = (kind, ring, extra = {}) => ({ id: 1, kind, height: 5, ring, holes: [], ...extra });
const rectArea = (r) => (r.u1 - r.u0) * (r.v1 - r.v0);

test('describe: mapped facts win over guesses', () => {
  assert.equal(describe(b('apartments', rect(60, 12), { levels: 9 })).floors, 9);
  assert.equal(describe(b('yes', rect(60, 12), { levels: 9 })).type, 'apartments');
  assert.equal(describe(b('yes', rect(10, 10))).type, 'house');
  assert.equal(describe(b('house', rect(10, 10), { roofShape: 'flat' })).roof, 'flat');
  assert.equal(describe(b('house', rect(10, 10), { wallColour: 'white' })).wallColour, 'white');
  assert.deepEqual(describe(b('house', rect(10, 10))), describe(b('house', rect(10, 10))), 'same every run');
});

test('buildingLooks keeps only sensible tags', () => {
  assert.deepEqual(buildingLooks({ building: 'yes' }), {});
  assert.deepEqual(buildingLooks({ height: '12,5 m', 'building:levels': '4', 'roof:colour': '#AA0000', 'building:colour': 'url(x)' }), { tagHeight: 12.5, levels: 4, roofColour: '#aa0000' });
});

test('roofRects: rectangle at any angle is one, L is two that cover it, a circle is refused', () => {
  for (const a of [0, 0.4, 2]) {
    const one = roofRects(turn(rect(12, 8), a));
    assert.equal(one.rects.length, 1);
    assert.ok(Math.abs(rectArea(one.rects[0]) - 96) < 1e-6);
    const two = roofRects(turn(L, a));
    assert.equal(two.rects.length, 2);
    const total = two.rects.reduce((s, r) => s + rectArea(r), 0);
    assert.ok(total >= Math.abs(ringArea(L)) && total < 200, `${total}`);
  }
  assert.equal(roofRects(Array.from({ length: 16 }, (_, i) => [10 * Math.cos(i * Math.PI / 8), 6 * Math.sin(i * Math.PI / 8)])), null);
});

test('buildBuildings: normals point outwards and up, a mapped height is the total height', () => {
  for (const [roofShape, ring] of [['gabled', rect(12, 8)], ['hipped', L], ['flat', [...L].reverse()], ['hipped', turn(rect(8, 8), 1)]]) {
    const { mesh: m, items } = buildBuildings([b('house', ring, { roofShape, tagHeight: 8 })], rgb);
    assert.equal(items.length, 1);
    assert.equal(m.n % 3, 0);
    let top = -Infinity;
    for (let i = 0; i < m.n; i += 3) {
      const P = [0, 1, 2].map((k) => [...m.pos.slice((i + k) * 3, (i + k) * 3 + 3)]);
      const style = m.info[i * 4], n = [...m.nor.slice(i * 4, i * 4 + 3)].map((v) => v / 127);
      assert.ok(P.flat().every(Number.isFinite));
      assert.ok(Math.abs(Math.hypot(...n) - 1) < 0.03);
      if (style === STYLE.PITCHED || style === STYLE.FLAT) assert.ok(n[1] > 0.5, 'roofs face up');
      if (style === STYLE.PITCHED) top = Math.max(top, ...P.map((p) => p[1]));
      if (style === STYLE.HOUSE) { // a step along the normal leaves the outline
        const x = (P[0][0] + P[1][0] + P[2][0]) / 3, z = (P[0][2] + P[1][2] + P[2][2]) / 3;
        const inside = (px, pz) => { let c = false; ring.forEach(([ax, az], k) => { const [bx, bz] = ring[(k + 1) % ring.length]; if ((az > pz) !== (bz > pz) && px < ((bx - ax) * (pz - az)) / (bz - az) + ax) c = !c; }); return c; };
        assert.equal(inside(x + n[0] * 0.05, z + n[2] * 0.05), false);
        assert.equal(inside(x - n[0] * 0.05, z - n[2] * 0.05), true);
      }
    }
    if (roofShape !== 'flat' && ring.length === 4) assert.ok(Math.abs(top - 8) < 0.4, `ridge at ${top}`);
  }
});

test('placeBuildings: on a slope the floor is at the high corner, walls reach below the low one, and it can be redone', () => {
  const built = buildBuildings([b('house', rect(10, 10), { roofShape: 'flat', tagHeight: 6 })], rgb);
  const pos = built.mesh.pos.slice(0, built.mesh.n * 3), face = built.mesh.face.slice(0, built.mesh.n * 4);
  for (const base of [100, 50]) {
    placeBuildings(built, pos, face, (x) => base + x * 0.2);
    const ys = []; for (let i = 0; i < built.mesh.n; i++) ys.push(pos[i * 3 + 1]);
    assert.ok(Math.abs(Math.min(...ys) - (base - 0.3)) < 1e-4);
    const flat = []; for (let i = 0; i < built.mesh.n; i++) if (built.mesh.info[i * 4] === STYLE.FLAT) flat.push(pos[i * 3 + 1]);
    assert.ok(flat.every((y) => Math.abs(y - (base + 2 + 6)) < 1e-4));
  }
});
