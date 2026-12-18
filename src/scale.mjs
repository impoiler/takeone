// Output resolution. Everything is drawn in 1920x1080 logical coordinates; for 1440p/4K the canvas is larger and
// the context scales every transform, so page images and text rasterize at full output detail and all overlay
// sizes stay proportional. Canvas shadows and filter blurs are in device pixels (they ignore the transform), so
// those values are scaled here too.
import { createCanvas } from '@napi-rs/canvas';

export const RESOLUTIONS = { '1080p': 1, '1440p': 4 / 3, '4k': 2 };

const descriptor = (obj, key) => {
  for (let o = obj; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return d;
  }
  return null;
};

/** Makes ctx draw logical units at scale s (no-op at 1). */
export function scaleContext(ctx, s) {
  if (s === 1 || ctx.__scaled) return ctx;
  const setT = ctx.setTransform.bind(ctx);
  ctx.setTransform = (a, b, c, d, e, f) => setT(a * s, b * s, c * s, d * s, e * s, f * s);
  for (const k of ['shadowBlur', 'shadowOffsetX', 'shadowOffsetY']) {
    const d = descriptor(ctx, k);
    Object.defineProperty(ctx, k, { configurable: true, get: () => d.get.call(ctx) / s, set: (v) => d.set.call(ctx, v * s) });
  }
  const f = descriptor(ctx, 'filter');
  Object.defineProperty(ctx, 'filter', {
    configurable: true,
    get: () => f.get.call(ctx),
    set: (v) => f.set.call(ctx, typeof v === 'string' ? v.replace(/blur\(([\d.]+)px\)/g, (_, n) => `blur(${(Number(n) * s).toFixed(2)}px)`) : v),
  });
  ctx.__scaled = s;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return ctx;
}

/** Off-screen canvas of w x h logical units at scale s. */
export function scaledCanvas(w, h, s) {
  const canvas = createCanvas(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
  return { canvas, ctx: scaleContext(canvas.getContext('2d'), s), w, h };
}
