// Numbered step labels ("1  Add the server to your MCP config") for tutorial-style videos.
// A pill pops in as a badge, unfurls to fit the text, morphs between steps (the number rolls up, the text
// crossfades upward, the width springs to the new text) and collapses back into the badge at the end.
// The motion is simulated once per output frame in planFrames (springs in output time, so trims and
// fast-forwards never make it jump); workers only draw the resulting per-frame state.
import { createCanvas } from '@napi-rs/canvas';
import { scaledCanvas } from './scale.mjs';

export const LABEL_DEFAULTS = {
  position: 'bottom-left', // bottom-left | bottom-center | bottom-right | top-left | top-center | top-right
  numbered: true, // badge with 1, 2, 3... (a step's labelNumber overrides)
  accent: '#5fd3a0', // badge colour
  theme: 'dark', // dark | light | auto (picks dark or light from the video under the label)
  colors: null, // {background, border, text, number, shadow}: CSS colours overriding the theme
  hold: false, // false = a label stays until the next one (or the end); N = hide it after N seconds
  size: 1, // scale
  text: null, // {"<step #>": "text"} adds/replaces labels at render time ("" removes one); # as in beats
};
export const LABEL_POSITIONS = ['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right'];
// Pill colours per theme; colors.* override single entries. number: null = picked from the accent's brightness.
export const LABEL_THEMES = {
  dark: { background: 'rgba(13,14,22,0.9)', border: 'rgba(255,255,255,0.13)', text: '#f3f4f7', number: null, shadow: 'rgba(0,0,0,0.45)' },
  light: { background: 'rgba(255,255,255,0.95)', border: 'rgba(15,18,30,0.10)', text: '#14161f', number: null, shadow: 'rgba(15,20,45,0.22)' },
};
const COLOR_RE = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%+-]+\)|[a-z]{3,20})$/i;
export const isColor = (c) => typeof c === 'string' && COLOR_RE.test(c.trim());
const FONT = '"Liberation Sans", "DejaVu Sans", sans-serif';

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const easeOut = (x) => 1 - Math.pow(1 - clamp(x), 3);
const r = (v, k = 1000) => Math.round(v * k) / k;

/** Normalised label style, or false when labels are off. */
export function labelStyle(v) {
  if (v === false) return false;
  const o = { ...LABEL_DEFAULTS, ...(v && typeof v === 'object' ? v : {}) };
  if (!LABEL_POSITIONS.includes(o.position)) o.position = LABEL_DEFAULTS.position;
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(o.accent)) o.accent = LABEL_DEFAULTS.accent;
  o.size = clamp(Number(o.size) || 1, 0.5, 2);
  o.hold = Number(o.hold) > 0 ? Number(o.hold) : false;
  if (!['dark', 'light', 'auto'].includes(o.theme)) o.theme = 'dark';
  const colors = {};
  for (const k of Object.keys(LABEL_THEMES.dark)) if (isColor(o.colors?.[k])) colors[k] = o.colors[k].trim();
  o.colors = colors;
  return o;
}

/** Problems with labels style input (reported before recording/rendering, instead of silently ignored). */
export function labelProblems(v) {
  if (v === undefined || v === false || v === null) return [];
  if (typeof v !== 'object') return ['style.labels must be an object or false'];
  const p = [];
  if (v.position !== undefined && !LABEL_POSITIONS.includes(v.position)) p.push(`style.labels.position must be one of ${LABEL_POSITIONS.join(', ')}`);
  if (v.theme !== undefined && !['dark', 'light', 'auto'].includes(v.theme)) p.push('style.labels.theme must be dark, light or auto');
  if (v.accent !== undefined && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.accent)) p.push('style.labels.accent must be #rgb or #rrggbb');
  for (const [k, c] of Object.entries(v.colors ?? {})) {
    if (!(k in LABEL_THEMES.dark)) p.push(`style.labels.colors.${k}: unknown (use ${Object.keys(LABEL_THEMES.dark).join(', ')})`);
    else if (!isColor(c)) p.push(`style.labels.colors.${k}: "${c}" is not a colour (#hex, rgb(a), hsl(a) or a name)`);
  }
  return p;
}

/** Final colours for drawing: theme (auto resolved from the video) + overrides. */
function palette(ls) {
  const theme = ls.theme === 'auto' ? ls.autoTheme ?? 'dark' : ls.theme;
  return { ...LABEL_THEMES[theme], ...ls.colors };
}

/**
 * theme:auto: mean brightness of the captured page where the label sits (a few frames across the video).
 * Bright page -> dark pill, dark page -> light pill. Returns 'dark' | 'light'.
 */
export async function autoTheme(rec, ls, readFrame) {
  const [vert, horiz] = ls.position.split('-');
  const fx = horiz === 'left' ? [0, 0.45] : horiz === 'right' ? [0.55, 1] : [0.3, 0.7];
  const fy = vert === 'top' ? [0.02, 0.2] : [0.8, 0.98];
  const picks = [0.15, 0.35, 0.55, 0.75, 0.95].map((q) => rec.frames[Math.min(rec.frames.length - 1, Math.floor(q * rec.frames.length))]);
  let sum = 0;
  let n = 0;
  for (const f of picks) {
    const img = await readFrame(f.file).catch(() => null);
    if (!img) continue;
    const c = createCanvas(64, 36);
    const g = c.getContext('2d');
    g.drawImage(img, fx[0] * img.width, fy[0] * img.height, (fx[1] - fx[0]) * img.width, (fy[1] - fy[0]) * img.height, 0, 0, 64, 36);
    const d = g.getImageData(0, 0, 64, 36).data;
    for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    n += d.length / 4;
  }
  return n && sum / n < 110 ? 'light' : 'dark';
}

/** Label text for a step event: the render-time override (labels.text) wins over the recorded one. */
export function stepCaption(e, ls) {
  const o = ls.text?.[String(e.index)];
  const t = o !== undefined && o !== null ? o : e.caption;
  return typeof t === 'string' ? t.trim() : '';
}

/** Pill geometry in output pixels, proportional to the frame width. */
function geometry(W, H, ls) {
  const u = (W / 100) * 0.62 * ls.size; // pill ~65px tall in a 1920x1080 video
  const h = 5.4 * u;
  const badge = ls.numbered ? 3.9 * u : 0;
  const pad = 0.75 * u;
  return {
    u, h, badge, pad,
    textX: ls.numbered ? 5.8 * u : 2.4 * u, // text start, from the pill's left edge
    tail: 2.6 * u, // space after the text (holds the soft fade edge)
    fade: 2.4 * u,
    collapsed: h, // collapsed = a circle around the badge
    fontPx: 2.5 * u,
    numPx: 2.05 * u,
    marginX: 5 * u,
    marginY: 5.5 * u,
    maxW: W - 10 * u,
  };
}

const measurer = () => createCanvas(4, 4).getContext('2d');

/**
 * Adds st.lb (label state) to every output frame and returns warnings. `at` maps source time to video time.
 * State: { w, s, lines: [[text, opacity, yUnits, blurUnits, fontScale]], nums: [[n, opacity, yUnits, blurUnits]],
 *          ring: 0-1 progress or -1, anim, key }
 */
export function labelTrack(rec, style, at, states, total) {
  const ls = style.labels;
  const fps = style.fps;
  const G = geometry(style.width, style.height, ls);
  const m = measurer();
  m.font = `${G.fontPx}px ${FONT}`;
  const warnings = [];

  // Labeled steps in video time, numbered in order.
  let n = 0;
  const shows = [];
  for (const e of rec.events.filter((x) => x.type === 'step').sort((a, b) => a.t0 - b.t0)) {
    const text = stepCaption(e, ls);
    if (!text) continue;
    n = Number.isFinite(e.labelNumber) ? e.labelNumber : n + 1;
    const tw = m.measureText(text).width;
    const room = G.maxW - G.textX - G.tail;
    const k = tw > room ? room / tw : 1; // shrink very long labels to fit the frame
    shows.push({ step: e.index, text, num: n, tIn: at(e.t0), k, w: G.textX + tw * k + G.tail });
  }
  if (!shows.length) return warnings;

  // Turn shows into enter / morph / exit cues.
  const exitAt = total - 1.0;
  const cues = [];
  shows.forEach((sh, i) => {
    const next = shows[i + 1];
    let end = next ? next.tIn : Math.max(exitAt, sh.tIn + 1.2);
    if (ls.hold) end = Math.min(end, sh.tIn + ls.hold);
    sh.end = end;
    const prev = shows[i - 1];
    const joined = prev && sh.tIn - prev.end < 0.05;
    cues.push({ t: sh.tIn, kind: joined ? 'morph' : 'enter', sh });
    if (!next || next.tIn - end >= 0.05) if (end < total - 0.3) cues.push({ t: end, kind: 'exit' });
    const shown = Math.min(end, total) - sh.tIn;
    if (shown < 1.2) warnings.push(`step #${sh.step}: label "${sh.text.slice(0, 40)}" is on screen only ${shown.toFixed(1)}s; add a hover/focus hold or a pause to that step so it can be read`);
    if (sh.k < 1) warnings.push(`step #${sh.step}: label is too long for the frame and was shrunk; shorten it`);
  });

  // Damped springs (same constants as the approved demo): width near-critical, scale with a soft overshoot.
  const spring = (k, c) => ({ x: 0, v: 0, t: 0, k, c });
  const stepSpring = (sp, dt) => {
    for (let i = 0; i < 4; i++) {
      const h = dt / 4;
      sp.v += (-sp.k * (sp.x - sp.t) - sp.c * sp.v) * h;
      sp.x += sp.v * h;
    }
    const settled = Math.abs(sp.x - sp.t) < 0.002 * Math.max(1, Math.abs(sp.t)) && Math.abs(sp.v) < 0.01 * Math.max(1, Math.abs(sp.t));
    if (settled) Object.assign(sp, { x: sp.t, v: 0 });
    return !settled;
  };
  const Wd = spring(150, 23.5);
  const S = spring(260, 19);
  let lines = []; // {text, k, t0, t1}
  let nums = []; // {n, t0 (null = no roll), t1}
  let ring = null;
  let visible = false;
  const pending = []; // delayed actions {t, fn}
  let ci = 0;
  const dt = 1 / fps;

  for (const st of states) {
    const t = st.tOut;
    while (ci < cues.length && cues[ci].t <= t) {
      const c = cues[ci++];
      if (c.kind === 'enter') {
        lines = [];
        nums = [{ n: c.sh.num, t0: null, t1: null }];
        Object.assign(Wd, { x: G.collapsed, t: G.collapsed, v: 0 });
        Object.assign(S, { x: visible ? S.x : 0, t: 1, v: visible ? S.v : 0 });
        visible = true;
        const sh = c.sh;
        pending.push({ t: c.t + 0.12, fn: () => (Wd.t = sh.w) });
        lines.push({ text: sh.text, k: sh.k, t0: c.t + 0.2, t1: null });
      } else if (c.kind === 'morph') {
        for (const l of lines) l.t1 ??= c.t;
        for (const x of nums) x.t1 ??= c.t;
        lines.push({ text: c.sh.text, k: c.sh.k, t0: c.t + 0.1, t1: null });
        nums.push({ n: c.sh.num, t0: c.t, t1: null });
        ring = c.t;
        Wd.t = c.sh.w;
        S.t = 1;
      } else {
        for (const l of lines) l.t1 ??= c.t - 0.02;
        Wd.t = G.collapsed;
        pending.push({ t: c.t + 0.42, fn: () => (S.t = 0) });
      }
    }
    for (let i = pending.length - 1; i >= 0; i--) if (pending[i].t <= t) pending.splice(i, 1)[0].fn();
    if (!visible) continue;
    let anim = stepSpring(Wd, dt) | stepSpring(S, dt);
    if (S.t === 0 && S.x <= 0.001) {
      visible = false;
      lines = [];
      nums = [];
      continue;
    }

    const outLines = [];
    for (const l of lines) {
      if (t < l.t0) {
        anim = true;
        continue;
      }
      let o = 1, y = 0, b = 0;
      const a = easeOut((t - l.t0) / 0.5);
      if (a < 1) anim = true;
      o = a;
      y = (1 - a) * 0.42 * G.h;
      b = (1 - a) * 0.7;
      if (l.t1 !== null && t >= l.t1) {
        const x = easeOut((t - l.t1) / 0.3);
        anim = true;
        o *= 1 - clamp(x * 1.4);
        y -= x * 0.38 * G.h;
        b += x * 0.7;
      }
      if (o > 0.002) outLines.push([l.text, r(o), r(y / G.u), r(b), l.k]);
    }
    lines = lines.filter((l) => l.t1 === null || t - l.t1 < 0.4);

    const outNums = [];
    for (const x of nums) {
      let o = 1, y = 0, b = 0;
      if (x.t0 !== null) {
        const a = easeOut((t - x.t0) / 0.45);
        if (a < 1) anim = true;
        y = (1 - a) * 0.95 * G.badge;
        o = clamp(a * 2.2);
        b = (1 - a) * 0.28;
      }
      if (x.t1 !== null) {
        const a = easeOut((t - x.t1) / 0.45);
        if (a < 1) anim = true;
        y -= a * 0.95 * G.badge;
        o *= 1 - clamp(a * 1.2);
        b += a * 0.28;
      }
      if (o > 0.002) outNums.push([x.n, r(o), r(y / G.u), r(b)]);
    }
    nums = nums.filter((x) => x.t1 === null || t - x.t1 < 0.6);

    const ra = ring === null ? -1 : (t - ring) / 0.7;
    if (ra >= 0 && ra < 1) anim = true;
    const w = r(Math.max(G.collapsed, Wd.x), 100);
    const s = r(Math.max(0, S.x), 10000);
    st.lb = {
      w, s, lines: outLines, nums: outNums, ring: ra >= 0 && ra < 1 ? r(ra) : -1, exiting: S.t === 0, anim: !!anim,
      key: `${w}|${s}|${outLines.map((l) => l.join(',')).join(';')}|${outNums.map((x) => x.join(',')).join(';')}`,
    };
  }
  return warnings;
}

function hexRgb(hex) {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

function pill(ctx, x, y, w, h) {
  const rr = Math.min(h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Draws one frame's label state (screen space). */
export function drawLabel(ctx, A, lb) {
  const { width: W, height: H } = A.style;
  const ls = A.style.labels;
  const G = geometry(W, H, ls);
  const [vert, horiz] = ls.position.split('-');
  const w = lb.w;
  const x = horiz === 'left' ? G.marginX : horiz === 'right' ? W - G.marginX - w : (W - w) / 2;
  const y = vert === 'top' ? G.marginY * 0.9 : H - G.marginY - G.h;
  // Pop/collapse pivots on the badge centre.
  const ox = x + G.h / 2;
  const oy = y + G.h / 2;
  const s = lb.s;
  if (s <= 0.001) return;
  const [ar, ag, ab] = hexRgb(ls.accent);
  const light = 0.299 * ar + 0.587 * ag + 0.114 * ab > 150;
  const P = palette(ls);

  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(s, s);
  ctx.translate(-ox, -oy);
  ctx.globalAlpha = clamp(s * 1.6);
  const exitBlur = lb.exiting && s < 1 ? (1 - s) * 0.84 * G.u : 0;
  const blur = (px) => (px > 0.15 ? `blur(${px.toFixed(2)}px)` : 'none');
  ctx.filter = blur(exitBlur);

  // Body + shadows.
  ctx.save();
  ctx.shadowColor = P.shadow;
  ctx.shadowBlur = 3.5 * G.u;
  ctx.shadowOffsetY = 1.4 * G.u;
  pill(ctx, x, y, w, G.h);
  ctx.fillStyle = P.background;
  ctx.fill();
  ctx.restore();
  pill(ctx, x + 0.5, y + 0.5, w - 1, G.h - 1);
  ctx.lineWidth = Math.max(1, 0.1 * G.u);
  ctx.strokeStyle = P.border;
  ctx.stroke();

  // Text, clipped to the pill with a soft right edge (drawn on a scratch layer, then faded).
  if (lb.lines.length) {
    const lw = Math.ceil(Math.max(1, w - G.textX));
    const lh = Math.ceil(G.h);
    if (!A.labelLayer || A.labelLayer.w < lw || A.labelLayer.h < lh) A.labelLayer = scaledCanvas(Math.max(lw, 64), lh, A.style.scale ?? 1);
    const L = A.labelLayer.ctx;
    const ls2 = A.style.scale ?? 1;
    L.setTransform(1, 0, 0, 1, 0, 0);
    L.clearRect(0, 0, A.labelLayer.w, A.labelLayer.h);
    L.globalCompositeOperation = 'source-over';
    L.textBaseline = 'middle';
    L.textAlign = 'left';
    for (const [text, o, yU, bU, k] of lb.lines) {
      L.globalAlpha = o;
      L.filter = blur(bU * G.u);
      L.font = `${G.fontPx * k}px ${FONT}`;
      L.fillStyle = P.text;
      L.fillText(text, 0, lh / 2 + yU * G.u);
    }
    L.filter = 'none';
    L.globalAlpha = 1;
    L.globalCompositeOperation = 'destination-in';
    const g = L.createLinearGradient(0, 0, lw, 0);
    g.addColorStop(0, '#000');
    g.addColorStop(clamp((lw - G.fade) / lw), '#000');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    L.fillStyle = g;
    L.fillRect(0, 0, lw, lh);
    L.globalCompositeOperation = 'source-over';
    ctx.save();
    pill(ctx, x, y, w, G.h);
    ctx.clip();
    ctx.drawImage(A.labelLayer.canvas, 0, 0, lw * ls2, lh * ls2, x + G.textX, y, lw, lh);
    ctx.restore();
  }

  if (ls.numbered) {
    const bx = x + G.pad;
    const by = y + G.pad;
    const rad = G.badge / 2;
    const cx = bx + rad;
    const cy = by + rad;
    if (lb.ring >= 0) {
      const e = easeOut(lb.ring);
      ctx.save();
      pill(ctx, x, y, w, G.h);
      ctx.clip();
      ctx.beginPath();
      ctx.arc(cx, cy, rad + lb.ring * 1.3 * G.u, 0, Math.PI * 2);
      ctx.arc(cx, cy, rad, 0, Math.PI * 2, true);
      ctx.fillStyle = `rgba(${ar},${ag},${ab},${(0.45 * (1 - e)).toFixed(3)})`;
      ctx.fill('evenodd');
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = ls.accent;
    ctx.fill();
    // Subtle inner bottom shade.
    ctx.save();
    ctx.clip();
    ctx.beginPath();
    ctx.arc(cx, cy - 0.25 * G.u, rad, 0, Math.PI * 2);
    ctx.arc(cx, cy, rad + 1, 0, Math.PI * 2, true);
    ctx.fillStyle = 'rgba(0,0,0,0.12)';
    ctx.fill('evenodd');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `bold ${G.numPx}px ${FONT}`;
    for (const [num, o, yU, bU] of lb.nums) {
      ctx.globalAlpha = clamp(s * 1.6) * o;
      ctx.filter = blur(bU * G.u + exitBlur);
      ctx.fillStyle = P.number ?? (light ? 'rgba(8,24,17,0.92)' : '#ffffff');
      ctx.fillText(String(num), cx, cy + yU * G.u + 0.06 * G.u);
    }
    ctx.restore();
  }
  ctx.restore();
}
