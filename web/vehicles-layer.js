// Shapes of vehicles: hatchback, sedan, van, truck. One mesh per shape and piece; instances differ in
// place, size and paint. Local axes: front +X, up +Y, one unit = the vehicle's length / its height / its width
// as given in SHAPES, so scaling stays close to 1.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { PAINTS } from './vehicles.js';

const GLASS = '#14191e', RUBBER = '#141414', RIM = '#8d9093', LAMP = '#e9ecea', TAIL = '#8e1414', TRIM = '#26282b';

/** Give a part its colour; paint = 1 means "the vehicle's own colour". */
function part(geo, colour, paint = 0) {
  const g = geo.index ? geo.toNonIndexed() : geo, n = g.attributes.position.count, c = new THREE.Color(colour);
  const col = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b, paint], i * 4);
  g.deleteAttribute('uv');
  g.setAttribute('aPart', new THREE.BufferAttribute(col, 4));
  return g;
}
const box = (l, h, w, x, y, z) => new THREE.BoxGeometry(l, h, w).translate(x, y, z);

/** Side outline [[x, y], ...] pushed out to `width`, with rounded edges; narrower at the top by `lean`. */
function slab(points, width, { bevel = 0.06, lean = 0, wheels = [], r = 0 } = {}) {
  const s = new THREE.Shape();
  points.forEach(([x, y], i) => (i ? s.lineTo(x, y) : s.moveTo(x, y)));
  for (const x of wheels) { s.lineTo(x - r, points[0][1]); s.absarc(x, points[0][1], r, Math.PI, 0, true); } // arches along the bottom, rear to front
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: width - 2 * bevel, bevelThickness: bevel, bevelSize: bevel, bevelOffset: -bevel, bevelSegments: 2, curveSegments: 6 });
  g.translate(0, 0, bevel - width / 2);
  if (lean) {
    const p = g.attributes.position, ys = points.map((q) => q[1]), lo = Math.min(...ys), hi = Math.max(...ys);
    for (let i = 0; i < p.count; i++) p.setZ(i, p.getZ(i) * (1 - (lean * (p.getY(i) - lo)) / (hi - lo)));
    g.computeVertexNormals();
  }
  return g;
}

function wheels(xs, track, r) {
  const out = [];
  for (const x of xs) for (const side of [-1, 1]) {
    out.push(part(new THREE.CylinderGeometry(r, r, 0.22, 14).rotateX(Math.PI / 2).translate(x, r, side * (track / 2 - 0.13)), RUBBER));
    out.push(part(new THREE.CylinderGeometry(r * 0.62, r * 0.62, 0.03, 10).rotateX(Math.PI / 2).translate(x, r, side * (track / 2 - 0.01)), RIM));
  }
  return out;
}

function lamps(l, w, y, h = 0.13) {
  return [-1, 1].flatMap((s) => [part(box(0.08, h, 0.36, l / 2 - 0.045, y, s * (w / 2 - 0.27)), LAMP), part(box(0.08, h + 0.03, 0.3, -l / 2 + 0.045, y + 0.06, s * (w / 2 - 0.24)), TAIL)]);
}

/** Passenger car: outline of the body, then glass, a painted roof and pillars. Points run from rear to front. */
function car(l, h, w, { body, cabin }) {
  const [[rx0, ry0], [rx1, ry1], [fx1, fy1], [fx0, fy0]] = cabin; // rear foot, rear top, front top, front foot
  const ax = [-l * 0.29, l * 0.31], r = 0.32;
  const side = (y) => ((w - 0.14) / 2) * (1 - (0.17 * (y - ry0 + 0.05)) / (ry1 - ry0 + 0.05)); // the glass leans inwards
  const pillar = (xa, ya, xb, yb, t) => [-1, 1].map((s) => {
    const a = new THREE.Vector3(xa, ya, s * side(ya)), d = new THREE.Vector3(xb, yb, s * side(yb)).sub(a), g = new THREE.BoxGeometry(d.length(), t, 0.04);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), d.clone().normalize()));
    return part(g.translate(...a.addScaledVector(d, 0.5)), '#fff', 1);
  });
  return mergeGeometries([
    part(slab(body, w, { bevel: 0.09, wheels: [ax[1], ax[0]], r: r + 0.06 }), '#fff', 1),
    part(slab([[rx0, ry0 - 0.05], [fx0, fy0 - 0.05], [fx1, fy1], [rx1, ry1]], w - 0.14, { bevel: 0.05, lean: 0.17 }), GLASS),
    part(slab([[rx1 - 0.06, ry1 - 0.05], [fx1 + 0.06, fy1 - 0.05], [fx1 - 0.12, h], [rx1 + 0.12, h]], (w - 0.14) * 0.86, { bevel: 0.03 }), '#fff', 1),
    ...pillar(rx0, ry0, rx1, ry1, 0.1), ...pillar(fx0, fy0, fx1, fy1, 0.07), ...pillar((rx1 + fx1) / 2 - 0.08, (ry0 + fy0) / 2, (rx1 + fx1) / 2 - 0.05, h - 0.06, 0.09),
    part(box(l * 0.38, 0.1, w - 0.1, 0.02, 0.27, 0), TRIM),
    ...wheels(ax, w, r), ...lamps(l, w, 0.66),
    ...[-1, 1].map((s) => part(box(0.14, 0.12, 0.18, fx0 - 0.35, fy0 + 0.08, s * (w / 2 + 0.04)), '#fff', 1)),
  ]);
}

const SHAPES = {
  sedan: { l: 4.6, h: 1.45, w: 1.82, make: (l, h, w) => car(l, h, w, {
    body: [[l / 2, 0.24], [l / 2, 0.62], [l / 2 - 0.25, 0.76], [1.0, 0.93], [-1.45, 0.97], [-l / 2 + 0.05, 0.93], [-l / 2, 0.6], [-l / 2, 0.26]].reverse(),
    cabin: [[-1.75, 0.95], [-0.95, h - 0.05], [0.25, h - 0.05], [1.15, 0.92]] }) },
  hatch: { l: 4.2, h: 1.55, w: 1.82, make: (l, h, w) => car(l, h, w, {
    body: [[l / 2, 0.24], [l / 2, 0.66], [l / 2 - 0.25, 0.82], [1.05, 0.98], [-1.9, 1.02], [-l / 2, 0.9], [-l / 2, 0.26]].reverse(),
    cabin: [[-l / 2 + 0.1, 1.0], [-1.62, h - 0.05], [0.25, h - 0.05], [1.15, 0.97]] }) },
  van: { l: 5.6, h: 2.3, w: 2.05, make: (l, h, w) => {
    const ax = [-1.65, 1.75], f = l / 2;
    return mergeGeometries([
      part(slab([[-f, 0.3], [-f, h - 0.05], [-f + 0.1, h], [1.0, h], [1.45, h - 0.12], [2.05, 1.32], [f - 0.12, 1.1], [f, 0.8], [f, 0.3]], w, { bevel: 0.1, wheels: [ax[1], ax[0]], r: 0.42 }), '#fff', 1),
      part(slab([[1.0, 1.3], [2.09, 1.3], [1.5, h - 0.2], [1.0, h - 0.2]], w + 0.02, { bevel: 0.03 }), GLASS),
      part(box(0.04, 0.55, w - 0.5, -f, 1.6, 0), GLASS),
      part(box(l - 0.3, 0.12, w - 0.1, 0, 0.32, 0), TRIM),
      ...wheels(ax, w, 0.35), ...lamps(l, w, 0.85, 0.2),
    ]);
  } },
  truck: { l: 8.5, h: 3.2, w: 2.5, make: (l, h, w) => {
    const f = l / 2, ax = [-2.4, 2.9];
    return mergeGeometries([
      part(slab([[-f, 0.95], [-f, h], [f - 2.1, h], [f - 2.1, 0.95]], w, { bevel: 0.03 }), '#c9cbca'),
      part(slab([[f - 1.95, 0.5], [f - 1.95, 2.6], [f - 0.3, 2.6], [f, 1.5], [f, 0.5]], w - 0.1, { bevel: 0.08 }), '#fff', 1),
      part(slab([[f - 1.35, 1.55], [f + 0.02, 1.55], [f - 0.27, 2.4], [f - 1.35, 2.4]], w - 0.07, { bevel: 0.02 }), GLASS),
      part(box(l - 1.2, 0.3, w - 0.9, -0.4, 0.8, 0), TRIM),
      ...wheels(ax, w, 0.48), ...lamps(l, w - 0.1, 0.85, 0.18),
    ]);
  } },
};

let material = null;
function vehicleMaterial() {
  if (material) return material;
  material = new THREE.MeshPhongMaterial({ color: 0xffffff, specular: '#5a5a5a', shininess: 60 });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aPart;')
      .replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_INSTANCING_COLOR\nvColor.rgb = mix(aPart.rgb, instanceColor.rgb, aPart.a);\n#endif');
  };
  return material;
}

const geometries = {};
const geometryOf = (kind) => { const s = SHAPES[kind]; return (geometries[kind] ??= s.make(s.l, s.h, s.w)); }; // kept for all pieces

/** Vehicles of one piece as a scene part: { group, place, dispose }. @param list  see web/vehicles.js */
export function makeVehicles(list) {
  const group = new THREE.Group();
  group.name = 'vehicles';
  const c = new THREE.Color(), sets = [];
  for (const kind of Object.keys(SHAPES)) {
    const cars = list.filter((v) => v.kind === kind);
    if (!cars.length) continue;
    const mesh = new THREE.InstancedMesh(geometryOf(kind), vehicleMaterial(), cars.length);
    mesh.castShadow = mesh.receiveShadow = true;
    cars.forEach((v, i) => mesh.setColorAt(i, c.set(PAINTS[v.paint]).multiplyScalar(0.9 + 0.2 * v.tint)));
    sets.push({ mesh, cars, shape: SHAPES[kind] });
    group.add(mesh);
  }
  const m = new THREE.Matrix4(), x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3();
  return {
    group,
    /** Stand every vehicle on the ground, tilted with the slope. */
    place(groundY) {
      for (const { mesh, cars, shape } of sets) {
        cars.forEach((v, i) => {
          const dx = Math.cos(v.a), dz = Math.sin(v.a), l = v.length * 0.3, w = v.width * 0.45;
          const front = groundY(v.x + dx * l, v.z + dz * l), rear = groundY(v.x - dx * l, v.z - dz * l);
          const right = groundY(v.x - dz * w, v.z + dx * w), left = groundY(v.x + dz * w, v.z - dx * w);
          x.set(dx * 2 * l, front - rear, dz * 2 * l).normalize();
          z.set(-dz * 2 * w, right - left, dx * 2 * w).normalize();
          y.crossVectors(z, x).normalize();
          z.crossVectors(x, y);
          m.makeBasis(x.multiplyScalar(v.length / shape.l), y, z.multiplyScalar(v.width / shape.w));
          m.setPosition(v.x, (front + rear + left + right) / 4, v.z);
          mesh.setMatrixAt(i, m);
        });
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
      }
    },
    dispose() { for (const { mesh } of sets) mesh.dispose(); },
  };
}
