import test from 'node:test';
import assert from 'node:assert/strict';
import { findTrees } from '../web/canopy.js';
import { Obstacles, metresPerPixel, photoTreePieces, placePhotoTrees, tileToGeo } from '../web/photo-trees.js';
import { CANOPY_ZOOM } from '../web/canopy.js';
import { tilePos } from '../web/imagery.js';
import { geoToNed } from '../web/frames.js';

const O = { lat: 49.2344693, lon: 28.4192061, alt: 287 };
const rnd = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5; return s - Math.floor(s); };

/** 256 x 256 photo: bright smooth grass, two rough dark-green crowns, a grey road and a black shadow. */
function photo() {
  const a = new Uint8ClampedArray(256 * 256 * 4);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    let c = [96, 140, 70];
    if (y > 200) c = [120, 120, 118];
    if (x > 180 && y < 80) c = [9, 11, 10];
    for (const [cx, cy, r] of [[60, 60, 6], [120, 140, 5]]) if (Math.hypot(x - cx, y - cy) < r) { const k = 0.6 + 0.8 * rnd(x >> 1, y >> 1); c = [32 * k, 58 * k, 28 * k]; }
    a.set([...c, 255], (y * 256 + x) * 4);
  }
  return a;
}

test('findTrees: crowns yes; grass, road and shadow no; sizes and colour from the photo', () => {
  const trees = findTrees(photo(), 256, 0.78, rnd);
  assert.ok(trees.length >= 2 && trees.length <= 8, `${trees.length}`);
  for (const [cx, cy] of [[60, 60], [120, 140]]) assert.ok(trees.some((t) => Math.hypot(t.px - cx, t.py - cy) < 4));
  for (const t of trees) {
    assert.ok([[60, 60], [120, 140]].some(([cx, cy]) => Math.hypot(t.px - cx, t.py - cy) < 9), `stray tree at ${t.px},${t.py}`);
    assert.ok(t.radius >= 1.9 && t.radius <= 4.5);
    assert.ok(t.rgb[1] > t.rgb[0] && t.rgb[1] > t.rgb[2]);
  }
  assert.deepEqual(findTrees(photo(), 256, 0.78, rnd), trees);
});

test('tileToGeo is the inverse of tilePos', () => {
  const [la, lo] = tileToGeo(...tilePos(O.lat, O.lon, CANOPY_ZOOM));
  assert.ok(Math.abs(la - O.lat) < 1e-9 && Math.abs(lo - O.lon) < 1e-9);
});

test('photo trees stand where the photo has them, but not in buildings, on mapped trees or at Home', () => {
  const [tx, ty] = tilePos(O.lat, O.lon, CANOPY_ZOOM), tile = { x: Math.floor(tx), y: Math.floor(ty) };
  const at = (px, py) => { const [n, e] = geoToNed(O, ...tileToGeo(tile.x + (px + 0.5) / 256, tile.y + (py + 0.5) / 256)); return [e, -n]; };
  const found = [[20, 20], [100, 30], [200, 200], [41, 220]].map(([px, py]) => ({ px, py, radius: 3, rgb: [30, 60, 30] }));
  const [bx, bz] = at(20, 20), [cx, cz] = at(100, 30);
  const obs = new Obstacles();
  obs.add('a', { buildings: [{ ring: [[bx + 0.5, bz - 5], [bx + 10, bz - 5], [bx + 10, bz + 5], [bx + 0.5, bz + 5]] }], trees: [{ x: cx + 2, z: cz, radius: 3 }] });
  const trees = placePhotoTrees(tile, found, O, at(200, 200), obs);
  assert.equal(trees.length, 1);
  const [x, z] = at(41, 220);
  assert.ok(Math.hypot(trees[0].x - x, trees[0].z - z) < 1e-6);
  obs.remove('a');
  assert.equal(placePhotoTrees(tile, found, O, [1e4, 1e4], obs).length, 4);
});

test('photo tiles wait for the map cells they touch', () => {
  assert.equal(photoTreePieces(O, () => false).pieces(0, 0).length, 0);
  const all = photoTreePieces(O, () => true), tiles = all.pieces(0, 0);
  const size = metresPerPixel(O.lat) * 256;
  assert.ok(Math.abs(tiles.length - (Math.PI * 1400 ** 2) / size ** 2) < 12, `${tiles.length}`);
  for (const t of tiles) assert.ok(Math.hypot(...all.centre(t)) <= 1400);
});
