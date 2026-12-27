// Aerial photos on the ground: one texture per level of web/imagery.js, updated tile by tile, and the
// shader code that the ground material uses to blend them.

import * as THREE from 'three';
import { ImageryStream, LEVELS, windowTransform } from './imagery.js';
import { nedToGeo } from './frames.js';

const TILE = 256;

/** One tile from our server (which caches it); null when there is no photo of that place. */
async function fetchPhoto(z, x, y) {
  const res = await fetch(`/tiles/img/${z}/${x}/${y}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`photo ${z}/${x}/${y}: HTTP ${res.status}`);
  return createImageBitmap(await res.blob(), { resizeWidth: TILE, resizeHeight: TILE }); // decodes off the main thread
}

export function makeImageryLayer(renderer) {
  const textures = LEVELS.map(({ n }) => {
    const size = n * TILE;
    // Starts transparent; alpha says "a photo is loaded here".
    const t = new THREE.DataTexture(new Uint8Array(size * size * 4), size, size, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy()); // the ground is mostly seen at a low angle
    t.needsUpdate = true;
    renderer.initTexture(t);
    return t;
  });
  const empty = new THREE.DataTexture(new Uint8Array(TILE * TILE * 4), TILE, TILE, THREE.RGBAFormat);

  const uniforms = { uImgP0: { value: new THREE.Vector2() }, uImgGain: { value: new THREE.Color(1, 1, 1) } };
  LEVELS.forEach((l, i) => {
    uniforms[`uImgTex${i}`] = { value: textures[i] };
    uniforms[`uImgM${i}`] = { value: new THREE.Vector4() };
    uniforms[`uImgO${i}`] = { value: new THREE.Vector4(-1e6, -1e6, 0, 0) }; // offset, slot of the window's corner
  });

  let ops = []; // texture changes since the last frame, in order
  const stream = new ImageryStream({
    load: fetchPhoto,
    put: (level, sx, sy, image) => ops.push({ level, sx, sy, image }),
    blank: (level, sx, sy) => ops.push({ level, sx, sy, image: null }),
  });
  const dst = new THREE.Vector2();

  return {
    uniforms,
    stream,
    glslDeclarations: /* glsl */`
      uniform vec2 uImgP0;
      uniform vec3 uImgGain;
      ${LEVELS.map((l, i) => `uniform sampler2D uImgTex${i}; uniform vec4 uImgM${i}, uImgO${i};`).join('\n')}
      // Lay one level over the coarser ones. Colours are premultiplied by alpha; c.a = how much is covered by photos.
      vec4 gPhoto(vec4 c, sampler2D tex, vec4 m, vec4 o, float n, vec2 p) {
        vec2 d = p - uImgP0;
        vec2 w = o.xy + vec2(dot(m.xy, d), dot(m.zw, d));
        vec2 e = min(w, n - w);
        vec4 t = texture2D(tex, (w + o.zw) / n) * smoothstep(0.05, 0.5, min(e.x, e.y)); // fade out at the window's edge
        return c * (1.0 - t.a) + t;
      }`,
    /** Statement(s) defining `vec4 photo` for ground point `p`. */
    glslSample: `vec4 photo = vec4(0.0);\n${LEVELS.map((l, i) => `photo = gPhoto(photo, uImgTex${i}, uImgM${i}, uImgO${i}, ${l.n.toFixed(1)}, p);`).join('\n')}`,

    /** A few times a second: follow the drone at scene (x, z). */
    update(origin, x, z, height) {
      const [lat, lon] = nedToGeo(origin, -z, x);
      stream.update(lat, lon, height);
      uniforms.uImgP0.value.set(x, z);
      stream.windows.forEach((w, i) => {
        const t = windowTransform(origin, x, z, w);
        uniforms[`uImgM${i}`].value.set(...t.m);
        uniforms[`uImgO${i}`].value.set(...t.offset, ...t.lowSlot);
      });
    },

    /** Before each render: copy new tiles into the textures, rebuilding mipmaps once per texture. */
    flush() {
      if (!ops.length) return;
      const last = new Map(ops.map((op) => [op.level, op]));
      for (const op of ops) {
        const tex = textures[op.level];
        tex.generateMipmaps = last.get(op.level) === op;
        const src = op.image ? new THREE.Texture(op.image) : empty;
        renderer.copyTextureToTexture(src, tex, null, dst.set(op.sx * TILE, op.sy * TILE));
        op.image?.close();
      }
      ops = [];
    },
  };
}
