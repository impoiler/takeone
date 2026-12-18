// Renders a contiguous range of output frames and encodes them to one H.264 chunk.
import { workerData, parentPort } from 'node:worker_threads';
import os from 'node:os';

// Linux niceness is per thread: lower this render thread's priority.
try {
  os.setPriority(0, 10);
} catch {}
import { createCanvas } from '@napi-rs/canvas';
import { scaleContext } from './scale.mjs';
import { makeAssets, drawFrame, ffmpegEncoder, frameKey } from './renderer.mjs';

const { dir, style, bgPath, states, out, threads } = workerData;
const A = await makeAssets(dir, style, bgPath);
// Output pixels; drawing happens in 1920x1080 logical units scaled up (see scale.mjs).
const W = Math.round(A.style.width * A.style.scale);
const H = Math.round(A.style.height * A.style.scale);
const canvas = createCanvas(W, H);
const ctx = scaleContext(canvas.getContext('2d'), A.style.scale);
ctx.imageSmoothingEnabled = true;
ctx.imageSmoothingQuality = 'high';
const enc = ffmpegEncoder(A.style, out, threads);
// The parent kills encoders directly if the render is aborted (stalled, failed, or SIGTERM).
parentPort.postMessage({ type: 'pid', pid: enc.pid });
let done = 0;
let prevKey = null;
let prevBuf = null;
let reused = 0;
for (const st of states) {
  const key = frameKey(A, st);
  if (key && key === prevKey) {
    reused++;
    await enc.write(prevBuf);
    if (++done % 30 === 0) parentPort.postMessage({ type: 'progress', frames: done });
    continue;
  }
  await drawFrame(ctx, A, st);
  prevBuf = Buffer.from(ctx.getImageData(0, 0, W, H).data.buffer);
  prevKey = key;
  await enc.write(prevBuf);
  if (++done % 30 === 0) parentPort.postMessage({ type: 'progress', frames: done });
}
await enc.end();
parentPort.postMessage({ type: 'done', ok: true, frames: states.length, reused });
