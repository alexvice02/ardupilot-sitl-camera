// Thread that looks for vehicles in photos: JPEG decoding and the model would hold up the video otherwise.
import { parentPort } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';
import * as ort from 'onnxruntime-node';
import { GSD, bodyColour, decode, inputSize, resample } from './vehicles-detect.js';

const TILE = 256, SIDE = 4 * TILE;
const session = ort.InferenceSession.create(fileURLToPath(new URL('../models/vehicles.onnx', import.meta.url)), { intraOpNumThreads: 2, interOpNumThreads: 1 });

/** 4 x 4 photo tiles (null = no photo); vehicles are wanted in the middle 2 x 2. mpp: metres per photo pixel. */
async function find(tiles, mpp) {
  const rgb = new Uint8Array(SIDE * SIDE * 3).fill(110);
  tiles.forEach((buf, i) => {
    if (!buf) return;
    const { data, width, height } = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 64 });
    if (width !== TILE || height !== TILE) throw new Error(`photo tile is ${width}x${height}`);
    const x0 = (i % 4) * TILE, y0 = Math.floor(i / 4) * TILE;
    for (let y = 0; y < TILE; y++) rgb.set(data.subarray(y * TILE * 3, (y + 1) * TILE * 3), ((y0 + y) * SIDE + x0) * 3);
  });
  const core = 2 * TILE * mpp, n = inputSize(core), edge = (n * GSD - core) / 2;
  const img = resample(rgb, SIDE, TILE - edge / mpp, GSD / mpp, n);
  const s = await session, { maps } = await s.run({ image: new ort.Tensor('float32', img, [1, 3, n, n]) });
  const out = [], r2 = (v) => Math.round(v * 100) / 100;
  for (const v of decode(maps.data, maps.dims[2], maps.dims[3])) {
    const u = (v.x - edge) / core, w = (v.y - edge) / core; // position inside the middle, 0..1
    if (u < 0 || u >= 1 || w < 0 || w >= 1) continue;       // the neighbour's
    out.push({ u: +u.toFixed(5), v: +w.toFixed(5), a: r2(v.a), length: r2(v.length), width: r2(v.width), score: r2(v.score), rgb: bodyColour(img, n, v) });
  }
  return out;
}

parentPort.on('message', async ({ id, tiles, mpp }) => {
  try {
    parentPort.postMessage({ id, vehicles: await find(tiles.map((t) => t && Buffer.from(t.buffer, t.byteOffset, t.byteLength)), mpp) });
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
