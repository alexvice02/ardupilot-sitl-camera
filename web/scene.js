// The world: ground (flat, or shaped by the elevation model) with a metric grid, sky with clouds, fog,
// sun with shadows near the drone, trees and buildings (InstancedMesh, fixed seed), the takeoff circle
// with an "H" at Home, direction poles, mission waypoints, the drone.
//
// Axes (see frames.js): East = +X, Up = +Y, North = -Z. One unit = one metre.

import * as THREE from 'three';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { generateLayout } from './layout.js';
import { makeBuildingsLayer } from './buildings-layer.js';
import { nedToThree } from './frames.js';
import { makeStreet } from './street-layer.js';
import { makeVehicles } from './vehicles-layer.js';

export const GROUND_SIZE = 5000;       // 5 x 5 km, re-centred under the drone as it flies
const GROUND_RECENTRE = 400;           // move the ground when the drone is this far from its centre
const OBJECT_DRAW_DISTANCE = 2600;     // trees/buildings beyond this are hidden by the fog anyway
const SKY_RADIUS = 3000;
const CLOUD_HEIGHT = 1500;             // m, for cloud parallax
const SUN_DIR = new THREE.Vector3(0.45, 0.65, 0.6).normalize(); // from the ground towards the sun: south-east, ~40° up
const GROUND_SEGMENTS = 320;           // 15.6 m between ground vertices, about the elevation data's resolution

const COLORS = {
  zenith: new THREE.Color('#3f74c4'),
  horizon: new THREE.Color('#c9dcec'),
  grass: new THREE.Color('#5d7a3a'),
  grassDark: new THREE.Color('#3c5628'),
  gridLine: new THREE.Color('#dfe6cf'),
};

// ---------------------------------------------------------------------------------------------
// Ground: a lit (Lambert) material so it receives shadows; the grass patches, the 10/100 m grid and
// the takeoff marks (30 m circle, pad, "H") are painted in the shader, so they follow the slope.
// With aerial photos (web/imagery-layer.js) those replace the grass and the grid wherever they are loaded.
function makeGround(imagery, surface) {
  const geo = new THREE.PlaneGeometry(GROUND_SIZE, GROUND_SIZE, GROUND_SEGMENTS, GROUND_SEGMENTS);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const uHome = { value: new THREE.Vector2(0, 0) }; // Home, scene x/z
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uGrass: { value: COLORS.grass }, uGrassDark: { value: COLORS.grassDark }, uLine: { value: COLORS.gridLine }, uHome,
    }, imagery?.uniforms, surface?.uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGroundPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGroundPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */`#include <common>
        varying vec3 vGroundPos;
        uniform vec3 uGrass, uGrassDark, uLine;
        uniform vec2 uHome;
        // 1 inside a box of half-size h centred at c, anti-aliased by aa (metres).
        float gBox(vec2 p, vec2 c, vec2 h, float aa) { vec2 d = abs(p - c) - h; return 1.0 - smoothstep(-aa, aa, max(d.x, d.y)); }
        float gHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float gNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
          return mix(mix(gHash(i), gHash(i + vec2(1, 0)), u.x), mix(gHash(i + vec2(0, 1)), gHash(i + vec2(1, 1)), u.x), u.y);
        }
        // Anti-aliased lines widthPx wide on screen; fade out where they get too dense to see.
        float gGrid(vec2 p, float spacing, float widthPx) {
          vec2 c = p / spacing;
          vec2 w = fwidth(c);
          vec2 g = abs(fract(c - 0.5) - 0.5) / w;
          float line = 1.0 - clamp(min(g.x, g.y) - 0.5 * widthPx + 0.5, 0.0, 1.0);
          return line * (1.0 - smoothstep(0.06, 0.25, max(w.x, w.y)));
        }
        ${imagery?.glslDeclarations ?? ''}
        ${surface?.glslDeclarations ?? ''}`)
      .replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
        {
          vec2 p = vGroundPos.xz;
          // Field-sized patches + fine texture so low, slow flight still shows motion.
          float fine = 1.0 - smoothstep(0.2, 0.8, length(fwidth(p * 0.7)));
          float n = gNoise(p * 0.006) * 0.35 + gNoise(p * 0.03) * 0.3 + gNoise(p * 0.12) * 0.2
                  + (gNoise(p * 0.7) * 0.15) * fine + 0.075 * (1.0 - fine);
          vec3 col = mix(uGrassDark, uGrass, n);
          col = mix(col, uLine, 0.30 * gGrid(p, 10.0, 1.0));
          col = mix(col, uLine, 0.65 * gGrid(p, 100.0, 2.5));
          ${imagery ? /* glsl */`
          ${imagery.glslSample}
          // Close up a photo pixel (12 cm at best) is a blur: add fine grain so low flight still shows motion.
          float px = length(fwidth(p));
          float grain = (gNoise(mod(p * 9.0, 256.0)) - 0.5) * (1.0 - smoothstep(0.03, 0.10, px))
                      + (gNoise(mod(p * 37.0, 256.0)) - 0.5) * (1.0 - smoothstep(0.008, 0.025, px));
          col = col * (1.0 - photo.a) + photo.rgb * uImgGain${surface ? '' : ' * (1.0 + 0.3 * grain)'};
          ${surface?.glslApply ?? ''}` : ''}
          // Takeoff marks around Home: 30 m circle, dark pad, white "H" readable facing north.
          vec2 h = p - uHome;
          float r = length(h), aa = max(fwidth(r), 0.02);
          col = mix(col, vec3(0.96, 0.93, 0.78), 0.9 * (1.0 - smoothstep(0.3 - aa, 0.3 + aa, abs(r - 30.0))));
          col = mix(col, vec3(0.23, 0.25, 0.27), 1.0 - smoothstep(4.0 - aa, 4.0 + aa, r));
          float H = max(max(gBox(h, vec2(-1.3, 0.0), vec2(0.3, 2.0), aa), gBox(h, vec2(1.3, 0.0), vec2(0.3, 2.0), aa)),
                        gBox(h, vec2(0.0, 0.0), vec2(1.0, 0.3), aa));
          col = mix(col, vec3(1.0), H);
          diffuseColor.rgb *= col;
        }`);
  };
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ground';
  mesh.receiveShadow = true;
  return {
    mesh,
    setHome(x, z) { uHome.value.set(x, z); },
    /** Centre the ground plane at scene x/z (the grid is painted in world coordinates, so it doesn't jump). */
    setCenter(x, z) { mesh.position.set(x, 0, z); },
    center: () => [mesh.position.x, mesh.position.z],
    /** Shape the ground: groundY(x, z) -> height in scene metres (world x/z). */
    setHeights(groundY) {
      const pos = geo.attributes.position;
      const cx = mesh.position.x, cz = mesh.position.z;
      for (let i = 0; i < pos.count; i++) pos.setY(i, groundY(pos.getX(i) + cx, pos.getZ(i) + cz));
      pos.needsUpdate = true;
      geo.computeVertexNormals();
      geo.computeBoundingBox();
      geo.computeBoundingSphere();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Sky: gradient + sun + drifting clouds on a virtual layer CLOUD_HEIGHT up (so they shift as you fly).
function makeSky() {
  const uniforms = {
    uZenith: { value: COLORS.zenith }, uHorizon: { value: COLORS.horizon }, uSun: { value: SUN_DIR },
    uTime: { value: 0 }, uCam: { value: new THREE.Vector2() },
  };
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position.z = gl_Position.w; // always on the far plane
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uZenith, uHorizon, uSun;
      uniform float uTime;
      uniform vec2 uCam;
      varying vec3 vDir;
      #include <common>
      float sHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float sNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
        return mix(mix(sHash(i), sHash(i + vec2(1, 0)), u.x), mix(sHash(i + vec2(0, 1)), sHash(i + vec2(1, 1)), u.x), u.y);
      }
      float fbm(vec2 p) {
        float s = 0.0, a = 0.5;
        for (int i = 0; i < 5; i++) { s += a * sNoise(p); p = p * 2.03 + 17.0; a *= 0.5; }
        return s;
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = max(d.y, 0.0);
        vec3 col = mix(uHorizon, uZenith, pow(h, 0.45));
        float s = max(dot(d, uSun), 0.0);
        if (d.y > 0.01) {
          // Point where this view ray meets the cloud layer, in metres, plus slow wind.
          vec2 p = (d.xz / d.y * ${CLOUD_HEIGHT.toFixed(1)} + uCam + vec2(uTime * 4.0, uTime * 1.5)) / 900.0;
          float c = smoothstep(0.48, 0.78, fbm(p));
          c *= smoothstep(0.02, 0.2, d.y);               // thin out towards the horizon
          vec3 cloud = mix(vec3(0.78, 0.82, 0.88), vec3(1.0), smoothstep(0.5, 0.9, fbm(p + 0.03)));
          col = mix(col, cloud, c * 0.9);
        }
        col += vec3(1.0, 0.92, 0.75) * (pow(s, 600.0) * 4.0 + pow(s, 12.0) * 0.25);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 32, 16), mat);
  mesh.name = 'sky';
  mesh.renderOrder = -1;
  mesh.frustumCulled = false;
  return { mesh, uniforms };
}

// ---------------------------------------------------------------------------------------------
/** Tall poles 150 m from Home: red = North, blue = East, grey = South/West. Helps check orientation. */
function makeDirectionPoles() {
  const g = new THREE.Group();
  g.name = 'poles';
  const geo = new THREE.CylinderGeometry(0.5, 0.5, 30, 12);
  geo.translate(0, 15, 0);
  for (const [color, x, z] of [['#d23a3a', 0, -150], ['#2f6fd6', 150, 0], ['#9aa0a6', 0, 150], ['#9aa0a6', -150, 0]]) {
    const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color }));
    m.position.set(x, 0, z);
    m.castShadow = true;
    g.add(m);
  }
  return { group: g, place(groundY) { for (const m of g.children) m.position.y = groundY(m.position.x, m.position.z) - 0.5; } };
}

// ---------------------------------------------------------------------------------------------
// Trees and buildings, one InstancedMesh per part.

function instanced(geo, mat, count, name) {
  const m = new THREE.InstancedMesh(geo, mat, Math.max(count, 1));
  m.count = count;
  m.name = name;
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

// Broadleaf crowns: one lumpy ball from afar, a heap of smaller ones close up; the shader adds leaf
// clumps, a darker underside and a ragged outline.
function crownBall() {
  const geo = new THREE.IcosahedronGeometry(1, 1), pos = geo.attributes.position, v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const h = Math.sin(v.x * 12.9 + v.y * 78.2 + v.z * 37.7) * 43758.5; // equal corners move together
    v.multiplyScalar(0.88 + 0.24 * (h - Math.floor(h)));
    pos.setXYZ(i, v.x, v.y, v.z);
    v.normalize();
    geo.attributes.normal.setXYZ(i, v.x, v.y, v.z);
  }
  return geo;
}
const CROWN_FAR = crownBall();
const CROWN_NEAR = (() => {
  const pos = [], nor = [], v = new THREE.Vector3(), ball = crownBall(), { position, normal } = ball.attributes;
  const heap = [[0, 0.42, 0, 0.58], [0.1, -0.1, 0, 0.66]]; // x, y, z, radius
  for (let i = 0; i < 6; i++) { const a = i * 1.05 + 0.3 * (i % 2); heap.push([Math.cos(a) * 0.55, i % 2 ? 0.12 : -0.3, Math.sin(a) * 0.55, 0.42 + 0.05 * (i % 3)]); }
  for (const [x, y, z, r] of heap) {
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyAxisAngle(THREE.Object3D.DEFAULT_UP, x * 9 + z * 5).multiplyScalar(r);
      pos.push(v.x + x, v.y + y, v.z + z);
      v.fromBufferAttribute(normal, i).applyAxisAngle(THREE.Object3D.DEFAULT_UP, x * 9 + z * 5).add(new THREE.Vector3(x, y, z)).normalize(); // lit partly as one crown
      nor.push(v.x, v.y, v.z);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return geo;
})();
const CROWN_MAT = new THREE.MeshLambertMaterial({ color: 0xffffff });
CROWN_MAT.onBeforeCompile = (shader) => {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vLeaf, vBall;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBall = position; vLeaf = (instanceMatrix * vec4(position, 1.0)).xyz;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', /* glsl */`#include <common>
      varying vec3 vLeaf, vBall;
      float lHash(vec3 p) { p = fract(mod(p, 256.0) * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
      float lNoise(vec3 p) {
        vec3 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(lHash(i), lHash(i + vec3(1, 0, 0)), u.x), mix(lHash(i + vec3(0, 1, 0)), lHash(i + vec3(1, 1, 0)), u.x), u.y),
                   mix(mix(lHash(i + vec3(0, 0, 1)), lHash(i + vec3(1, 0, 1)), u.x), mix(lHash(i + vec3(0, 1, 1)), lHash(i + vec3(1, 1, 1)), u.x), u.y), u.z);
      }`)
    .replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
      {
        float px = length(fwidth(vLeaf)); // metres per screen pixel
        float clumps = mix(lNoise(vLeaf * 1.3), 0.5, smoothstep(0.3, 0.9, px));
        float leaves = mix(lNoise(vLeaf * 5.0), 0.5, smoothstep(0.08, 0.25, px));
        float facing = abs(dot(normalize(vNormal), normalize(vViewPosition)));
        if (facing < 0.55 * leaves * (1.0 - smoothstep(0.08, 0.25, px))) discard; // ragged outline, only close up
        diffuseColor.rgb *= (0.25 + 0.75 * clumps + 0.8 * leaves) * mix(0.5, 1.1, smoothstep(-0.9, 0.5, vBall.y));
      }`);
};

/** Crown colour from the photo, brought to a daylight brightness: photos show crowns with their own shadows. */
function photoGreen(c, t) {
  c.setRGB(t.rgb[0] / 255, t.rgb[1] / 255, t.rgb[2] / 255, THREE.SRGBColorSpace);
  const lum = 0.21 * c.r + 0.72 * c.g + 0.07 * c.b;
  return c.multiplyScalar((THREE.MathUtils.clamp(lum * 2.2, 0.07, 0.2) / (lum + 1e-4)) * (0.85 + 0.35 * t.tint));
}

/** @param trees  see web/osm.js; rgb (0..255, from a photo) overrides the made-up crown colour */
function makeTrees(trees) {
  const g = new THREE.Group();
  g.name = 'trees';
  const trunkGeo = new THREE.CylinderGeometry(0.12, 0.2, 1, 6).translate(0, 0.5, 0);
  const coneGeo = new THREE.ConeGeometry(1, 1, 8).translate(0, 0.5, 0);
  const trunks = instanced(trunkGeo, new THREE.MeshLambertMaterial({ color: '#4d463c' }), trees.length, 'trunks');
  const conifers = trees.filter((t) => t.conifer);
  const broad = trees.filter((t) => !t.conifer);
  const cones = instanced(coneGeo, new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true }), conifers.length, 'conifers');
  const blobs = instanced(CROWN_FAR, CROWN_MAT, broad.length, 'broadleaf');
  const blobsNear = instanced(CROWN_NEAR, CROWN_MAT, broad.length, 'broadleaf-near');
  blobsNear.instanceMatrix = blobs.instanceMatrix; // same trees, finer shape
  blobsNear.visible = false;

  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  const c = new THREE.Color();
  const up = new THREE.Vector3(0, 1, 0);
  conifers.forEach((t, i) => cones.setColorAt(i, c.setHSL(0.30 + t.tint * 0.05, 0.45, 0.17 + t.tint * 0.06)));
  broad.forEach((t, i) => blobs.setColorAt(i, t.rgb
    ? photoGreen(c, t)
    : c.setHSL(0.25 + t.tint * 0.06, 0.36, 0.13 + t.tint * 0.05)));

  blobsNear.instanceColor = blobs.instanceColor;

  /** (Re)stand every tree on the ground; trunks sink 0.3 m so slopes never show a gap. */
  function place(groundY) {
    const y0 = (t) => groundY(t.x, t.z) - 0.3;
    trees.forEach((t, i) => {
      const trunkH = t.conifer ? t.height * 0.25 : t.height * 0.35;
      q.setFromAxisAngle(up, t.tint * 6.28);
      trunks.setMatrixAt(i, m.compose(p.set(t.x, y0(t), t.z), q, s.set(t.radius * 0.25 + 0.3, trunkH + 0.8, t.radius * 0.25 + 0.3)));
    });
    conifers.forEach((t, i) => {
      q.setFromAxisAngle(up, t.tint * 6.28);
      const base = t.height * 0.2;
      cones.setMatrixAt(i, m.compose(p.set(t.x, y0(t) + 0.3 + base, t.z), q, s.set(t.radius, t.height - base, t.radius)));
    });
    broad.forEach((t, i) => {
      q.setFromAxisAngle(up, t.tint * 6.28);
      const crownH = t.height * 0.38;
      blobs.setMatrixAt(i, m.compose(p.set(t.x, y0(t) + 0.3 + t.height - crownH, t.z), q, s.set(t.radius, crownH, t.radius)));
    });
    for (const mesh of [trunks, cones, blobs, blobsNear]) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }
  g.add(trunks, cones, blobs, blobsNear);
  const dispose = () => {
    for (const mesh of [trunks, cones]) { mesh.geometry.dispose(); mesh.material.dispose(); }
    for (const mesh of [trunks, cones, blobs, blobsNear]) mesh.dispose();
  };
  return { group: g, place, dispose, setDetail(trunksToo, fine) { trunks.visible = trunksToo; blobs.visible = !fine; blobsNear.visible = fine; } };
}

/** Unit gable roof: 1 wide (x), 1 deep (z), 1 high, base at y = 0, ridge along x. */
function gableRoofGeometry() {
  const v = [
    -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0, -0.5, 1, 0,     // south slope
    0.5, 0, -0.5, -0.5, 0, -0.5, -0.5, 1, 0, 0.5, 1, 0,   // north slope
    -0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 1, 0,              // west gable
    0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 1, 0,                 // east gable
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  geo.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 11, 12, 13]);
  geo.computeVertexNormals();
  return geo;
}

const WALLS = ['#e9e1d0', '#d9cdb5', '#efe9df', '#cfc6b8', '#e3d3b8', '#bfc4c8', '#d8c3a5'];
const ROOFS = ['#8e3b2e', '#7a4a36', '#5d5f63', '#a0522d', '#4f5a4f', '#6b3a32'];

function makeBuildings(buildings) {
  const g = new THREE.Group();
  g.name = 'buildings';
  const boxGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const walls = instanced(boxGeo, new THREE.MeshLambertMaterial({ color: 0xffffff }), buildings.length, 'walls');
  const gables = buildings.filter((b) => b.roof === 'gable');
  const flats = buildings.filter((b) => b.roof === 'flat');
  const roofs = instanced(gableRoofGeometry(), new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide }), gables.length, 'roofs');
  const caps = instanced(boxGeo, new THREE.MeshLambertMaterial({ color: '#6c6f73' }), flats.length, 'flat-roofs');

  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const c = new THREE.Color();
  buildings.forEach((b, i) => walls.setColorAt(i, c.set(WALLS[Math.floor(b.wallTint * WALLS.length)])));
  gables.forEach((b, i) => roofs.setColorAt(i, c.set(ROOFS[Math.floor(b.roofTint * ROOFS.length)])));

  /**
   * (Re)stand every building on the ground. On a slope the base goes down to the lowest corner
   * (like a real plinth), and the eaves stay `height` above the highest corner.
   */
  function place(groundY) {
    const top = new Map();
    buildings.forEach((b, i) => {
      const cs = Math.cos(b.rotation), sn = Math.sin(b.rotation);
      const hs = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => {
        const lx = (sx * b.width) / 2, lz = (sz * b.depth) / 2;
        return groundY(b.x + lx * cs + lz * sn, b.z - lx * sn + lz * cs);
      });
      const lo = Math.min(...hs) - 0.3, hi = Math.max(...hs);
      top.set(b, hi + b.height);
      q.setFromAxisAngle(up, b.rotation);
      walls.setMatrixAt(i, m.compose(p.set(b.x, lo, b.z), q, s.set(b.width, hi + b.height - lo, b.depth)));
    });
    gables.forEach((b, i) => {
      q.setFromAxisAngle(up, b.rotation);
      roofs.setMatrixAt(i, m.compose(p.set(b.x, top.get(b), b.z), q, s.set(b.width + 0.6, Math.min(b.width, b.depth) * 0.45, b.depth + 0.6)));
    });
    flats.forEach((b, i) => {
      q.setFromAxisAngle(up, b.rotation);
      caps.setMatrixAt(i, m.compose(p.set(b.x, top.get(b), b.z), q, s.set(b.width + 0.3, 0.4, b.depth + 0.3)));
    });
    for (const mesh of [walls, roofs, caps]) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }
  g.add(walls, roofs, caps);
  const dispose = () => { for (const mesh of [walls, roofs, caps]) { mesh.material.dispose(); mesh.dispose(); } roofs.geometry.dispose(); boxGeo.dispose(); };
  return { group: g, place, dispose };
}

// ---------------------------------------------------------------------------------------------
/** Quadcopter, about 0.5 m across. Local axes: nose -Z, right +X, top +Y. */
export function makeDrone() {
  const g = new THREE.Group();
  g.name = 'drone';
  const dark = new THREE.MeshLambertMaterial({ color: '#2b2f36' });
  const parts = [];
  const add = (mesh) => { mesh.castShadow = true; g.add(mesh); parts.push(mesh); return mesh; };
  add(new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.06, 0.22), dark));
  const armGeo = new THREE.BoxGeometry(0.03, 0.02, 0.5);
  for (const a of [Math.PI / 4, -Math.PI / 4]) add(new THREE.Mesh(armGeo, dark)).rotation.y = a;

  // Props: a translucent disc when armed (spinning blur), two still blades when disarmed.
  const discGeo = new THREE.CylinderGeometry(0.12, 0.12, 0.004, 24);
  const bladeGeo = new THREE.BoxGeometry(0.24, 0.004, 0.025);
  const discs = [], blades = [];
  for (const [front, sx, sz] of [[true, -1, -1], [true, 1, -1], [false, -1, 1], [false, 1, 1]]) {
    const color = front ? '#d23a3a' : '#cfd6de';
    const disc = add(new THREE.Mesh(discGeo, new THREE.MeshLambertMaterial({ color, transparent: true, opacity: 0.45 })));
    const blade = add(new THREE.Mesh(bladeGeo, new THREE.MeshLambertMaterial({ color })));
    for (const m of [disc, blade]) m.position.set(sx * 0.177, 0.025, sz * 0.177);
    blade.rotation.y = (sx * sz * Math.PI) / 5;
    discs.push(disc); blades.push(blade);
  }
  const nose = add(new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.08, 12), new THREE.MeshLambertMaterial({ color: '#ffb000' })));
  nose.rotation.x = -Math.PI / 2; // cone points -Z
  nose.position.set(0, 0, -0.14);

  g.userData.setArmed = (armed) => {
    for (const d of discs) d.visible = armed;
    for (const b of blades) b.visible = !armed;
  };
  /** FPV: the camera sits inside the drone, so draw nothing, but still cast a shadow on the ground. */
  g.userData.setShadowOnly = (on) => {
    for (const p of parts) { p.material.colorWrite = !on; p.material.depthWrite = !on; }
  };
  g.userData.setArmed(false);
  return g;
}

// ---------------------------------------------------------------------------------------------
/**
 * Mission waypoints: a numbered marker at each point (constant size on screen, visible through trees),
 * a thin line down to the ground, and the route as a thick line starting at Home, like the map in
 * Mission Planner. The active item is yellow, items already flown are grey.
 */
function makeMissionLayer() {
  const group = new THREE.Group();
  group.name = 'mission';
  const lineMat = new LineMaterial({ color: 0xffd54a, linewidth: 3, transparent: true, opacity: 0.9, worldUnits: false });
  const poleMat = new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 1.5, gapSize: 1, transparent: true, opacity: 0.75 });
  const dotGeo = new THREE.SphereGeometry(0.5, 16, 8);
  const dotMat = new THREE.MeshBasicMaterial({ color: 0xffd54a });
  const textures = new Map(); // `${seq}:${style}` -> CanvasTexture
  let markers = [];          // { seq, sprite }
  let current = null, active = false;

  const STYLE = {
    next: { fill: '#ffd54a', text: '#1b1b1b' },
    todo: { fill: '#ffffff', text: '#1b1b1b' },
    done: { fill: '#8b9096', text: '#f0f0f0' },
  };
  function labelTexture(seq, style) {
    const key = `${seq}:${style}`;
    if (textures.has(key)) return textures.get(key);
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d');
    ctx.beginPath(); ctx.arc(64, 64, 54, 0, Math.PI * 2);
    ctx.fillStyle = STYLE[style].fill; ctx.fill();
    ctx.lineWidth = 8; ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.stroke();
    ctx.fillStyle = STYLE[style].text;
    ctx.font = `bold ${seq > 99 ? 44 : 60}px system-ui, "Segoe UI", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(seq), 64, 68);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    textures.set(key, tex);
    return tex;
  }

  function restyle() {
    // The active item may be an action (e.g. DO_CHANGE_SPEED): highlight the next point from there.
    const target = current == null ? null : markers.find((m) => m.seq >= current)?.seq ?? Infinity;
    for (const m of markers) {
      const style = !active || target == null ? 'todo' : m.seq === target ? 'next' : m.seq < target ? 'done' : 'todo';
      m.sprite.material.map = labelTexture(m.seq, style);
      m.sprite.renderOrder = style === 'next' ? 11 : 10;
    }
  }

  return {
    group,
    /** @param {{start, points}|null} path  output of missionToPath */
    setPath(path) {
      for (const o of [...group.children]) { group.remove(o); o.geometry?.dispose(); o.material !== lineMat && o.material !== poleMat && o.material !== dotMat && o.material?.dispose(); }
      markers = [];
      if (!path || path.points.length === 0) return;
      const pts = [path.start, ...path.points.map((p) => p.ned)].map((ned) => nedToThree(...ned));
      if (pts.length >= 2) {
        const geo = new LineGeometry();
        geo.setPositions(pts.flat());
        const line = new Line2(geo, lineMat);
        line.computeLineDistances();
        group.add(line);
      }
      for (const p of path.points) {
        const top = nedToThree(...p.ned);
        const foot = nedToThree(p.ned[0], p.ned[1], p.groundD);
        const pole = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...foot), new THREE.Vector3(...top)]), poleMat);
        pole.computeLineDistances();
        const dot = new THREE.Mesh(dotGeo, dotMat);
        dot.position.set(...top);
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ sizeAttenuation: false, depthTest: false, depthWrite: false, transparent: true, fog: false }));
        sprite.position.set(top[0], top[1] + 1.2, top[2]);
        sprite.scale.set(0.055, 0.055, 1); // fraction-of-view units: ~26 px at 540 px tall
        sprite.center.set(0.5, 0);
        group.add(pole, dot, sprite);
        markers.push({ seq: p.seq, sprite });
      }
      restyle();
    },
    /** MISSION_CURRENT: seq of the active item, and whether the mission is running. */
    setCurrent(seq, isActive) {
      if (seq === current && isActive === active) return;
      current = seq; active = isActive;
      restyle();
    },
    setResolution(w, h) { lineMat.resolution.set(w, h); },
  };
}

// ---------------------------------------------------------------------------------------------
/**
 * Sun shadows only around the drone: an orthographic shadow box that follows it, sized by altitude
 * (fine detail low down, wider coverage high up), snapped to whole shadow-map texels so that the
 * shadows don't shimmer as the box moves.
 */
function makeSun(scene) {
  const sun = new THREE.DirectionalLight('#fff4e0', 1.7);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  // Biases are tuned per box size in follow(): normalBias is in metres, bias in depth units (0..1 over 2 km).
  sun.shadow.bias = -0.00002;
  scene.add(sun, sun.target);

  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), SUN_DIR).normalize();
  const upL = new THREE.Vector3().crossVectors(SUN_DIR, right).normalize();
  const focus = new THREE.Vector3();
  let half = 0;

  return {
    light: sun,
    /** @param {THREE.Vector3} dronePos @param {THREE.Vector3} lookDir camera forward (world) */
    follow(dronePos, lookDir, groundY) {
      const alt = Math.max(0, dronePos.y - groundY(dronePos.x, dronePos.z));
      const want = alt < 15 ? 60 : alt < 50 ? 120 : alt < 150 ? 250 : 400;
      if (want !== half) {
        half = want;
        const cam = sun.shadow.camera;
        cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
        cam.near = 1; cam.far = 2000;
        cam.updateProjectionMatrix();
        sun.shadow.normalBias = ((2 * half) / sun.shadow.mapSize.x) * 0.6; // ~half a texel
      }
      // Centre the box a bit ahead of where the camera looks, on the ground.
      const fwd = Math.hypot(lookDir.x, lookDir.z) > 1e-3 ? lookDir : right;
      const k = (half * 0.5) / Math.hypot(fwd.x, fwd.z);
      focus.set(dronePos.x + fwd.x * k, 0, dronePos.z + fwd.z * k);
      focus.y = groundY(focus.x, focus.z);
      // Snap in light space to the shadow-map texel grid.
      const texel = (2 * half) / sun.shadow.mapSize.x;
      const u = Math.round(focus.dot(right) / texel) * texel;
      const v = Math.round(focus.dot(upL) / texel) * texel;
      const w = focus.dot(SUN_DIR);
      focus.copy(right).multiplyScalar(u).addScaledVector(upL, v).addScaledVector(SUN_DIR, w);
      sun.target.position.copy(focus);
      sun.position.copy(focus).addScaledVector(SUN_DIR, 1000);
    },
  };
}

/** @param {object} [o] @param {object} [o.imagery]  from makeImageryLayer: aerial photos for the ground */
export function createWorld({ imagery = null, surface = null } = {}) {
  const scene = new THREE.Scene();
  scene.background = COLORS.horizon.clone();
  scene.fog = new THREE.Fog(COLORS.horizon.clone(), 200, 1900);

  const sky = makeSky();
  scene.add(sky.mesh);
  const ground = makeGround(imagery, surface);
  scene.add(ground.mesh);
  const poles = makeDirectionPoles();
  scene.add(poles.group);
  // Objects come in pieces: the made-up 4 x 4 km around Home ('base'), more made-up 2 x 2 km chunks
  // beyond it, or OpenStreetMap cells. web/stream.js decides which pieces exist; this only draws them.
  const layout = generateLayout();
  const makeOsmBuildings = makeBuildingsLayer(imagery);
  const pieces = new Map(); // key -> { parts: [{group, place, dispose}], centre: [x, z] }
  let groundY = () => 0;
  function addPiece(key, parts, centre, wide = true) { // wide: kilometres across, so its centre says little about what is near
    removePiece(key);
    const piece = { parts, centre, wide };
    for (const p of parts) { scene.add(p.group); p.place(groundY); }
    pieces.set(key, piece);
  }
  function removePiece(key) {
    const piece = pieces.get(key);
    if (!piece) return;
    for (const p of piece.parts) { scene.remove(p.group); p.dispose?.(); }
    pieces.delete(key);
  }
  addPiece('base', [makeTrees(layout.trees), makeBuildings(layout.buildings)], [0, 0]);
  const placeAll = () => { poles.place(groundY); for (const pc of pieces.values()) for (const p of pc.parts) p.place(groundY); };
  placeAll();

  const skyLight = new THREE.HemisphereLight('#dbe7ff', '#56603f', 1.0);
  scene.add(skyLight);
  const sun = makeSun(scene);
  if (imagery) {
    // Photos already contain daylight: undo ours on flat sunlit ground, so they keep their own brightness.
    // Slopes and shadows still show.
    const lit = skyLight.color.clone().multiplyScalar(skyLight.intensity)
      .add(sun.light.color.clone().multiplyScalar(sun.light.intensity * SUN_DIR.y));
    imagery.uniforms.uImgGain.value.setRGB(Math.PI / lit.r, Math.PI / lit.g, Math.PI / lit.b);
  }

  const drone = makeDrone();
  scene.add(drone);
  const mission = makeMissionLayer();
  scene.add(mission.group);

  const camPos = new THREE.Vector3();
  const camDir = new THREE.Vector3();
  return {
    scene,
    drone,
    layout,
    mission,
    /** Move the "H" and the 30 m circle to Home (scene x/z; Home can be metres away from the EKF origin). */
    setHome(x, z) { ground.setHome(x, z); },
    /** Shape the ground with an elevation model, or flatten it again (null). Everything re-stands on it. */
    setTerrain(fn) {
      groundY = fn ?? (() => 0);
      ground.setHeights(groundY);
      placeAll();
    },
    /** New elevation tiles arrived for the same model: rebuild the ground and re-stand everything. */
    refreshTerrain() {
      ground.setHeights(groundY);
      placeAll();
    },
    /** OpenStreetMap cell (output of osmToScene for that cell). */
    addOsmPiece(key, data, centre) { addPiece(key, [makeTrees(data.trees), makeOsmBuildings(data.buildings)], centre); },
    /** Trees recognised in one photo tile (output of placePhotoTrees). */
    addPhotoTrees(key, trees, centre) { addPiece(key, [makeTrees(trees)], centre, false); },
    /** Small things of one map cell (props of web/surface-worker.js). */
    addStreet(key, props, centre) { addPiece(key, [makeStreet(props)], centre); },
    /** Vehicles recognised in one photo tile (output of placeVehicles). */
    addVehicles(key, vehicles, centre) { addPiece(key, [makeVehicles(vehicles)], centre, false); },
    /** Made-up chunk (output of generateChunk). */
    addGeneratedPiece(key, data, centre) { addPiece(key, [makeTrees(data.trees), makeBuildings(data.buildings)], centre); },
    removePiece,
    /** The made-up area around Home: shown until real map data takes over. */
    setBaseVisible(v) { if (!v) removePiece('base'); else if (!pieces.has('base')) addPiece('base', [makeTrees(layout.trees), makeBuildings(layout.buildings)], [0, 0]); },
    pieceCount: () => pieces.size,
    /** Ground height at scene x/z (0 while flat), from the elevation model. */
    groundY: (x, z) => groundY(x, z),
    /**
     * Lowest safe height for the camera at x/z: the drawn ground is triangles 15.6 m apart, which on a
     * slope can lie above the exact elevation sample, so also take the surrounding mesh vertices into account.
     */
    floorY(x, z) {
      const step = GROUND_SIZE / GROUND_SEGMENTS;
      const [cx, cz] = ground.center();
      const ix = Math.floor((x - cx + GROUND_SIZE / 2) / step), iz = Math.floor((z - cz + GROUND_SIZE / 2) / step);
      const x0 = cx - GROUND_SIZE / 2 + ix * step, z0 = cz - GROUND_SIZE / 2 + iz * step;
      const tx = (x - x0) / step, tz = (z - z0) / step;
      const a = groundY(x0, z0), b = groundY(x0 + step, z0), c = groundY(x0, z0 + step), d = groundY(x0 + step, z0 + step);
      // Either diagonal split of the quad: the higher of the two possible triangle surfaces bounds the mesh.
      const t1 = tx + tz <= 1 ? a + (b - a) * tx + (c - a) * tz : d + (c - d) * (1 - tx) + (b - d) * (1 - tz);
      const t2 = tx >= tz ? a + (b - a) * tx + (d - b) * tz : a + (c - a) * tz + (d - c) * tx;
      return Math.max(groundY(x, z), t1, t2);
    },
    /** Call before each render: sky follows the camera, shadow box follows the drone. */
    update(camera, timeSec) {
      camera.getWorldPosition(camPos);
      camera.getWorldDirection(camDir);
      sky.mesh.position.copy(camPos);
      sky.uniforms.uCam.value.set(camPos.x, camPos.z);
      sky.uniforms.uTime.value = timeSec;
      sun.follow(drone.position, camDir, groundY);
      // Keep the ground under the drone: re-centre (on a 100 m grid) when it has flown far enough.
      const [gx, gz] = ground.center();
      if (Math.hypot(drone.position.x - gx, drone.position.z - gz) > GROUND_RECENTRE) {
        ground.setCenter(Math.round(drone.position.x / 100) * 100, Math.round(drone.position.z / 100) * 100);
        ground.setHeights(groundY);
      }
      // Buildings appear and settle on new terrain piece by piece, a few milliseconds per frame.
      const until = performance.now() + 4;
      for (const pc of pieces.values()) for (const p of pc.parts) while (p.tick?.(drone.position.x, drone.position.z) && performance.now() < until);
      // Pieces far behind the fog aren't drawn (they are unloaded later by the streamer).
      for (const pc of pieces.values()) {
        const far = Math.hypot(drone.position.x - pc.centre[0], drone.position.z - pc.centre[1]) > OBJECT_DRAW_DISTANCE + 1500;
        const d = pc.wide ? 600 : Math.hypot(drone.position.x - pc.centre[0], drone.position.z - pc.centre[1]);
        for (const p of pc.parts) { p.group.visible = !far; p.setDetail?.(d < 700, d < 350); }
      }
    },
  };
}
