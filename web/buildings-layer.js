// Draws the buildings of web/buildings.js: square pieces of the map built one after another (a town has
// tens of thousands of buildings, doing them at once would freeze the picture), and the shader that
// paints windows, doors, wall textures and aerial photos on the roofs.

import * as THREE from 'three';
import { buildBuildings, placeBuildings, STYLE } from './buildings.js';

const CHUNK = 400;            // m
const DRAW_DISTANCE = 2300;   // the fog is opaque at 1900 m

function makeMaterial(imagery) {
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, imagery?.uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aFace, aInfo;\nvarying vec4 vFace, vInfo;\nvarying vec3 vWorld;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFace = aFace; vInfo = aInfo; vWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */`#include <common>
        varying vec4 vFace; // along the wall, above the ground floor, wall length, wall height (m)
        varying vec4 vInfo; // style, seed, floors, 1 = front wall
        varying vec3 vWorld;
        ${imagery?.glslDeclarations ?? ''}
        float bHash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
        float bNoise(vec2 p) {
          vec2 i = mod(floor(p), 512.0), f = fract(p), u = f * f * (3.0 - 2.0 * f);
          return mix(mix(bHash(vec3(i, 1.0)), bHash(vec3(i + vec2(1, 0), 1.0)), u.x), mix(bHash(vec3(i + vec2(0, 1), 1.0)), bHash(vec3(i + vec2(1, 1), 1.0)), u.x), u.y);
        }
        // 1 inside the box centred at c with half size h, softened over one pixel (aa, metres).
        float bBox(vec2 p, vec2 c, vec2 h, vec2 aa) { vec2 d = clamp((h - abs(p - c)) / aa + 0.5, 0.0, 1.0); return d.x * d.y; }
        // Thin line at every multiple of 'every', w wide, fading out when smaller than a pixel.
        float bLine(float x, float every, float w, float aa) { float d = abs(fract(x / every + 0.5) - 0.5) * every; return clamp((0.5 * w - d) / aa + 0.5, 0.0, 1.0) * min(1.0, w / aa); }

        vec3 bGlass(float h, vec2 q) {
          vec3 c = mix(vec3(0.03, 0.045, 0.06), vec3(0.16, 0.23, 0.31), clamp(0.35 + 0.5 * q.y + 0.4 * (h - 0.5), 0.0, 1.0)); // sky reflection
          return mix(c, vec3(0.50, 0.47, 0.41), step(0.62, h) * step(q.x, fract(h * 7.0) * 1.6 - 0.8) * 0.75);              // curtains
        }

        vec3 bFacade(vec3 wall, int style, float seed, float floors, float front) {
          vec2 p = vFace.xy, aa = max(fwidth(vFace.xy), vec2(1e-3));
          float len = vFace.z, H = vFace.w, fh = H / floors;
          vec3 col = wall * (0.93 + 0.14 * bNoise(p * 0.7 + seed)) * (0.97 + 0.06 * bNoise(p * 9.0));

          if (style == ${STYLE.BRICK} || (style == ${STYLE.HOUSE} && wall.r > 2.2 * wall.b)) {
            float row = floor(p.y / 0.08);
            col *= 1.0 - 0.28 * max(bLine(p.y, 0.08, 0.012, aa.y), bLine(p.x + mod(row, 2.0) * 0.125, 0.25, 0.012, aa.x));
          } else if (style == ${STYLE.WORK}) {
            col *= 1.0 - 0.18 * bLine(p.x, 0.3, 0.08, aa.x);
          }

          // Windows: one per bay and floor.
          float bay = style == ${STYLE.OFFICE} ? 1.8 : style == ${STYLE.SHOP} ? 2.6 : style == ${STYLE.WORK} ? 5.0 : style == ${STYLE.GARAGE} ? 3.2 : 3.0;
          float n = max(1.0, floor(len / bay + 0.5));
          bay = len / n;
          float ib = clamp(floor(p.x / bay), 0.0, n - 1.0), ifl = clamp(floor(p.y / fh), 0.0, floors - 1.0);
          vec2 q = vec2(p.x - (ib + 0.5) * bay, p.y - ifl * fh);
          float h = bHash(vec3(ib, ifl, seed));
          vec2 half_ = vec2(0.70, 0.72); float cy = 1.62; // half size and centre height of a window
          float has = step(1.9, len);
          if (style == ${STYLE.HOUSE}) { half_ = vec2(0.62, 0.68); has *= step(0.18, bHash(vec3(ib, 7.0, seed))); }
          if (style == ${STYLE.PUBLIC}) { half_ = vec2(0.85, 0.95); cy = 1.9; }
          if (style == ${STYLE.OFFICE}) { half_ = vec2(0.5 * bay - 0.06, 1.15); cy = 1.9; }
          if (style == ${STYLE.SHOP}) { half_ = vec2(0.5 * bay - 0.08, 1.35); cy = 1.55; has *= front; }
          if (style == ${STYLE.WORK}) { half_ = vec2(1.7, 0.5); cy = fh - 1.4; }
          if (style == ${STYLE.GARAGE}) has = 0.0;
          half_.x = min(half_.x, 0.5 * bay - 0.05);
          vec2 c = vec2(0.0, cy);

          // The front door replaces a window; blocks of flats have an entrance every 4 bays.
          bool flats = style == ${STYLE.PANEL} || style == ${STYLE.BRICK};
          float doorBay = flats ? 3.0 : floor(n * 0.5);
          bool door = front > 0.5 && ifl < 0.5 && style != ${STYLE.SHOP} && style != ${STYLE.OFFICE} && len > 2.5
                    && (flats ? abs(mod(ib, 4.0) - doorBay) < 0.5 : abs(ib - doorBay) < 0.5);
          if (style == ${STYLE.GARAGE}) door = front > 0.5;
          if (door) {
            bool gate = style == ${STYLE.WORK} || style == ${STYLE.GARAGE};
            vec2 dh = style == ${STYLE.WORK} ? vec2(min(1.9, 0.45 * bay), 1.9) : gate ? vec2(min(1.25, 0.42 * bay), 1.05) : vec2(0.5, 1.05);
            vec3 paint = gate ? mix(vec3(0.20, 0.24, 0.26), vec3(0.42, 0.43, 0.42), h) * (1.0 - 0.3 * bLine(p.y, 0.45, 0.04, aa.y)) : mix(vec3(0.12, 0.07, 0.05), vec3(0.22, 0.23, 0.25), h);
            col = mix(col, wall * 0.55, bBox(q, vec2(0.0, dh.y), dh + 0.1, aa));
            col = mix(col, paint, bBox(q, vec2(0.0, dh.y), dh, aa));
            if (flats) col = mix(col, vec3(0.30), bBox(q, vec2(0.0, 2.55), vec2(1.0, 0.09), aa)); // canopy over the entrance
          } else if (has > 0.5) {
            float frame = bBox(q, c, half_ + 0.07, aa), pane = bBox(q, c, half_, aa);
            col = mix(col, vec3(0.70), frame);                                                       // white frame
            vec2 g = (q - c) / half_;
            vec3 glass = bGlass(h, g);
            float bars = style == ${STYLE.OFFICE} ? 0.0 : bLine(q.x + half_.x * 0.35, 100.0, 0.06, aa.x);
            glass = mix(glass, vec3(0.65), bars);
            glass *= 1.0 - 0.55 * bBox(q, c + vec2(0.0, half_.y), vec2(half_.x, 0.12), aa);           // shadow of the reveal
            col = mix(col, glass, pane);
            col *= 1.0 - 0.25 * bBox(q, c - vec2(0.0, half_.y + 0.12), vec2(half_.x + 0.1, 0.05), aa); // under the sill
          }
          if (style == ${STYLE.PANEL}) col *= 1.0 - 0.35 * max(bLine(p.y, fh, 0.05, aa.y), bLine(p.x, bay, 0.05, aa.x));
          if (style != ${STYLE.WORK} && style != ${STYLE.GARAGE}) col = mix(col, vec3(0.19, 0.18, 0.17), clamp((0.42 - p.y) / aa.y + 0.5, 0.0, 1.0) * (door ? 0.0 : 0.8)); // plinth
          return mix(col, wall * 0.75, clamp((p.y - H) / aa.y + 0.5, 0.0, 1.0));                                                  // parapet
        }`)
      .replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
        {
          int style = int(vInfo.x + 0.5);
          vec2 p = vWorld.xz;
          // Outline and photo can be a metre or two apart, and trees hang over the eaves: on a pitched roof
          // use the middle of the photo, stretched.
          if (style == ${STYLE.PITCHED}) p = mix(vFace.zw, p, 0.5);
          ${imagery ? `${imagery.glslSample}\nphoto.rgb *= uImgGain;` : 'vec4 photo = vec4(0.0);'}
          vec3 base = diffuseColor.rgb;
          if (style == ${STYLE.PITCHED} || style == ${STYLE.FLAT}) {
            // Dark green or black there is a tree or its shadow, not a roof.
            float light = dot(photo.rgb, vec3(0.3, 0.6, 0.1)), green = photo.g / (max(photo.r, photo.b) + 0.01);
            photo *= 1.0 - max((1.0 - smoothstep(0.10, 0.22, light)) * smoothstep(0.98, 1.12, green), 1.0 - smoothstep(0.02, 0.07, light));
            vec2 aa = max(fwidth(vFace.xy), vec2(1e-3));
            float tiles = style == ${STYLE.PITCHED} ? 1.0 - 0.22 * bLine(vFace.y, 0.35, 0.06, aa.y) - 0.10 * bLine(vFace.x, 0.28, 0.05, aa.x) : 0.94 + 0.12 * bNoise(p * 3.0);
            diffuseColor.rgb = base * tiles * (1.0 - photo.a) + photo.rgb * mix(1.0, tiles, 0.6);
          } else if (style == ${STYLE.BALCONY}) {
            diffuseColor.rgb = base * (0.80 + 0.25 * bHash(vec3(floor(vWorld.y), vInfo.yz))) * (1.0 - 0.2 * bLine(vFace.x, 0.2, 0.04, max(fwidth(vFace.x), 1e-3)));
          } else if (style != ${STYLE.PLAIN}) {
            diffuseColor.rgb = bFacade(base, style, floor(vInfo.y + 0.5), max(1.0, floor(vInfo.z + 0.5)), vInfo.w);
          }
        }`);
  };
  return mat;
}

const colour = new THREE.Color(), rgbCache = new Map();
/** CSS colour -> linear RGB, 0..255. */
function rgb(css) {
  if (!rgbCache.has(css)) rgbCache.set(css, colour.set(css).toArray().map((v) => Math.round(v * 255)));
  return rgbCache.get(css);
}

/** Factory: all pieces share one material. */
export function makeBuildingsLayer(imagery) {
  const mat = makeMaterial(imagery);

  /** One map cell as a scene part: { group, place, tick, dispose }. */
  return function makeOsmBuildings(buildings) {
    const group = new THREE.Group();
    group.name = 'osm-buildings';
    const chunks = new Map();
    for (const b of buildings) {
      const i = Math.floor(b.ring[0][0] / CHUNK), j = Math.floor(b.ring[0][1] / CHUNK), key = `${i},${j}`;
      if (!chunks.has(key)) chunks.set(key, { x: (i + 0.5) * CHUNK, z: (j + 0.5) * CHUNK, list: [], built: null, mesh: null, dirty: true });
      chunks.get(key).list.push(b);
    }
    let groundY = () => 0;

    function refresh(c) {
      if (!c.mesh) {
        c.built = buildBuildings(c.list, rgb);
        const { mesh: m } = c.built, geo = new THREE.BufferGeometry(), attr = (a, k, norm) => new THREE.BufferAttribute(a.slice(0, m.n * k), k, norm);
        m.pos = m.pos.slice(0, m.n * 3); m.face = m.face.slice(0, m.n * 4); // relative heights, kept for placing again
        geo.setAttribute('position', attr(m.pos, 3));
        geo.setAttribute('normal', attr(m.nor, 4, true));
        geo.setAttribute('color', attr(m.col, 4, true));
        geo.setAttribute('aFace', attr(m.face, 4));
        geo.setAttribute('aInfo', attr(m.info, 4));
        m.nor = m.col = m.info = null;
        c.list = null;
        c.mesh = new THREE.Mesh(geo, mat);
        c.mesh.castShadow = c.mesh.receiveShadow = true;
        group.add(c.mesh);
      }
      const { position, aFace } = c.mesh.geometry.attributes;
      placeBuildings(c.built, position.array, aFace.array, groundY);
      position.needsUpdate = aFace.needsUpdate = true;
      c.mesh.geometry.computeBoundingSphere();
      c.dirty = false;
    }

    return {
      group,
      place(fn) { groundY = fn; for (const c of chunks.values()) c.dirty = true; },
      /** Build or re-stand the nearest waiting piece in view range; true if it did any work. */
      tick(x, z) {
        let next = null, nearest = DRAW_DISTANCE;
        for (const c of chunks.values()) {
          const d = Math.hypot(c.x - x, c.z - z);
          if (c.mesh) c.mesh.visible = d < DRAW_DISTANCE;
          if (c.dirty && d < nearest) { next = c; nearest = d; }
        }
        if (next) refresh(next);
        return Boolean(next);
      },
      dispose() { for (const c of chunks.values()) c.mesh?.geometry.dispose(); },
    };
  };
}
