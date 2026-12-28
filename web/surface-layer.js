// Ground details close to the drone: what the surface is made of (grass blades, asphalt grain, slabs, sand)
// and crisp painted lines. The photo stays the colour of the ground; this only adds what it is too coarse
// to show. Tiles are drawn by web/surface-worker.js and kept in textures that follow the drone.

import * as THREE from 'three';
import { ImageryStream } from './imagery.js';

const PX = 256;
/** Tile size in metres; 6 cm and 25 cm a pixel, up to 64 m and 256 m away. */
const LEVELS = [{ z: 64, n: 8 }, { z: 16, n: 8, maxHeight: 60 }];

/** Materials in the order the shader numbers them; made by ml/textures.py: ratio to the mean colour, 102 = none. */
const MATERIALS = ['asphalt', 'grass', 'earth', 'gravel', 'paving', 'far-asphalt', 'far-grass', 'far-earth'];

function loadMaterials(renderer) {
  const size = 1024, tex = new THREE.DataArrayTexture(new Uint8Array(size * size * 4 * MATERIALS.length).fill(102), size, size, MATERIALS.length);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  Promise.all(MATERIALS.map(async (name, i) => {
    const res = await fetch(`/textures/${name}.jpg`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const bmp = await createImageBitmap(await res.blob()), ctx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    tex.image.data.set(ctx.getImageData(0, 0, size, size).data, i * size * size * 4);
  })).then(() => { tex.needsUpdate = true; }, (e) => console.warn(`materials: ${e.message}`)); // without them the ground is just smooth
  return tex;
}

export function makeSurfaceLayer(renderer, onCell) {
  const make = () => LEVELS.map(({ n }) => {
    const t = new THREE.DataTexture(new Uint8Array(n * PX * n * PX * 4), n * PX, n * PX, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    t.needsUpdate = true;
    renderer.initTexture(t);
    return t;
  });
  const mats = make(), paints = make();
  const empty = new THREE.DataTexture(new Uint8Array(PX * PX * 4), PX, PX, THREE.RGBAFormat);
  const uniforms = { uSurfDetail: { value: loadMaterials(renderer) }, uSurfCoarse: { value: 1 } };
  LEVELS.forEach((l, i) => {
    uniforms[`uSurfMat${i}`] = { value: mats[i] };
    uniforms[`uSurfPaint${i}`] = { value: paints[i] };
    uniforms[`uSurfLow${i}`] = { value: new THREE.Vector2(1e7, 1e7) }; // corner of the window, m
  });

  const worker = new Worker('/surface-worker.js', { type: 'module' }), waiting = new Map();
  let nextId = 0, origin = null;
  worker.onmessage = ({ data }) => {
    if (data.cell) { if (origin && data.origin.lat === origin.lat && data.origin.lon === origin.lon) onCell(data); return; }
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) w.reject(new Error(data.error)); else w.resolve(data);
  };
  worker.onerror = (e) => console.warn(`ground details: ${e.message}`);

  let ops = [], stream = null;
  const start = () => new ImageryStream({
    levels: LEVELS,
    pyramid: false,
    concurrency: 3,
    locate: (x, z, size) => [x / size, z / size],
    load: (size, tx, tz) => new Promise((resolve, reject) => {
      waiting.set(++nextId, { reject, resolve: ({ mat, paint, sharp }) => (uniforms.uSurfCoarse.value = sharp ? 0.25 : 1, resolve)({ mat, paint, close() { mat.close(); paint.close(); } }) });
      worker.postMessage({ id: nextId, x: tx * size, z: tz * size, size, px: PX });
    }),
    put: (level, sx, sy, image) => ops.push({ level, sx, sy, image }),
    blank: (level, sx, sy) => ops.push({ level, sx, sy, image: null }),
  });
  const dst = new THREE.Vector2();

  return {
    uniforms,
    get stream() { return stream; },
    setOrigin(o) { origin = { lat: o.lat, lon: o.lon }; worker.postMessage({ origin }); stream = start(); },
    /** Ask for the small things and roads of a map cell; the answer goes to onCell. */
    loadCell(i, j) { worker.postMessage({ cell: [i, j] }); },
    update(x, z, height) {
      if (!stream) return;
      stream.update(x, z, height);
      stream.windows.forEach((w, i) => uniforms[`uSurfLow${i}`].value.set(w.low[0] * w.z, w.low[1] * w.z));
    },
    /** Before each render: at most a few tiles a frame, as every change rebuilds mipmaps. */
    flush() {
      const now = ops.splice(0, ops.length > 40 ? ops.length : 4);
      const last = new Map(now.map((op) => [op.level, op]));
      for (const op of now) {
        dst.set(op.sx * PX, op.sy * PX);
        for (const [tex, image] of [[mats[op.level], op.image?.mat], [paints[op.level], op.image?.paint]]) {
          tex.generateMipmaps = last.get(op.level) === op;
          renderer.copyTextureToTexture(image ? new THREE.Texture(image) : empty, tex, null, dst);
        }
        op.image?.close();
      }
    },
    glslDeclarations: /* glsl */`
      ${LEVELS.map((l, i) => `uniform sampler2D uSurfMat${i}, uSurfPaint${i}; uniform vec2 uSurfLow${i};`).join('\n')}
      uniform sampler2DArray uSurfDetail; uniform float uSurfCoarse;
      float sIn(vec2 p, vec2 low, float span) { vec2 d = min(p - low, low + span - p); return smoothstep(0.0, 0.06 * span, min(d.x, d.y)); }
      float sN(vec2 p) { return gNoise(mod(p, 512.0)); }
      // One material: the texture repeats every size m, but shifted at random from place to place, so no pattern shows.
      vec3 sTex(float layer, vec2 p, float size, vec2 dx, vec2 dy) {
        float k = sN(p / size * 0.37 + layer * 17.0) * 8.0, f = fract(k), i = floor(k);
        vec2 q = p / size, a = sin(vec2(3.0, 7.0) * i), b = sin(vec2(3.0, 7.0) * (i + 1.0));
        vec3 u = textureGrad(uSurfDetail, vec3(q + a, layer), dx / size, dy / size).rgb, v = textureGrad(uSurfDetail, vec3(q + b, layer), dx / size, dy / size).rgb;
        return mix(u, v, smoothstep(0.2, 0.8, f - 0.1 * (u.g - v.g))) * 2.5;
      }
      /** col with the grain of what the ground is made of. m = asphalt, paving, loose. */
      vec3 sDetail(vec3 col, vec4 m, vec2 p, float px) {
        float n2 = 1.0 - smoothstep(0.3, 1.2, px);
        if (n2 <= 0.0) return col;
        vec2 dx = dFdx(p), dy = dFdy(p);
        vec3 s = sqrt(max(col / max(uImgGain, vec3(0.01)), 0.0));
        float light = max(max(s.r, s.g), max(s.b, 0.05));
        float veg = smoothstep(0.02, 0.09, (s.g - max(s.r, s.b)) / light), warm = smoothstep(0.10, 0.24, (s.r - s.b) / light) * (1.0 - veg);
        float straw = warm * smoothstep(0.06, 0.0, (s.r - s.g) / light); // yellow, not brown: dry grass
        vec3 w = m.rgb * (1.0 - 0.9 * veg);
        float rest = max(0.0, 1.0 - w.r - w.g - w.b);
        float grass = rest * max(veg, straw), earth = (rest - grass) * warm + w.b * warm, gravel = w.b * (1.0 - warm), hard = w.r + (rest - grass) * (1.0 - warm);
        float near = 1.0 - smoothstep(0.04, 0.25, px), far = n2 * uSurfCoarse;
        vec3 d = vec3(0.0);
        if (grass > 0.02) d += grass * ((near > 0.0 ? near * (sTex(1.0, p, 1.6, dx, dy) - 1.0) : vec3(0.0)) + far * (sTex(6.0, p, 15.0, dx, dy) - 1.0) + 0.3 * n2 * (sN(p * 0.8) - 0.5));
        if (hard > 0.02) d += hard * ((near > 0.0 ? near * (sTex(0.0, p, 4.0, dx, dy) - 1.0) : vec3(0.0)) + far * (sTex(5.0, p, 30.0, dx, dy) - 1.0));
        if (earth > 0.02) d += earth * (near > 0.0 ? near * (sTex(2.0, p, 2.1, dx, dy) - 1.0) : vec3(0.0));
        if (gravel > 0.02) d += gravel * (near > 0.0 ? near * (sTex(3.0, p, 2.0, dx, dy) - 1.0) : vec3(0.0));
        if (earth + gravel > 0.02) d += (earth + gravel) * far * (sTex(7.0, p, 15.0, dx, dy) - 1.0);
        if (w.g > 0.02) d += w.g * near * (textureGrad(uSurfDetail, vec3(p / 2.0, 4.0), dx / 2.0, dy / 2.0).rgb * 2.5 - 1.0); // slabs must meet: not shifted
        float rubber = smoothstep(0.28, 0.42, (s.r - s.g) / light) * (1.0 - w.g); // red running tracks and courts: even
        return col * max(vec3(0.12), 1.0 + d * (1.0 - 0.7 * rubber));
      }`,
    /** Statements after \`col\` got the photo colour; \`p\`, \`px\` and \`photo\` are known. */
    glslApply: /* glsl */`
      {
        vec4 m = vec4(0.0), line = vec4(0.0);
        ${LEVELS.map((l, i) => `{
          float k = sIn(p, uSurfLow${i}, ${(l.z * l.n).toFixed(1)});
          vec2 uv = p / ${(l.z * l.n).toFixed(1)};
          vec4 mt = texture2D(uSurfMat${i}, uv), pt = texture2D(uSurfPaint${i}, uv);
          m = mix(m, mt, k * mt.a); // alpha: this tile has been drawn
          line = mix(line, pt, k * mt.a);
        }`).join('\n')}
        // Paint first, so that it gets the grain of the asphalt too. Dark or grey paint is new road surface, white is lines.
        vec3 ink = line.a > 0.004 ? pow(min(line.rgb / line.a, 1.0), vec3(2.2)) : vec3(0.0);
        float worn = 1.0 - 0.28 * smoothstep(0.45, 0.6, ink.g) * sN(p * 6.0);
        col = mix(col, ink * uImgGain, line.a * worn);
        col = mix(col, sDetail(col, m, p, px), photo.a);
      }`,
  };
}
