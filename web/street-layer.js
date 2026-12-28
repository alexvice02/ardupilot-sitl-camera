// Small things of streets and parks that the map knows: goals, nets, hoops, lamps, benches, playgrounds,
// fences, walls, hedges. One piece per map cell; only what is near the drone is drawn.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const SHOW = 450;      // m; these are thin things
const CHUNK = 200;     // m

function coloured(geo, css) {
  const g = geo.index ? geo.toNonIndexed() : geo, c = new THREE.Color(css), n = g.attributes.position.count, a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) a.set([c.r, c.g, c.b], i * 3);
  g.deleteAttribute('uv');
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return g;
}
/** Round bar between two points. */
function bar(a, b, r, css, sides = 6) {
  const p = new THREE.Vector3(...a), d = new THREE.Vector3(...b).sub(p), g = new THREE.CylinderGeometry(r, r, d.length(), sides);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize()));
  return coloured(g.translate(...p.addScaledVector(d, 0.5)), css);
}
const box = (w, h, d, x, y, z, css) => coloured(new THREE.BoxGeometry(w, h, d).translate(x, y, z), css);

// Shapes: x = out of the field / forward, z = to the side, y = up.
const SHAPES = {
  goal: ({ width: w, height: h }) => {
    const r = w > 5 ? 0.06 : 0.04, back = Math.min(2, h * 0.75), s = [-w / 2, w / 2], W = '#f2f2f0';
    return { solid: [...s.map((z) => bar([0, 0, z], [0, h, z], r, W)), bar([0, h, s[0]], [0, h, s[1]], r, W), ...s.flatMap((z) => [bar([0, h, z], [back * 0.4, h, z], r / 2, W), bar([back * 0.4, h, z], [back, 0, z], r / 2, W)]), bar([back, 0.03, s[0]], [back, 0.03, s[1]], r / 2, W)],
      net: [[[back * 0.4, h, s[0]], [back * 0.4, h, s[1]], [back, 0, s[1]], [back, 0, s[0]]], [[0, h, s[0]], [0, h, s[1]], [back * 0.4, h, s[1]], [back * 0.4, h, s[0]]], ...s.map((z) => [[0, h, z], [back * 0.4, h, z], [back, 0, z], [0, 0, z]])] };
  },
  posts: () => ({ solid: [-2.8, 2.8].map((z) => bar([0, 0, z], [0, 10, z], 0.07, '#f2f2f0')).concat(bar([0, 3, -2.8], [0, 3, 2.8], 0.06, '#f2f2f0')) }),
  net: ({ width: w, height: h, from = 0 }) => ({ solid: [-w / 2, w / 2].map((z) => bar([0, 0, z], [0, h + 0.05, z], 0.045, '#4a4f55')).concat(box(0.03, 0.07, w, 0, h, 0, '#f2f2f0')), net: [[[0, h, -w / 2], [0, h, w / 2], [0, from, w / 2], [0, from, -w / 2]]] }),
  hoop: () => ({ solid: [bar([0.6, 0, 0], [0.6, 3.3, 0], 0.07, '#5b6168'), bar([0.6, 3.2, 0], [-0.95, 3.3, 0], 0.05, '#5b6168'), box(0.05, 1.05, 1.8, -1.0, 3.42, 0, '#eef0f0'), box(0.06, 0.45, 0.6, -1.01, 3.25, 0, '#c9cdd0'), coloured(new THREE.TorusGeometry(0.23, 0.015, 5, 14).rotateX(Math.PI / 2).translate(-1.28, 3.05, 0), '#d2521c')] }),
  lamp: () => ({ solid: [bar([0, 0, 0], [0, 7.6, 0], 0.07, '#7b8086'), bar([0, 7.55, 0], [1.3, 7.9, 0], 0.04, '#7b8086'), box(0.6, 0.1, 0.24, 1.5, 7.92, 0, '#c9ccce')] }),
  bench: () => ({ solid: [box(0.42, 0.05, 1.7, 0, 0.45, 0, '#7d5a3a'), box(0.05, 0.38, 1.7, -0.22, 0.72, 0, '#7d5a3a'), ...[-0.7, 0.7].map((z) => box(0.4, 0.44, 0.06, 0, 0.22, z, '#3d4044'))] }),
  playground: () => ({ solid: [
    ...[-1.7, 1.7].flatMap((z) => [bar([-0.8, 0, z], [0, 2.2, z], 0.045, '#c43d2f'), bar([0.8, 0, z], [0, 2.2, z], 0.045, '#c43d2f')]), bar([0, 2.2, -1.7], [0, 2.2, 1.7], 0.05, '#2f6bb0'),
    ...[-0.8, 0.8].flatMap((z) => [bar([0, 2.2, z - 0.22], [0, 0.5, z - 0.22], 0.012, '#777777', 4), bar([0, 2.2, z + 0.22], [0, 0.5, z + 0.22], 0.012, '#777777', 4), box(0.2, 0.04, 0.5, 0, 0.5, z, '#2d2f31')]),
    ...[[-0.5, 4.5], [-0.5, 5.5], [0.5, 4.5], [0.5, 5.5]].map(([x, z]) => bar([x, 0, z], [x, 2.6, z], 0.05, '#e0a526')), box(1.1, 0.06, 1.1, 0, 1.4, 5, '#2f8a4e'),
    coloured(new THREE.ConeGeometry(1, 0.7, 4).rotateY(Math.PI / 4).translate(0, 2.95, 5), '#c43d2f'), coloured(new THREE.BoxGeometry(2.6, 0.05, 0.55).rotateZ(-0.52).translate(1.65, 0.78, 5), '#2f6bb0'), box(0.06, 1.4, 0.6, -0.6, 0.7, 5, '#e0a526'),
  ] }),
};

/** Wire mesh: seen as lines close up, as a light haze from afar. */
function meshMaterial(css, cell, thick) {
  const m = new THREE.MeshLambertMaterial({ color: css, side: THREE.DoubleSide, transparent: true, depthWrite: false });
  m.onBeforeCompile = (s) => {
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute vec2 aAt; varying vec2 vAt;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvAt = aAt;');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vAt;').replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
      {
        vec2 q = vAt / ${cell.toFixed(3)}, w = max(fwidth(q), 1e-4), d = (0.5 - abs(fract(q) - 0.5));
        float t = ${(thick / cell / 2).toFixed(4)};
        vec2 l = 1.0 - smoothstep(vec2(t), vec2(t) + w, d);
        float far = smoothstep(0.25, 0.7, max(w.x, w.y));
        diffuseColor.a *= mix(max(l.x, l.y), ${Math.min(0.45, (thick / cell) * 3).toFixed(3)}, far);
      }`);
  };
  return m;
}
const MATERIALS = {
  solid: new THREE.MeshLambertMaterial({ vertexColors: true }),
  net: meshMaterial('#f4f4f2', 0.12, 0.008),
  fence: meshMaterial('#59605f', 0.1, 0.012),
};
const FENCE_HEIGHT = { fence: 1.7, wall: 1.9, hedge: 1.3 };

/** Things of one map cell as a scene part: { group, place, tick, dispose }. @param props  see web/surface-worker.js */
export function makeStreet(props) {
  const group = new THREE.Group();
  group.name = 'street';
  const chunks = new Map();
  const put = (x, z, o) => {
    const i = Math.floor(x / CHUNK), j = Math.floor(z / CHUNK), k = `${i},${j}`;
    if (!chunks.has(k)) chunks.set(k, { x: (i + 0.5) * CHUNK, z: (j + 0.5) * CHUNK, list: [], group: null, dirty: true });
    chunks.get(k).list.push(o);
  };
  for (const p of props) {
    if (!p.line) { put(p.x, p.z, p); continue; }
    for (let i = 1; i < p.line.length; i++) { // short straight pieces, so they follow the ground
      const [ax, az] = p.line[i - 1], [bx, bz] = p.line[i], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 8));
      for (let s = 0; s < n; s++) {
        const a = [ax + ((bx - ax) * s) / n, az + ((bz - az) * s) / n], b = [ax + ((bx - ax) * (s + 1)) / n, az + ((bz - az) * (s + 1)) / n];
        put(...a, { kind: p.kind, a, b, height: Math.min(p.height ?? FENCE_HEIGHT[p.kind], 6) });
      }
    }
  }
  let groundY = () => 0;

  function build(c) {
    clear(c);
    const solid = [], net = [], fence = [];
    const quad = (list, pts, uv) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute([0, 1, 2, 0, 2, 3].flatMap((i) => pts[i]), 3)); g.setAttribute('aAt', new THREE.Float32BufferAttribute([0, 1, 2, 0, 2, 3].flatMap((i) => uv[i]), 2)); g.computeVertexNormals(); list.push(g); };
    for (const o of c.list) {
      if (o.a) {
        const [ax, az] = o.a, [bx, bz] = o.b, ya = groundY(ax, az), yb = groundY(bx, bz), len = Math.hypot(bx - ax, bz - az), h = o.height;
        if (len < 0.05) continue;
        if (o.kind === 'fence') {
          quad(fence, [[ax, ya, az], [bx, yb, bz], [bx, yb + h, bz], [ax, ya + h, az]], [[0, 0], [len, 0], [len, h], [0, h]]);
          solid.push(bar([ax, ya - 0.2, az], [ax, ya + h + 0.05, az], 0.035, '#59605f', 5), bar([ax, ya + h, az], [bx, yb + h, bz], 0.02, '#59605f', 4));
        } else {
          const t = o.kind === 'hedge' ? 0.45 : 0.12, nx = (-(bz - az) / len) * t, nz = ((bx - ax) / len) * t;
          const g = new THREE.BoxGeometry(1, 1, 1), p = g.attributes.position;
          for (let i = 0; i < p.count; i++) {
            const end = p.getX(i) > 0, side = Math.sign(p.getZ(i)), top = p.getY(i) > 0;
            p.setXYZ(i, (end ? bx : ax) + nx * side, (end ? yb : ya) + (top ? h : -0.3), (end ? bz : az) + nz * side);
          }
          g.computeVertexNormals();
          solid.push(coloured(g, o.kind === 'hedge' ? '#33502a' : '#a39d92'));
        }
        continue;
      }
      const a = o.direction !== undefined ? ((o.direction - 90) * Math.PI) / 180 : ((o.x * 7.13 + o.z * 3.7) % 1) * Math.PI * 2;
      const dx = o.dx ?? Math.cos(a), dz = o.dz ?? Math.sin(a), y = groundY(o.x, o.z);
      const m = new THREE.Matrix4().makeBasis(new THREE.Vector3(dx, 0, dz), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-dz, 0, dx)).setPosition(o.x, y, o.z);
      const s = SHAPES[o.kind](o);
      for (const g of s.solid) solid.push(g.applyMatrix4(m));
      for (const q of s.net ?? []) {
        const len = (i, j) => Math.hypot(...q[i].map((v, k) => v - q[j][k])), w = len(0, 1), h = len(1, 2);
        quad(net, q.map((v) => new THREE.Vector3(...v).applyMatrix4(m).toArray()), [[0, h], [w, h], [w, 0], [0, 0]]);
      }
    }
    c.group = new THREE.Group();
    for (const [name, list] of [['solid', solid], ['net', net], ['fence', fence]]) {
      if (!list.length) continue;
      const mesh = new THREE.Mesh(mergeGeometries(list), MATERIALS[name]);
      mesh.castShadow = name === 'solid';
      mesh.receiveShadow = true;
      c.group.add(mesh);
      for (const g of list) g.dispose();
    }
    group.add(c.group);
    c.dirty = false;
  }
  function clear(c) { if (!c.group) return; group.remove(c.group); for (const m of c.group.children) m.geometry.dispose(); c.group = null; }

  return {
    group,
    place(fn) { groundY = fn; for (const c of chunks.values()) c.dirty = true; },
    tick(x, z) {
      let next = null, nearest = SHOW + CHUNK;
      for (const c of chunks.values()) {
        const d = Math.hypot(c.x - x, c.z - z);
        if (c.group) c.group.visible = d < SHOW + CHUNK;
        if (c.dirty && d < nearest) { next = c; nearest = d; }
      }
      if (next) build(next);
      return Boolean(next);
    },
    dispose() { for (const c of chunks.values()) clear(c); },
  };
}
