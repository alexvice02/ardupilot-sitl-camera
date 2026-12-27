// Background thread: photo tile -> trees (web/canopy.js). It takes ~50 ms a tile, too long for the render loop.
import { findTrees } from './canopy.js';

const TILE = 256;
/** 0..1 from a pixel's global position: the same tree every run. */
const hash = (x, y) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32; };

onmessage = async ({ data: { id, z, x, y, mpp } }) => {
  try {
    const res = await fetch(`/tiles/img/${z}/${x}/${y}`);
    if (res.status === 404) return postMessage({ id, trees: [] });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bmp = await createImageBitmap(await res.blob(), { resizeWidth: TILE, resizeHeight: TILE });
    const ctx = new OffscreenCanvas(TILE, TILE).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const trees = findTrees(ctx.getImageData(0, 0, TILE, TILE).data, TILE, mpp, (px, py) => hash(x * TILE + px, y * TILE + py));
    postMessage({ id, trees });
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
