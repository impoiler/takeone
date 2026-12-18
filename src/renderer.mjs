// Renders a recording (frames + timeline) into a polished MP4:
// gradient background, window frame with shadow, a smooth spring camera that zooms
// toward clicks/typing, a vector cursor redrawn at 60fps, click ripples, spotlight
// beats and idle-gap trimming. Compositing is done with Skia
// (@napi-rs/canvas) and piped to ffmpeg as raw frames.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { pointOnMove } from './motion.mjs';
import { RESOLUTIONS, scaledCanvas } from './scale.mjs';
import { labelStyle, stepCaption, labelTrack, drawLabel, autoTheme } from './labels.mjs';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import { memoryHeadroom, waitForMemory, scratchRoot, sweepStaleScratch, onTerminate } from './resources.mjs';

// Each worker (Skia canvas + frame buffers) plus its x264 encoder needs ~600-700MB.
const WORKER_BYTES = 700 * 1024 * 1024;
const envNum = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== '' ? Number(process.env[k]) : d);
// Defaults suit a shared 12-core box where many users/agents live in one memory slice.
const MAX_WORKERS = envNum('TAKEONE_MAX_WORKERS', 2);
const MAX_PRESSURE = envNum('TAKEONE_MAX_MEMORY_PRESSURE', 20); // PSI some avg10, %
const PRESSURE_WAIT_MS = envNum('TAKEONE_PRESSURE_WAIT_MS', 60_000);
const STALL_MS = envNum('TAKEONE_STALL_MS', 60_000);

export const BACKGROUNDS = {
  aurora: ['#1d1b4b', '#4b2a8f', '#d1567a'],
  ocean: ['#0b3d5c', '#1479a8', '#5fd3c7'],
  sunset: ['#ff9a5a', '#f2506e', '#7b2fa8'],
  forest: ['#0f3d2e', '#2f7d5a', '#b6d77a'],
  slate: ['#1b1f2a', '#2c3344', '#4a5470'],
  paper: ['#f4f1ea', '#e9e4d8', '#d9d2c3'],
};

export const DEFAULT_STYLE = {
  width: 1920,
  height: 1080,
  fps: 60,
  background: 'aurora',
  padding: 0.075,
  frame: 'full', // 'full' = page fills the 16:9 video; 'window' = framed on a background
  windowChrome: true,
  displayUrl: null,
  radius: 14,
  autoZoom: true,
  zoom: 1.7,
  cursor: true,
  cursorScale: 1,
  clickEffect: true,
  motionBlur: true, // blur fast camera moves and cursor glides (180-degree shutter)
  cursorHide: 2.5, // seconds without cursor activity before it fades out (false = always visible)
  keys: false, // keystroke badges for press steps (on-screen text, so opt-in)
  resolution: '1080p', // 1080p | 1440p | 4k (drawn in 1080p units, scaled; see scale.mjs)
  labels: {}, // step labels (only steps with a `label`); false hides them. See LABEL_DEFAULTS.
  maxIdle: 1.2, // screen-changing stretches (loading) longer than this are fast-forwarded
  settle: 0.6, // still time kept after the page settles; longer still stretches are trimmed
  idle: 'speed', // 'speed' fast-forwards long waits, 'cut' removes them
  // Screen content: at crf 18 text edges ring visibly. crf 14 + tune animation (flat colours, sharp edges) is +3.5dB
  // PSNR at the same CPU; slower presets add ~1.5dB more for ~70% more encoder CPU.
  crf: 14,
  preset: 'veryfast',
  tune: 'animation',
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (x) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

// ---------- timeline helpers ----------

/**
 * Builds source-time segments with playback rates, so the video never shows dead time.
 * Interaction (cursor moves, clicks, typing, scrolls, highlight holds) always plays at 1x. Between
 * interactions the captured frames decide:
 *  - screen still (page done, nothing moving): keep a short beat so the result registers, cut the rest.
 *    The frames are identical, so the cut is invisible.
 *  - screen changing (page loading, AI streaming): 1x if short, otherwise a quick fast-forward.
 * maxIdle: changing stretches longer than this (s) are fast-forwarded (false = keep real time everywhere).
 * idle: 'speed' fast-forwards long changing stretches, 'cut' removes their middle instead.
 */
function buildSegments(rec, style) {
  const { maxIdle, idle = 'speed' } = style;
  const start = rec.tStart;
  const end = rec.tEnd ?? rec.frames.at(-1)?.t ?? start + 1;
  const gaps = [];
  if (maxIdle === false) return { segs: [{ s0: start, s1: end, rate: 1 }], gaps, trimmed: 0 };
  const hold = style.settle ?? 0.6; // still time kept after the screen settles
  const lead = 0.15; // still time kept before the next interaction

  // Interaction intervals (always real time).
  const busy = [[start, start + 0.6], [end - 0.9, end]];
  for (const e of rec.events) {
    const t = e.t ?? e.t0;
    if (t == null) continue;
    if (e.type === 'move') busy.push([e.t0 - 0.15, e.t1]);
    else if (e.type === 'click') busy.push([t - 0.3, t + 0.5]);
    else if (e.type === 'hover') busy.push([t - 0.1, e.t1 ?? t + 0.6]);
    else if (e.type === 'type') busy.push([e.t0 - 0.2, e.t1 + 0.3]);
    else if (e.type === 'key') busy.push([t - 0.1, t + (style.keys ? 1.5 : 0.6)]);
    else if (e.type === 'scroll') busy.push([e.t0, e.t1 + 0.3]);
    else if (e.type === 'focus') busy.push([e.t0 - 0.1, e.t1 + 0.35]);
    else if (e.type === 'chapter') busy.push([t, t + 2.3]);
    else if (e.type === 'step' && style.labels && stepCaption(e, style.labels)) busy.push([e.t0, e.t0 + 1.6]);
  }
  const merge = (list) => {
    const out = [];
    for (const iv of list.sort((x, y) => x[0] - y[0])) {
      const last = out.at(-1);
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
      else out.push([...iv]);
    }
    return out;
  };
  const active = merge(busy.map(([a, b]) => [Math.max(start, a), Math.min(end, b)]).filter(([a, b]) => b > a));
  // Screen-changing intervals, measured from the frames. A page that loads in bursts (skeleton, then
  // content, then a preview) is one loading stretch: join bursts separated by short still moments.
  const motion = [];
  for (const [a, b] of rec.motion ?? []) {
    const last = motion.at(-1);
    if (last && a - last[1] < 0.7) last[1] = Math.max(last[1], b);
    else motion.push([a, b]);
  }

  const pieces = []; // {s0, s1, rate, fast}
  const keep = (s0, s1, rate = 1, fast = false) => s1 > s0 + 1e-4 && pieces.push({ s0, s1, rate, fast });
  let trimmed = 0;
  // midLoad: a still pause between loading bursts; the page is not done yet, so keep only a sliver.
  const still = (a, b, afterMotion, beforeNext, midLoad = false) => {
    const head = midLoad ? 0.1 : afterMotion ? hold : 0.2;
    const tail = midLoad ? 0.05 : beforeNext ? lead : 0;
    if (b - a <= head + tail + 0.1) return keep(a, b);
    keep(a, a + head);
    keep(b - tail, b);
    trimmed += b - a - head - tail;
  };
  const changing = (a, b) => {
    const len = b - a;
    if (len <= (maxIdle ?? 1.2)) return keep(a, b);
    const h = 0.25;
    if (idle === 'cut') {
      keep(a, a + h);
      keep(b - 0.25, b);
      trimmed += len - h - 0.25;
    } else {
      const dur = Math.min(1.5, Math.max(0.5, len / 8));
      keep(a, a + h);
      keep(a + h, b, (len - h) / dur, true);
    }
    gaps.push({ from: a, seconds: len });
  };
  let cur = start;
  for (let i = 0; i <= active.length; i++) {
    const [a, b] = active[i] ?? [end, end];
    if (a > cur) {
      // Gap [cur, a]: split into changing and still parts.
      let p = cur;
      let afterMotion = false;
      for (const [m0, m1] of motion) {
        if (m1 <= p || m0 >= a) continue;
        if (m0 > p) still(p, m0, afterMotion, true, afterMotion);
        changing(Math.max(p, m0), Math.min(a, m1));
        p = Math.min(a, m1);
        afterMotion = true;
      }
      if (p < a) still(p, a, afterMotion, i < active.length);
    }
    if (i < active.length) keep(Math.max(a, cur), b);
    cur = Math.max(cur, b);
  }
  // Join neighbouring 1x pieces.
  const segs = [];
  for (const g of pieces) {
    const last = segs.at(-1);
    if (last && !g.fast && !last.fast && Math.abs(last.s1 - g.s0) < 1e-6) last.s1 = g.s1;
    else segs.push({ ...g });
  }
  return { segs, gaps, trimmed };
}

/** Screen-changing intervals from frame-to-frame differences (cursor is drawn later, so it never counts). */
async function measureMotion(dir, rec) {
  if (rec.motionV === 2) return false;
  const W = 96;
  const H = Math.round((W * rec.viewport.height) / rec.viewport.width);
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  let prev = null;
  const times = [];
  for (const f of rec.frames) {
    g.drawImage(await loadImage(await fs.readFile(path.join(dir, 'frames', f.file))), 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    const l = new Float32Array(W * H);
    for (let p = 0; p < l.length; p++) l[p] = 0.3 * d[p * 4] + 0.59 * d[p * 4 + 1] + 0.11 * d[p * 4 + 2];
    if (prev) {
      let changed = 0;
      for (let p = 0; p < l.length; p++) if (Math.abs(prev[p] - l[p]) > 10) changed++;
      // Ignore small changes (caret blink, spinner, animated placeholder text): not worth real time.
      if (changed / l.length > 0.012) times.push(f.t);
    }
    prev = l;
  }
  const motion = [];
  for (const t of times) {
    const last = motion.at(-1);
    if (last && t - last[1] < 0.35) last[1] = t + 0.05;
    else motion.push([t - 0.1, t + 0.05]);
  }
  rec.motion = motion.map(([a, b]) => [+a.toFixed(3), +b.toFixed(3)]);
  rec.motionV = 2;
  return true;
}

function mapper(segs) {
  const offs = [];
  let acc = 0;
  for (const g of segs) {
    offs.push(acc);
    acc += (g.s1 - g.s0) / g.rate;
  }
  return {
    duration: acc,
    toSource(t) {
      for (let i = segs.length - 1; i >= 0; i--) if (t >= offs[i]) return Math.min(segs[i].s1, segs[i].s0 + (t - offs[i]) * segs[i].rate);
      return segs[0].s0;
    },
    /** Output time of a source time (times inside a cut map to where the video resumes). */
    toOutput(src) {
      for (let i = 0; i < segs.length; i++) {
        if (src < segs[i].s0) return offs[i];
        if (src <= segs[i].s1) return offs[i] + (src - segs[i].s0) / segs[i].rate;
      }
      return acc;
    },
  };
}

/** Focus intervals in page coordinates that drive the camera. */
function buildFocus(rec, style) {
  const vp = rec.viewport;
  const out = [];
  const fitZoom = (box, z) => Math.max(1, Math.min(z, (vp.width * 0.8) / box.width, (vp.height * 0.8) / box.height));
  for (const e of rec.events) {
    if (e.zoom === false || e.zoom === 1) continue;
    const explicit = typeof e.zoom === 'number';
    const z = explicit ? e.zoom : style.zoom;
    if (e.type === 'click' && (style.autoZoom || explicit)) {
      // A click that changes much of the page (dialog opens/closes, new view) ends its zoom quickly;
      // a wide "reveal" shot below then shows the result before the camera moves on.
      const big = (e.change ?? 0) > 0.18;
      const settle = big ? Math.max(e.t + 0.3, (e.changeAt ?? e.t) - 0.1) : e.t + 1.1;
      out.push({ t0: e.t - 0.8, t1: settle, x: e.x, y: e.y, z: fitZoom(e.box, z), noBridge: big });
    } else if (e.type === 'type' && (style.autoZoom || explicit)) {
      const bx = e.box.x + Math.min(e.box.width / 2, vp.width / (2 * z) - 40);
      out.push({ t0: e.t0 - 0.6, t1: e.t1 + 1.0, x: bx, y: e.box.y + e.box.height / 2, z: fitZoom(e.box, z) });
    } else if (e.type === 'focus') {
      const fz = explicit ? z : Math.max(1.15, Math.min(style.zoom, fitZoom(e.box, style.zoom)));
      out.push({ t0: e.t0, t1: e.t1, x: e.box.x + e.box.width / 2, y: e.box.y + e.box.height / 2, z: fz, priority: true });
    }
  }
  // Wide shots: scrolling and page changes pull the camera out.
  const wide = rec.events
    .filter((e) => e.type === 'scroll' || (e.type === 'navigate' && e.t1))
    .map((e) => ({ t0: (e.t0 ?? e.t) - 0.2, t1: (e.t1 ?? e.t) + 0.2 }));
  for (const e of rec.events) {
    if (e.type !== 'click' || (e.change ?? 0) <= 0.18) continue;
    const at = Math.max(e.t + 0.3, (e.changeAt ?? e.t) - 0.1);
    wide.push({ t0: at, t1: at + 1.3 }); // show the whole changed page for a beat
  }
  out.sort((a, b) => a.t0 - b.t0);
  // Bridge short gaps so the camera pans instead of zooming out and in again.
  for (let i = 0; i + 1 < out.length; i++) {
    if (!out[i].noBridge && out[i + 1].t0 - out[i].t1 < 1.4) out[i].t1 = out[i + 1].t0;
  }
  return { focus: out, wide };
}

function focusAt(f, t) {
  if (f.wide.some((w) => t >= w.t0 && t <= w.t1)) return null;
  let hit = null;
  for (const iv of f.focus) if (t >= iv.t0 && t <= iv.t1 && (!hit || iv.priority || !hit.priority)) hit = iv;
  return hit;
}

// ---------- drawing helpers ----------

function cursorPath(ctx) {
  // Classic arrow pointer, tip at (0,0), ~22 units tall.
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 17);
  ctx.lineTo(4.2, 13.2);
  ctx.lineTo(7.2, 20);
  ctx.lineTo(10.2, 18.7);
  ctx.lineTo(7.3, 12.1);
  ctx.lineTo(12.6, 12.1);
  ctx.closePath();
}

/** Pointing hand, fingertip hotspot at (0,0), ~20 units tall. */
function handShapes(ctx) {
  const rr = (x, y, w, h, r) => ctx.roundRect(x, y, w, h, r);
  ctx.beginPath();
  rr(-1.9, 0, 3.8, 12.5, 1.9); // index finger
  rr(1.7, 6.2, 3.5, 8, 1.75); // middle
  rr(5, 7.2, 3.3, 7.5, 1.65); // ring
  rr(8.1, 8.6, 3, 6.5, 1.5); // little finger
  rr(-1.9, 10, 13, 9.6, [0, 0, 4.5, 5.5]); // palm
  ctx.save();
  ctx.translate(-0.4, 15.6);
  ctx.rotate(0.62);
  rr(-6.4, -1.8, 7.4, 3.6, 1.8); // thumb, angled up-left
  ctx.restore();
}

function drawCursor(ctx, x, y, size, press, kind = 'arrow', alpha = 1) {
  if (alpha <= 0.01) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  const s = size * (1 - 0.16 * press);
  ctx.scale(s, s);
  ctx.lineJoin = 'round';
  if (kind === 'text') {
    // I-beam, hotspot in the middle.
    ctx.beginPath();
    ctx.moveTo(-3.2, -9);
    ctx.quadraticCurveTo(0, -9, 0, -7);
    ctx.quadraticCurveTo(0, -9, 3.2, -9);
    ctx.moveTo(0, -7);
    ctx.lineTo(0, 7);
    ctx.moveTo(-3.2, 9);
    ctx.quadraticCurveTo(0, 9, 0, 7);
    ctx.quadraticCurveTo(0, 9, 3.2, 9);
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 4.2;
    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = 3 * size;
    ctx.stroke();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 1.7;
    ctx.stroke();
  } else if (kind === 'pointer') {
    ctx.scale(1.1, 1.1); // the hand reads smaller than the arrow at the same scale
    // Union outline: stroke every part white first, then fill all parts black over the inner strokes.
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 4 * size;
    ctx.shadowOffsetY = 1.5 * size;
    handShapes(ctx);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3.2;
    ctx.stroke();
    ctx.shadowColor = 'transparent';
    handShapes(ctx);
    ctx.fillStyle = '#111';
    ctx.fill('nonzero');
    // Finger separations.
    ctx.beginPath();
    for (const fx of [1.8, 5.1, 8.2]) {
      ctx.moveTo(fx, 10.2);
      ctx.lineTo(fx, 13.2);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 0.7;
    ctx.stroke();
  } else {
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 4 * size;
    ctx.shadowOffsetY = 1.5 * size;
    cursorPath(ctx);
    ctx.fillStyle = '#111';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Cursor timeline: shape spans (hand while reaching for a clickable target, I-beam while typing)
 * and activity windows used to fade an idle cursor out and back in before its next move.
 */
function cursorTimeline(rec) {
  const ev = rec.events;
  const moves = ev.filter((e) => e.type === 'move');
  const spans = [];
  for (const e of ev) {
    if (e.type !== 'click' && e.type !== 'hover') continue;
    const typing = ev.find((x) => x.type === 'type' && x.step === e.step && x.t0 >= e.t - 0.01);
    const kind = e.cursor ?? (typing ? 'text' : 'pointer'); // older recordings: infer
    if (kind === 'arrow') continue;
    const m = moves.filter((x) => x.t1 <= e.t + 0.01).at(-1);
    const t0 = m && e.t - m.t1 < 1 ? m.t0 + 0.8 * (m.t1 - m.t0) : e.t - 0.1;
    const nextMove = moves.find((x) => x.t0 > e.t);
    let t1;
    if (e.type === 'hover') t1 = nextMove ? nextMove.t0 + 0.1 : e.t + 3;
    else if (typing) t1 = typing.t1 + 0.4;
    else t1 = e.t + 0.35;
    if (nextMove) t1 = Math.min(t1, nextMove.t0 + 0.12);
    spans.push({ t0, t1, kind });
  }
  // Activity: moving, clicking, hovering or typing keeps the cursor visible.
  const active = [
    ...moves.map((m) => [m.t0, m.t1]),
    ...ev.filter((e) => e.type === 'click' || e.type === 'hover').map((e) => [e.t, e.t + 0.6]),
    ...ev.filter((e) => e.type === 'type').map((e) => [e.t0, e.t1 + 0.4]),
  ].sort((a, b) => a[0] - b[0]);
  return { moves, spans, active, spots: ev.filter((e) => e.type === 'focus' && e.spotlight) };
}

function cursorState(T, rec, src, style) {
  let pos = { x: rec.viewport.width / 2, y: rec.viewport.height / 2 };
  for (const m of T.moves) {
    if (m.t0 > src) break;
    pos = src >= m.t1 ? m.to : pointOnMove(m, (src - m.t0) / Math.max(0.001, m.t1 - m.t0));
  }
  let kind = 'arrow';
  for (const sp of T.spans) if (src >= sp.t0 && src < sp.t1) kind = sp.kind;
  let alpha = 1;
  if (style.cursorHide !== false) {
    let last = rec.tStart;
    let next = Infinity;
    let inside = false;
    for (const [a, b] of T.active) {
      if (a <= src && src <= b) inside = true;
      if (b <= src) last = Math.max(last, b);
      if (a > src) next = Math.min(next, a);
    }
    if (!inside) {
      const out = 1 - smooth((src - last - style.cursorHide) / 0.4);
      const back = smooth(1 - (next - src) / 0.35);
      alpha = Math.max(out, back);
    }
    // Highlights show a result: the cursor steps aside while the dim is on.
    for (const sp of T.spots) {
      if (src < sp.t0 || src > sp.t1 + 0.4 || inside) continue;
      const fade = Math.max(smooth((src - sp.t0) / 0.3) * smooth((sp.t1 + 0.1 - src) / 0.3), 0);
      alpha = Math.min(alpha, 1 - fade);
    }
  }
  return { pos, kind, alpha };
}

export function roundRectPath(ctx, x, y, w, h, r, newPath = true) {
  const [tl, tr, br, bl] = Array.isArray(r) ? r : [r, r, r, r];
  if (newPath) ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + tr);
  ctx.lineTo(x + w, y + h - br);
  ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
  ctx.lineTo(x + bl, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - bl);
  ctx.lineTo(x, y + tl);
  ctx.quadraticCurveTo(x, y, x + tl, y);
  ctx.closePath();
}

export function makeBackground(W, H, bg) {
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  if (typeof bg === 'string' && bg.startsWith('#')) {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    return c;
  }
  const [a, b, d] = BACKGROUNDS[bg] ?? BACKGROUNDS.aurora;
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, a);
  g.addColorStop(0.55, b);
  g.addColorStop(1, d);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  // Soft glow blobs for depth.
  for (const [cx, cy, r, col] of [
    [W * 0.15, H * 0.2, W * 0.45, 'rgba(255,255,255,0.10)'],
    [W * 0.9, H * 0.95, W * 0.5, 'rgba(255,255,255,0.08)'],
  ]) {
    const rg = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    rg.addColorStop(0, col);
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, W, H);
  }
  return c;
}

function layout(rec, style) {
  const { width: W, height: H } = style;
  const vp = rec.viewport;
  if (style.frame !== 'window') {
    // Full-bleed: scale to cover the whole frame (16:9 recordings fill it exactly).
    const k = Math.max(W / vp.width, H / vp.height);
    const cw = vp.width * k;
    const ch = vp.height * k;
    const rect = { x: (W - cw) / 2, y: (H - ch) / 2, w: cw, h: ch };
    return { k, full: true, win: rect, content: rect, chromeH: 0 };
  }
  const chromeH = style.windowChrome ? 40 : 0;
  // padding is a fraction of the frame; tolerate pixel values by converting them.
  const frac = style.padding > 1 ? style.padding / Math.min(W, H) : style.padding;
  const pad = Math.round(Math.min(W, H) * clamp(frac, 0, 0.15));
  const maxW = W - pad * 2;
  const maxH = H - pad * 2 - chromeH;
  const k = Math.min(maxW / vp.width, maxH / vp.height);
  const cw = vp.width * k;
  const ch = vp.height * k;
  const x = (W - cw) / 2;
  const y = (H - ch - chromeH) / 2;
  return {
    k,
    win: { x, y, w: cw, h: ch + chromeH },
    content: { x, y: y + chromeH, w: cw, h: ch },
    chromeH,
  };
}

function makeShadow(W, H, L, radius) {
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  const { win } = L;
  ctx.shadowColor = 'rgba(8,10,30,0.45)';
  ctx.shadowBlur = 60;
  ctx.shadowOffsetY = 24;
  roundRectPath(ctx, win.x, win.y, win.w, win.h, radius);
  ctx.fillStyle = '#000';
  ctx.fill();
  return c;
}

export function drawChrome(ctx, L, radius, url) {
  const { win, chromeH } = L;
  ctx.save();
  roundRectPath(ctx, win.x, win.y, win.w, chromeH, [radius, radius, 0, 0]);
  ctx.fillStyle = '#ececf1';
  ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  ctx.fillRect(win.x, win.y + chromeH - 1, win.w, 1);
  const cy = win.y + chromeH / 2;
  ['#ff5f57', '#febc2e', '#28c840'].forEach((col, i) => {
    ctx.beginPath();
    ctx.arc(win.x + 22 + i * 20, cy, 6.2, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  });
  if (url) {
    const pw = Math.min(560, win.w * 0.45);
    const px = win.x + (win.w - pw) / 2;
    roundRectPath(ctx, px, cy - 13, pw, 26, 8);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.fillStyle = '#5a5f73';
    ctx.font = '14px "Liberation Sans", "DejaVu Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(url.length > 60 ? url.slice(0, 57) + '…' : url, px + pw / 2, cy + 1);
  }
  ctx.restore();
}

export function prettyUrl(u, style) {
  if (style.displayUrl) return style.displayUrl;
  try {
    const p = new URL(u);
    if (p.protocol === 'file:') return path.basename(p.pathname);
    return p.host + (p.pathname === '/' ? '' : p.pathname);
  } catch {
    return u ?? '';
  }
}

// ---------- frame planning (main thread) ----------

async function loadContext(dir, styleIn) {
  const style = { ...DEFAULT_STYLE, ...styleIn };
  style.labels = labelStyle(style.labels);
  style.scale = RESOLUTIONS[style.resolution] ?? 1;
  // Full-bleed has no margin to spare, so a gentler default zoom keeps context in frame.
  if (styleIn.zoom == null) style.zoom = style.frame === 'window' ? 1.7 : 1.4;
  const rec = JSON.parse(await fs.readFile(path.join(dir, 'recording.json'), 'utf8'));
  if (!rec.frames?.length) throw new Error('Recording has no frames');
  const changed = await measureClickChanges(dir, rec);
  if ((await measureMotion(dir, rec)) || changed) {
    await fs.writeFile(path.join(dir, 'recording.json'), JSON.stringify(rec, null, 1)).catch(() => {});
  }
  if (style.labels?.theme === 'auto' && rec.events.some((e) => e.type === 'step' && stepCaption(e, style.labels))) {
    style.labels.autoTheme = await autoTheme(rec, style.labels, async (file) => loadImage(await fs.readFile(path.join(dir, 'frames', file))));
  }
  return { style, rec, L: layout(rec, style) };
}

/** Fraction of the page that visibly changed in the 0.7s after each click (cached in the recording). */
async function measureClickChanges(dir, rec) {
  const clicks = rec.events.filter((e) => e.type === 'click' && e.changeV !== 2);
  if (!clicks.length) return false;
  const frameAt = (t) => {
    let i = 0;
    while (i + 1 < rec.frames.length && rec.frames[i + 1].t <= t) i++;
    return i;
  };
  const W = 96;
  const H = Math.round((W * rec.viewport.height) / rec.viewport.width);
  const lum = async (i) => {
    const c = createCanvas(W, H);
    const g = c.getContext('2d');
    g.drawImage(await loadImage(await fs.readFile(path.join(dir, 'frames', rec.frames[i].file))), 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    const out = new Float32Array(W * H);
    for (let p = 0; p < out.length; p++) out[p] = 0.3 * d[p * 4] + 0.59 * d[p * 4 + 1] + 0.11 * d[p * 4 + 2];
    return out;
  };
  const steps = rec.events.filter((e) => e.type === 'step');
  for (const e of clicks) {
    // Scan from the click until its step finished (apps can take a while to react) and find
    // when the page changed and by how much.
    const stepEnd = steps.find((st) => st.index === e.step)?.t1 ?? e.t + 1;
    const until = Math.min(e.t + 4, Math.max(e.t + 0.8, stepEnd + 0.3));
    const a = frameAt(e.t - 0.05);
    const base = await lum(a);
    let best = 0;
    let onset = null;
    for (let i = a + 1; i < rec.frames.length && rec.frames[i].t <= until; i++) {
      const l = await lum(i);
      let changed = 0;
      for (let p = 0; p < l.length; p++) if (Math.abs(base[p] - l[p]) > 18) changed++;
      const ratio = changed / l.length;
      if (onset === null && ratio > 0.18) onset = rec.frames[i].t;
      best = Math.max(best, ratio);
    }
    e.change = +best.toFixed(3);
    e.changeV = 2;
    if (onset !== null) e.changeAt = onset;
  }
  return true;
}

/** Computes, for every output frame, the source time, source frame and camera. */
function planFrames(rec, style, L) {
  const { width: W, height: H, fps } = style;
  const { segs, gaps, trimmed } = buildSegments(rec, style);
  const map = mapper(segs);
  const fastSegs = segs.filter((g) => g.fast);
  const total = map.duration;
  const nFrames = Math.round(total * fps);
  const focus = buildFocus(rec, style);
  const toScene = (px, py) => ({ x: L.content.x + px * L.k, y: L.content.y + py * L.k });
  const clampCenter = (cx, cy, z) => {
    const hw = W / (2 * z);
    const hh = H / (2 * z);
    const m = L.full ? 0 : 24; // full-bleed never reveals anything beyond the page
    const r = { x: L.win.x - m, y: L.win.y - m, w: L.win.w + 2 * m, h: L.win.h + 2 * m };
    const fit = (c, lo, hi) => (lo > hi ? (lo + hi) / 2 : clamp(c, lo, hi));
    return { x: fit(cx, r.x + hw, r.x + r.w - hw), y: fit(cy, r.y + hh, r.y + r.h - hh) };
  };
  // Critically damped spring: smooth, no overshoot.
  const cam = { x: W / 2, y: H / 2, z: 1, vx: 0, vy: 0, vz: 0 };
  const omega = 7.5;
  const dt = 1 / fps;
  const states = [];
  let fi = 0;
  for (let n = 0; n < nFrames; n++) {
    const tOut = n / fps;
    const src = map.toSource(tOut);
    // Fast-forwards are always shown wide so the viewer sees the whole page progress.
    const fast = fastSegs.some((g) => src > g.s0 && src < g.s1);
    const f = fast ? null : focusAt(focus, src);
    const target = f ? { ...clampCenter(toScene(f.x, f.y).x, toScene(f.x, f.y).y, f.z), z: f.z } : { x: W / 2, y: H / 2, z: 1 };
    for (const k of ['x', 'y', 'z']) {
      const v = 'v' + k;
      cam[v] += (-2 * omega * cam[v] - omega * omega * (cam[k] - target[k])) * dt;
      cam[k] += cam[v] * dt;
    }
    // Snap once settled so held shots produce identical frames (they are then reused, not redrawn).
    if (Math.abs(cam.x - target.x) < 0.05 && Math.abs(cam.y - target.y) < 0.05 && Math.abs(cam.z - target.z) < 0.0005 && Math.abs(cam.vz) < 0.001) {
      Object.assign(cam, { x: target.x, y: target.y, z: target.z, vx: 0, vy: 0, vz: 0 });
    }
    const c = clampCenter(cam.x, cam.y, cam.z);
    while (fi + 1 < rec.frames.length && rec.frames[fi + 1].t <= src) fi++;
    const prev = states.at(-1) ?? { x: c.x, y: c.y, z: cam.z, src };
    // Previous camera/source time drive motion blur (shutter spans part of the last frame interval).
    states.push({ tOut, src, x: c.x, y: c.y, z: cam.z, fi, px: prev.x, py: prev.y, pz: prev.z, psrc: prev.src });
  }
  const at = (t) => +map.toOutput(t).toFixed(1);
  const beats = rec.events.filter((e) => e.type === 'step').map((e) => ({ step: e.index, at: at(e.t0), end: at(e.t1), what: e.label }));
  // For each beat, the first moment after it where the camera has come to rest (used for previews).
  const still = (n) => {
    const a = states[n - 1];
    const b = states[n];
    return a && b && Math.abs(a.x - b.x) < 0.4 && Math.abs(a.y - b.y) < 0.4 && Math.abs(a.z - b.z) < 0.001;
  };
  const firstStill = (lo, hi) => {
    let run = 0;
    for (let n = Math.max(1, lo); n <= hi; n++) if ((run = still(n) ? run + 1 : 0) >= 6) return n;
    return null;
  };
  const lastStill = (lo, hi) => {
    let run = 0;
    let found = null;
    for (let n = Math.max(1, lo); n <= hi; n++) if ((run = still(n) ? run + 1 : 0) >= 6) found = n;
    return found;
  };
  beats.forEach((b, i) => {
    // Prefer the result: camera at rest just after the step, before the next action moves it.
    const next = beats[i + 1];
    const endN = Math.round(b.end * fps);
    const afterHi = Math.min(states.length - 1, Math.round(Math.min(b.end + 1.6, next ? next.at + 1.0 : Infinity) * fps));
    const n = firstStill(endN, afterHi) ?? lastStill(Math.round((b.end - 1.2) * fps), endN) ?? Math.max(0, endN - 3);
    b.peek = +(Math.min(states.length - 1, n) / fps).toFixed(2);
  });
  const fastForwards = gaps.map((g) => ({ at: at(g.from), waitedSeconds: +g.seconds.toFixed(1) }));
  const labelWarnings = style.labels ? labelTrack(rec, style, at, states, total) : [];
  return { states, total, beats, fastForwards, labelWarnings, sourceDuration: (rec.tEnd ?? rec.frames.at(-1).t) - rec.tStart, kept: map.duration, trimmed };
}

// ---------- frame drawing (worker threads) ----------

export async function makeAssets(dir, styleIn, bgPath) {
  const { style, rec, L } = await loadContext(dir, styleIn);
  return {
    dir,
    style,
    rec,
    L,
    bg: await loadImage(await fs.readFile(bgPath)),
    moves: rec.events.filter((e) => e.type === 'move'),
    T: cursorTimeline(rec),
    keys: rec.events.filter((e) => e.type === 'key'),
    clicks: rec.events.filter((e) => e.type === 'click'),
    spots: rec.events.filter((e) => e.type === 'focus' && e.spotlight),
    chapters: rec.events.filter((e) => e.type === 'chapter'),
    navs: rec.events.filter((e) => e.type === 'navigate'),
    img: null,
    imgIdx: -1,
  };
}

/** True when the page, under camera c, covers every pixel of the W x H frame. */
function coversFrame(c, L, W, H) {
  const x0 = W / 2 + c.z * (L.content.x - c.x);
  const y0 = H / 2 + c.z * (L.content.y - c.y);
  return x0 <= 0 && y0 <= 0 && x0 + c.z * L.content.w >= W && y0 + c.z * L.content.h >= H;
}

export async function drawFrame(ctx, A, st) {
  const { style, rec, L } = A;
  const { width: W, height: H } = style;
  const { src } = st;
  const toScene = (px, py) => ({ x: L.content.x + px * L.k, y: L.content.y + py * L.k });
  if (st.fi !== A.imgIdx) {
    A.img = await loadImage(await fs.readFile(path.join(A.dir, 'frames', rec.frames[st.fi].file)));
    A.imgIdx = st.fi;
  }
  const camT = (c) => ctx.setTransform(c.z, 0, 0, c.z, W / 2 - c.z * c.x, H / 2 - c.z * c.y);
  const contentClip = () =>
    roundRectPath(ctx, L.content.x, L.content.y, L.content.w, L.content.h, L.full ? 0 : style.windowChrome ? [0, 0, style.radius, style.radius] : style.radius);
  const SHUTTER = 0.5; // 180-degree shutter: blur covers half the frame interval

  // Camera motion blur: average several camera positions between the previous frame and this one.
  // Screen-space travel of the page edge this frame, in pixels:
  const travel = st.px === undefined ? 0 : st.z * Math.hypot(st.x - st.px, st.y - st.py) + (W / (2 * st.z)) * Math.abs(st.z - st.pz);
  const samples = style.motionBlur ? clamp(Math.ceil((travel * SHUTTER) / 2.5), 1, 7) : 1;
  for (let i = 0; i < samples; i++) {
    const u = samples === 1 ? 1 : 1 - SHUTTER * (1 - i / (samples - 1));
    const c = samples === 1 ? st : { x: st.px + (st.x - st.px) * u, y: st.py + (st.y - st.py) * u, z: st.pz + (st.z - st.pz) * u };
    // Running average: sample i is blended at 1/(i+1) so every sample ends with equal weight. Each sample must be
    // opaque as a whole; drawing the background and then the page at partial alpha would leak the background
    // into the page (a tinted wash during zooms).
    const alpha = 1 / (i + 1);
    if (L.full || i === 0) {
      // Full-bleed: the page covers the frame, so the background is only an underlay for the first sample.
      ctx.globalAlpha = 1;
      // Skip the background when the (opaque) page will cover the whole frame anyway: in full-bleed
      // mode that is nearly every frame, and each full-frame blit costs ~15ms of CPU.
      if (i === 0 && !(L.full && coversFrame(c, L, W, H))) {
        camT(c);
        ctx.drawImage(A.bg, -W / 2, -H / 2); // background + window shadow, pre-baked
      }
      ctx.globalAlpha = L.full ? alpha : 1;
      camT(c);
      ctx.save();
      contentClip();
      ctx.clip();
      ctx.drawImage(A.img, L.content.x, L.content.y, L.content.w, L.content.h);
      ctx.restore();
    } else {
      // Window frame: compose background + page off-screen, then blend the finished sample.
      A.scratch ??= scaledCanvas(W, H, style.scale);
      const g = A.scratch.ctx;
      g.setTransform(c.z, 0, 0, c.z, W / 2 - c.z * c.x, H / 2 - c.z * c.y);
      g.drawImage(A.bg, -W / 2, -H / 2);
      g.save();
      roundRectPath(g, L.content.x, L.content.y, L.content.w, L.content.h, style.windowChrome ? [0, 0, style.radius, style.radius] : style.radius);
      g.clip();
      g.drawImage(A.img, L.content.x, L.content.y, L.content.w, L.content.h);
      g.restore();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha;
      ctx.drawImage(A.scratch.canvas, 0, 0, W, H);
    }
  }
  ctx.globalAlpha = 1;
  camT(st);
  if (!L.full && style.windowChrome) {
    const nav = A.navs.filter((e) => e.t <= src).at(-1);
    drawChrome(ctx, L, style.radius, prettyUrl(nav?.url ?? rec.plan?.url, style));
  }
  ctx.save();
  contentClip();
  ctx.clip();

  for (const sp of A.spots) {
    const a = smooth((src - sp.t0) / 0.35) * smooth((sp.t1 + 0.35 - src) / 0.35);
    if (a <= 0) continue;
    // The hole hugs the element (its own corner radius + padding) at a fixed size; only its opacity animates.
    const pad = 8;
    const r = Math.min(((sp.radius ?? 4) + pad) * L.k, ((Math.min(sp.box.width, sp.box.height) / 2 + pad) * L.k));
    const p = toScene(sp.box.x - pad, sp.box.y - pad);
    const w = (sp.box.width + 2 * pad) * L.k;
    const h = (sp.box.height + 2 * pad) * L.k;
    ctx.beginPath();
    ctx.rect(L.content.x, L.content.y, L.content.w, L.content.h);
    roundRectPath(ctx, p.x, p.y, w, h, r, false);
    ctx.fillStyle = `rgba(6,8,24,${0.55 * a})`;
    ctx.fill('evenodd');
    // Soft light edge around the opening.
    roundRectPath(ctx, p.x, p.y, w, h, r);
    ctx.save();
    ctx.shadowColor = `rgba(255,255,255,${0.45 * a})`;
    ctx.shadowBlur = 16 * st.z;
    ctx.lineWidth = 1.5 / st.z;
    ctx.strokeStyle = `rgba(255,255,255,${0.7 * a})`;
    ctx.stroke();
    ctx.restore();
  }
  if (style.clickEffect) {
    for (const cl of A.clicks) {
      const age = src - cl.t;
      if (age < 0 || age > 0.55) continue;
      const p = toScene(cl.x, cl.y);
      const q = age / 0.55;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 8 + 34 * smooth(q), 0, Math.PI * 2);
      ctx.fillStyle = `rgba(17,24,39,${0.12 * (1 - q)})`;
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = `rgba(17,24,39,${0.45 * (1 - q)})`;
      ctx.stroke();
    }
  }
  ctx.restore();

  if (style.cursor) {
    const cs = cursorState(A.T, rec, src, style);
    let press = 0;
    for (const cl of A.clicks) {
      const age = src - cl.t;
      if (age > -0.05 && age < 0.25) press = Math.max(press, Math.sin(clamp((age + 0.05) / 0.3, 0, 1) * Math.PI));
    }
    const size = 1.25 * style.cursorScale;
    // Cursor motion blur: a fading trail along the path covered during the shutter.
    if (style.motionBlur && st.psrc !== undefined && src > st.psrc) {
      const back = cursorState(A.T, rec, src - (src - st.psrc) * SHUTTER, style).pos;
      const a = toScene(back.x, back.y);
      const b = toScene(cs.pos.x, cs.pos.y);
      const dist = Math.hypot(b.x - a.x, b.y - a.y) * st.z;
      const k = clamp(Math.ceil(dist / 3), 0, 8);
      for (let j = k; j >= 1; j--) {
        const u = j / (k + 1);
        drawCursor(ctx, b.x + (a.x - b.x) * u, b.y + (a.y - b.y) * u, size, press, cs.kind, cs.alpha * 0.32 * (1 - u));
      }
    }
    const p = toScene(cs.pos.x, cs.pos.y);
    drawCursor(ctx, p.x, p.y, size, press, cs.kind, cs.alpha);
  }

  // Screen-space overlays.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (style.keys) {
    const k = A.keys.filter((e) => src >= e.t && src <= e.t + 1.5).at(-1);
    if (k) drawKeys(ctx, W, H, k.key, src - k.t);
  }
  for (const ch of A.chapters) {
    const age = src - ch.t;
    if (age < 0 || age > 2.2 || !ch.title) continue;
    const a = smooth(age / 0.3) * smooth((2.2 - age) / 0.4);
    ctx.globalAlpha = a;
    ctx.font = 'bold 30px "Liberation Sans", "DejaVu Sans", sans-serif';
    const bw = ctx.measureText(ch.title).width + 48;
    roundRectPath(ctx, (W - bw) / 2, H - 120 + (1 - a) * 12, bw, 58, 29);
    ctx.fillStyle = 'rgba(12,14,32,0.82)';
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ch.title, W / 2, H - 91 + (1 - a) * 12);
    ctx.globalAlpha = 1;
  }
  if (st.lb) drawLabel(ctx, A, st.lb);
}

const KEY_LABELS = {
  Meta: '⌘', Control: 'Ctrl', Alt: '⌥', Shift: '⇧', Enter: 'Enter ↵', Escape: 'Esc', Backspace: '⌫', Delete: 'Del',
  Tab: 'Tab ⇥', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ' ': 'Space', Space: 'Space',
};
const keyLabels = (combo) =>
  combo
    .split(/\+(?=.)/)
    .map((k) => KEY_LABELS[k] ?? (k === 'ControlOrMeta' ? '⌘' : k.length === 1 ? k.toUpperCase() : k));

/** Keyboard shortcut badge: keycaps on a dark pill near the bottom, popping in and fading out. */
function drawKeys(ctx, W, H, combo, age) {
  const a = smooth(age / 0.15) * smooth((1.5 - age) / 0.35);
  if (a <= 0) return;
  const labels = keyLabels(combo);
  const font = '600 30px "DejaVu Sans", "Liberation Sans", sans-serif';
  ctx.save();
  ctx.font = font;
  const capH = 56;
  const gap = 10;
  const widths = labels.map((l) => Math.max(capH, ctx.measureText(l).width + 34));
  const inner = widths.reduce((x, y) => x + y, 0) + gap * (labels.length - 1);
  const padX = 14;
  const boxW = inner + padX * 2;
  const boxH = capH + 24;
  const pop = 0.92 + 0.08 * smooth(age / 0.2);
  ctx.globalAlpha = a;
  ctx.translate(W / 2, H - 96 + (1 - a) * 10);
  ctx.scale(pop, pop);
  ctx.shadowColor = 'rgba(0,0,0,0.35)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 6;
  roundRectPath(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 18);
  ctx.fillStyle = 'rgba(17,18,26,0.86)';
  ctx.fill();
  ctx.shadowColor = 'transparent';
  let x = -inner / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  labels.forEach((l, i) => {
    const w = widths[i];
    roundRectPath(ctx, x, -capH / 2 + 3, w, capH - 3, 10); // keycap base (depth)
    ctx.fillStyle = '#c9ccd6';
    ctx.fill();
    roundRectPath(ctx, x, -capH / 2, w, capH - 5, 10);
    ctx.fillStyle = '#f7f8fb';
    ctx.fill();
    ctx.fillStyle = '#15161d';
    ctx.fillText(l, x + w / 2, -2.5);
    x += w + gap;
  });
  ctx.restore();
}

export function ffmpegEncoder(style, out, threads) {
  const { fps } = style;
  const W = Math.round(style.width * (style.scale ?? 1));
  const H = Math.round(style.height * (style.scale ?? 1));
  // Run encoders at low priority: renders must not starve other work on a shared machine.
  const ff = spawn(
    'nice',
    // -filter_threads 1: the rgba->yuv420p conversion is cheap single-threaded (~10ms/frame) but burns ~2x the CPU
    // when sliced across threads; output is byte-identical and the encoder still outpaces compositing.
    ['-n', '10', 'ffmpeg', '-y', '-loglevel', 'error', '-filter_threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-',
      '-c:v', 'libx264', '-preset', style.preset, '-crf', String(style.crf), ...(style.tune ? ['-tune', style.tune] : []), '-pix_fmt', 'yuv420p', '-threads', String(threads), '-x264-params', 'rc-lookahead=20', out],
    { stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let err = '';
  ff.stderr.on('data', (d) => (err += d));
  const done = new Promise((res, rej) => ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exited ${code}: ${err}`)))));
  return {
    pid: ff.pid,
    async write(buf) {
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    },
    async end() {
      ff.stdin.end();
      await done;
    },
  };
}

function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => (c === 0 ? res() : rej(new Error(`${cmd} exited ${c}: ${err.slice(-800)}`))));
  });
}

/** Problems worth fixing before showing the video, phrased as actions. */
function qualityWarnings(rec, plan) {
  const w = [];
  const vp = rec.viewport;
  const stepOf = (e) => (e.step !== undefined ? `step ${e.step}` : 'a step');
  for (const e of rec.events) {
    if (!e.box || !['click', 'type', 'focus', 'hover'].includes(e.type)) continue;
    const b = e.box;
    if (b.x < -2 || b.y < -2 || b.x + b.width > vp.width + 2 || b.y + b.height > vp.height + 2) {
      w.push(`${stepOf(e)}: target is partly off-screen; scroll to it first or target a smaller element`);
    }
    if (e.type === 'focus' && b.width * b.height > vp.width * vp.height * 0.6) {
      w.push(`${stepOf(e)}: ${e.spotlight ? 'highlight' : 'focus'} target covers most of the page, so the effect is barely visible; target the specific card/panel`);
    }
  }
  if (rec.failure) w.push(`recording stopped at step ${rec.failure.stepIndex}: ${rec.failure.error}`);
  const ce = rec.diagnostics?.consoleErrors?.length ?? 0;
  if (ce) w.push(`${ce} browser console error(s) during recording (see recording.json diagnostics)`);
  w.push(...(plan.labelWarnings ?? []));
  if (plan.total > 120) w.push(`video is ${Math.round(plan.total)}s long; consider splitting it or removing steps`);
  return [...new Set(w)];
}

/** Number of idle cores, sampled over 300ms (load average lags too much to be useful). */
async function idleCpus() {
  const snap = () => os.cpus().map((c) => ({ idle: c.times.idle, total: Object.values(c.times).reduce((a, b) => a + b, 0) }));
  const a = snap();
  await new Promise((r) => setTimeout(r, 300));
  const b = snap();
  return b.reduce((sum, c, i) => sum + (c.idle - a[i].idle) / Math.max(1, c.total - a[i].total), 0);
}

// ---------- entry ----------

export async function render(dir, styleIn = {}, outPath) {
  const t0 = performance.now();
  // Refuse to pile onto a machine that is already stalling on memory (checked before loading anything).
  // Frame buffers grow with the pixel count; the fixed part (Skia, page frames, x264 setup) does not.
  const s = RESOLUTIONS[styleIn.resolution] ?? 1;
  const workerBytes = WORKER_BYTES * (0.5 + 0.5 * s * s);
  await waitForMemory({
    needBytes: workerBytes,
    maxPressure: MAX_PRESSURE,
    timeoutMs: PRESSURE_WAIT_MS,
    onWait: ({ pressure, headroom }) =>
      console.error(`[render] waiting for memory (PSI ${pressure.toFixed(1)}%, headroom ${Math.round(headroom / 1048576)}M)`),
  });
  const { style, rec, L } = await loadContext(dir, styleIn);
  const { width: W, height: H } = style;
  const out = path.resolve(outPath ?? path.join(dir, 'demo.mp4'));
  await fs.mkdir(path.dirname(out), { recursive: true });
  const root = scratchRoot();
  await fs.mkdir(root, { recursive: true });
  sweepStaleScratch(root);
  const work = await fs.mkdtemp(path.join(root, 'render-'));
  await fs.writeFile(path.join(work, 'owner.pid'), String(process.pid));
  const encoderPids = new Set();
  const live = new Set();
  // Synchronous teardown, safe to call twice: kill encoders, stop workers, drop scratch.
  const teardown = () => {
    for (const pid of encoderPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    encoderPids.clear();
    for (const w of live) w.terminate().catch(() => {});
    live.clear();
    fsSync.rmSync(work, { recursive: true, force: true });
  };
  const unhook = onTerminate(teardown);
  let watchdog;
  try {
    // Bake background + window shadow once into an oversized image (zoom never shows edges).
    const bgC = makeBackground(W * 2, H * 2, style.background);
    const bgPath = path.join(work, 'bg.png');
    if (!L.full) bgC.getContext('2d').drawImage(makeShadow(W, H, L, style.radius), W / 2, H / 2);
    await fs.writeFile(bgPath, bgC.toBuffer('image/png'));

    const plan = planFrames(rec, style, L);
    const n = plan.states.length;
    // Size the pool by the headroom left in our cgroup (MemoryHigh/Max of every ancestor slice),
    // not host free memory: the slice can be at its limit while the host still looks roomy.
    const memBudget = Math.max(1, Math.floor(memoryHeadroom() / workerBytes));
    const idleCores = Math.max(1, Math.floor(await idleCpus()));
    const wanted = style.workers ?? Math.min(MAX_WORKERS, idleCores);
    const workers = Math.max(1, Math.min(wanted, memBudget, Math.ceil(n / 60)));
    const per = Math.ceil(n / workers);
    const threads = Math.max(1, Math.floor(os.cpus().length / workers));

    let lastProgress = Date.now();
    let abort;
    const aborted = new Promise((_, rej) => (abort = rej));
    aborted.catch(() => {});
    watchdog = setInterval(() => {
      if (Date.now() - lastProgress > STALL_MS) {
        abort(new Error(`render stalled: no frames encoded for ${Math.round(STALL_MS / 1000)}s (machine overloaded?); aborted`));
      }
    }, 5000);
    watchdog.unref();

    const chunks = [];
    const jobs = [];
    for (let i = 0; i < workers; i++) {
      const states = plan.states.slice(i * per, (i + 1) * per);
      if (!states.length) break;
      const file = path.join(work, `chunk-${String(i).padStart(3, '0')}.mp4`);
      chunks.push(file);
      jobs.push(
        new Promise((res, rej) => {
          const w = new Worker(new URL('./render-worker.mjs', import.meta.url), {
            workerData: { dir, style, bgPath, states, out: file, threads },
          });
          live.add(w);
          let pid;
          w.on('message', (m) => {
            if (m.type === 'pid') encoderPids.add((pid = m.pid));
            else if (m.type === 'progress') lastProgress = Date.now();
            else if (m.type === 'done') {
              encoderPids.delete(pid);
              res(m);
            }
          });
          w.once('error', rej);
          w.once('exit', (c) => {
            live.delete(w);
            if (c !== 0) rej(new Error(`render worker exited ${c}`));
          });
        }),
      );
    }
    // First failure (or a stall) stops everything; otherwise the other workers keep encoding.
    await Promise.race([Promise.all(jobs), aborted]);
    clearInterval(watchdog);
    const list = path.join(work, 'list.txt');
    await fs.writeFile(list, chunks.map((c) => `file '${c}'`).join('\n'));
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);

    const capSpan = rec.frames.at(-1).t - rec.frames[0].t;
    return {
      output: out,
      duration: +plan.total.toFixed(1),
      recordedSeconds: +plan.sourceDuration.toFixed(1),
      beats: plan.beats,
      fastForwards: plan.fastForwards,
      trimmedSeconds: +plan.trimmed.toFixed(1),
      warnings: qualityWarnings(rec, plan),
      renderSeconds: +((performance.now() - t0) / 1000).toFixed(1),
    };
  } finally {
    clearInterval(watchdog);
    unhook();
    teardown();
  }
}

/** Identity of what a frame shows; equal keys mean the previous pixels can be reused. */
export function frameKey(A, st) {
  const { src, tOut } = st;
  const animating =
    tOut < 0.7 ||
    A.moves.some((m) => src >= m.t0 && src <= m.t1) ||
    A.clicks.some((c) => src >= c.t - 0.06 && src <= c.t + 0.6) ||
    A.chapters.some((c) => src >= c.t && src <= c.t + 2.3) ||
    (A.style.keys && A.keys.some((k) => src >= k.t && src <= k.t + 1.6)) ||
    A.spots.some((s) => (src >= s.t0 && src <= s.t0 + 0.4) || (src >= s.t1 - 0.05 && src <= s.t1 + 0.4));
  if (animating || st.lb?.anim) return null;
  const lastMove = A.moves.filter((m) => m.t1 <= src).length;
  const spot = A.spots.findIndex((s) => src > s.t0 && src < s.t1);
  const cs = A.style.cursor ? cursorState(A.T, A.rec, src, A.style) : { kind: '', alpha: 0 };
  const blurKey = A.style.motionBlur ? `${st.px.toFixed(2)}|${st.py.toFixed(2)}|${st.pz.toFixed(4)}` : '';
  return `${st.fi}|${st.x.toFixed(2)}|${st.y.toFixed(2)}|${st.z.toFixed(4)}|${blurKey}|${lastMove}|${spot}|${cs.kind}|${cs.alpha.toFixed(2)}|${st.lb ? st.lb.key : ''}`;
}
