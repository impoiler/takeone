// Still screenshots for docs, READMEs, changelogs and bug reports: open a page, run setup, then take one or more
// shots (viewport, full page, an element with padding, or a region), optionally with outlined/numbered callouts,
// hidden noise (cookie banners, avatars) and the same window frame + gradient background the videos use.
import { chromium } from 'playwright';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Session, settle, runStep, locate, locateAll, snapshot, validateSteps } from './recorder.mjs';
import { template } from './template.mjs';
import { roundRectPath, makeBackground, drawChrome, prettyUrl, BACKGROUNDS } from './renderer.mjs';
import { OUTPUT_DIR } from './demo.mjs';

const slug = (s) => (s || 'shot').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shot';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Problems with a screenshot request, found before a browser starts. */
export function validateScreenshot(req) {
  const p = [];
  if (!req.url) p.push('url is required');
  p.push(...validateSteps(req.setup, 'setup'));
  const shots = req.shots ?? [{}];
  if (shots.length > 20) p.push('at most 20 shots per call');
  const names = new Set();
  shots.forEach((s, i) => {
    p.push(...validateSteps(s.steps, `shots[${i}].steps`));
    const n = slug(s.name ?? `shot-${i + 1}`);
    if (names.has(n)) p.push(`shots[${i}]: duplicate name "${n}"`);
    names.add(n);
    if (s.fullPage && (s.target || s.clip)) p.push(`shots[${i}]: fullPage cannot be combined with target or clip`);
    if (s.target && s.clip) p.push(`shots[${i}]: use target or clip, not both`);
  });
  if (req.format && !['png', 'jpeg'].includes(req.format)) p.push('format must be png or jpeg');
  if (req.frame && !['none', 'window'].includes(req.frame)) p.push('frame must be none or window');
  if (req.background && req.background !== 'transparent' && !(req.background in BACKGROUNDS) && !/^#[0-9a-f]{3,8}$/i.test(req.background)) {
    p.push(`background must be one of ${Object.keys(BACKGROUNDS).join(', ')} or a #hex colour`);
  }
  return p;
}

/** Hides elements and draws outline / numbered callouts in the page itself, so they work with fullPage too. */
async function decorate(page, { hide = [], highlight = [], accent, numbered }) {
  const boxes = [];
  for (const [i, h] of highlight.entries()) {
    const t = h && typeof h === 'object' && 'target' in h && !('role' in h || 'selector' in h || 'text' in h) ? h : { target: h };
    const loc = locate(page, t.target);
    await loc.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error(`highlight ${i}: element not visible: ${JSON.stringify(t.target)}`);
    });
    const info = await loc.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height, radius: parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 };
    });
    boxes.push({ ...info, label: t.badge ?? (numbered ? String(i + 1) : null) });
  }
  const hideSel = [];
  for (const h of hide) {
    if (typeof h === 'string') hideSel.push(h);
    else {
      // Non-CSS targets: tag every match so one CSS rule can hide them.
      await locateAll(page, h).evaluateAll((els) => els.forEach((el) => el.setAttribute('data-takeone-hide', '')));
    }
  }
  hideSel.push('[data-takeone-hide]');
  await page.evaluate(
    ({ boxes, hideSel, accent }) => {
      const style = document.createElement('style');
      style.id = '__takeone_shot_style';
      style.textContent = `${hideSel.join(',')}{visibility:hidden!important}`;
      document.head.appendChild(style);
      const layer = document.createElement('div');
      layer.id = '__takeone_shot_layer';
      layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
      for (const b of boxes) {
        const pad = 4;
        const o = document.createElement('div');
        o.style.cssText = `position:absolute;left:${b.x - pad}px;top:${b.y - pad}px;width:${b.w + pad * 2}px;height:${b.h + pad * 2}px;` +
          `border:2.5px solid ${accent};border-radius:${b.radius + pad}px;box-shadow:0 0 0 4px ${accent}33;box-sizing:border-box`;
        layer.appendChild(o);
        if (b.label) {
          const n = document.createElement('div');
          const wide = b.label.length > 2;
          n.textContent = b.label;
          n.style.cssText = `position:absolute;left:${Math.max(2, b.x - pad - 12)}px;top:${Math.max(2, b.y - pad - 12)}px;` +
            `min-width:24px;height:24px;padding:0 ${wide ? 8 : 0}px;border-radius:12px;background:${accent};color:#fff;` +
            'font:600 13px/24px -apple-system,"Segoe UI",Inter,Roboto,sans-serif;text-align:center;box-sizing:border-box;' +
            'box-shadow:0 2px 6px rgba(0,0,0,.25);white-space:nowrap';
          layer.appendChild(n);
        }
      }
      document.body.appendChild(layer);
    },
    { boxes, hideSel, accent },
  );
  return boxes;
}

async function undecorate(page) {
  await page
    .evaluate(() => {
      document.getElementById('__takeone_shot_style')?.remove();
      document.getElementById('__takeone_shot_layer')?.remove();
      document.querySelectorAll('[data-takeone-hide]').forEach((el) => el.removeAttribute('data-takeone-hide'));
    })
    .catch(() => {});
}

/** Waits until fonts, images and animations have settled so the still is not caught mid-transition. */
async function quiet(page, ms) {
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page
    .evaluate(() =>
      Promise.all([...document.images].filter((i) => !i.complete).map((i) => new Promise((r) => { i.onload = i.onerror = r; setTimeout(r, 3000); }))),
    )
    .catch(() => {});
  await page.waitForTimeout(ms);
}

/** Region (page coordinates) around an element, padded and clamped to the document. */
async function elementClip(page, target, padding) {
  const loc = locate(page, target);
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  return loc.evaluate((el, pad) => {
    const r = el.getBoundingClientRect();
    const d = document.documentElement;
    const W = Math.max(d.scrollWidth, innerWidth);
    const H = Math.max(d.scrollHeight, innerHeight);
    const x = Math.max(0, r.left + scrollX - pad);
    const y = Math.max(0, r.top + scrollY - pad);
    return { x, y, width: Math.min(W, r.right + scrollX + pad) - x, height: Math.min(H, r.bottom + scrollY + pad) - y };
  }, padding);
}

/** Puts a screenshot in a browser window on the video's gradient background. */
async function frameWindow(buf, { scale, background, url, padding, format, quality }) {
  const img = await loadImage(buf);
  const s = scale; // drawChrome works in CSS px; draw at device scale
  const chromeH = 40;
  const radius = 12;
  const pad = Math.round((padding ?? 64) * s);
  const W = img.width + pad * 2;
  const H = img.height + Math.round(chromeH * s) + pad * 2;
  const c = createCanvas(W, H);
  const ctx = c.getContext('2d');
  if (background !== 'transparent') ctx.drawImage(makeBackground(W, H, background ?? 'aurora'), 0, 0);
  ctx.scale(s, s);
  const win = { x: pad / s, y: pad / s, w: img.width / s, h: img.height / s + chromeH };
  const L = { win, chromeH };
  ctx.save();
  ctx.shadowColor = 'rgba(8,10,30,0.40)';
  ctx.shadowBlur = 48 * s;
  ctx.shadowOffsetY = 18 * s;
  roundRectPath(ctx, win.x, win.y, win.w, win.h, radius);
  ctx.fillStyle = '#fff';
  ctx.fill();
  ctx.restore();
  drawChrome(ctx, L, radius, url);
  ctx.save();
  roundRectPath(ctx, win.x, win.y + chromeH, win.w, win.h - chromeH, [0, 0, radius, radius]);
  ctx.clip();
  ctx.drawImage(img, win.x, win.y + chromeH, win.w, win.h - chromeH);
  ctx.restore();
  return format === 'jpeg' ? c.encode('jpeg', quality ?? 90) : c.encode('png');
}

/** Small copies of the shots for the agent to look at (full-size files stay on disk). */
export async function previewImage(buf, maxW = 960, maxH = 1400) {
  const img = await loadImage(buf);
  const k = Math.min(1, maxW / img.width, maxH / img.height);
  const c = createCanvas(Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.encode('jpeg', 80);
}

/**
 * req: { url, setup?, shots?: [{ name?, steps?, target?, padding?, fullPage?, clip?, hide?, highlight?, numbered?, wait? }],
 *        storageState?, colorScheme?, width?, height?, scale?, format?, quality?, frame?, background?, displayUrl?,
 *        hide?, accent?, outputDir?, hideScrollbars?, vars? }
 * Returns { dir, shots: [{ name, path, width, height, url }] } or throws with the page outline on a failing step.
 */
export async function screenshot(req) {
  const problems = validateScreenshot(req);
  if (problems.length) throw Object.assign(new Error(`Request rejected:\n- ${problems.join('\n- ')}`), { validation: true });
  const width = Math.round(clamp(req.width ?? 1440, 320, 3840));
  const height = Math.round(clamp(req.height ?? 900, 240, 2400));
  const scale = clamp(req.scale ?? 2, 1, 3);
  const format = req.format ?? 'png';
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const frame = req.frame ?? 'none';
  const dir = req.outputDir
    ? path.resolve(req.outputDir)
    : path.join(OUTPUT_DIR, 'screenshots', `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${slug(req.name ?? safeHost(req.url))}`);
  await fs.mkdir(dir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const out = [];
  let stepWhere = 'opening url';
  let page;
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: scale,
      colorScheme: req.colorScheme ?? 'light',
      storageState: req.storageState,
      ignoreHTTPSErrors: true,
      reducedMotion: 'reduce',
    });
    page = await context.newPage();
    if (req.hideScrollbars !== false) {
      await page.addInitScript(() => {
        const add = () => {
          const st = document.createElement('style');
          st.textContent = '::-webkit-scrollbar{display:none!important} *{scrollbar-width:none!important}';
          (document.head || document.documentElement).appendChild(st);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add);
        else add();
      });
    }
    const s = new Session(page, { width, height }, 'qa');
    const opts = { baseUrl: req.url, stepTimeout: req.stepTimeout ?? 15000, fixtures: req.fixtures ?? process.env.TAKEONE_QA_FIXTURES, vars: {} };
    const tctx = { runId: new Date().toISOString().replace(/\D/g, '').slice(0, 14), baseUrl: req.url, fixtures: opts.fixtures, vars: { ...(req.vars ?? {}), ...opts.vars } };
    opts.vars = tctx.vars;
    const run = async (steps, where) => {
      for (const [i, step] of (steps ?? []).entries()) {
        stepWhere = `${where}[${i}] (${step.action})`;
        await runStep(s, template(step, tctx), { ...opts, index: `${where}.${i}` });
      }
    };

    await page.goto(req.url, { waitUntil: 'domcontentloaded', timeout: Math.max(opts.stepTimeout, 30000) });
    await settle(page, opts.stepTimeout, { quick: true });
    await run(req.setup, 'setup');

    for (const [i, shot] of (req.shots?.length ? req.shots : [{}]).entries()) {
      await run(shot.steps, `shots[${i}].steps`);
      stepWhere = `shots[${i}]`;
      await settle(page, opts.stepTimeout, { quick: true });
      if (shot.scrollTo === 'top' || (shot.fullPage && shot.scrollTo !== 'keep')) await page.evaluate(() => scrollTo(0, 0));
      await quiet(page, shot.wait ?? req.wait ?? 300);
      const highlight = shot.highlight ? (Array.isArray(shot.highlight) ? shot.highlight : [shot.highlight]) : [];
      await decorate(page, {
        hide: [...(req.hide ?? []), ...(shot.hide ?? [])],
        highlight,
        accent: shot.accent ?? req.accent ?? '#e5484d',
        numbered: shot.numbered ?? (highlight.length > 1),
      });
      let buf;
      try {
        const common = { type: format, ...(format === 'jpeg' ? { quality: req.quality ?? 90 } : {}), animations: 'disabled', caret: 'hide', scale: 'device' };
        if (shot.target) {
          const clip = await elementClip(page, shot.target, shot.padding ?? 16);
          buf = await page.screenshot({ ...common, clip, fullPage: true });
        } else if (shot.clip) {
          buf = await page.screenshot({ ...common, clip: shot.clip, fullPage: true });
        } else {
          buf = await page.screenshot({ ...common, fullPage: !!shot.fullPage });
        }
      } finally {
        await undecorate(page);
      }
      const shotFrame = shot.frame ?? frame;
      if (shotFrame === 'window') {
        buf = await frameWindow(buf, {
          scale,
          background: req.background,
          url: req.displayUrl ?? prettyUrl(page.url(), {}),
          padding: req.framePadding,
          format,
          quality: req.quality,
        });
      }
      const name = slug(shot.name ?? `shot-${i + 1}`);
      const file = path.join(dir, `${name}.${ext}`);
      await fs.writeFile(file, buf);
      const img = await loadImage(buf);
      out.push({ name, path: file, width: img.width, height: img.height, url: page.url(), buf });
    }
    await context.close();
  } catch (e) {
    if (e.validation) throw e;
    const snap = page ? await snapshot(page).catch(() => '') : '';
    throw Object.assign(new Error(`${stepWhere} failed: ${e.message.split('\n')[0]}${page ? `\nPage URL: ${page.url()}` : ''}${snap ? `\nPage outline:\n${snap}` : ''}`), {
      saved: out.map(({ buf, ...r }) => r),
    });
  } finally {
    await browser.close();
  }
  return { dir, shots: out };
}

function safeHost(u) {
  try {
    const p = new URL(u);
    return p.protocol === 'file:' ? path.basename(p.pathname, path.extname(p.pathname)) : p.host;
  } catch {
    return 'shot';
  }
}
