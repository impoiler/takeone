// Records a demo plan: drives Chromium with Playwright, captures frames through the
// CDP screencast (crisp, device-pixel-ratio aware, timestamped), and writes a
// timeline of every cursor move, click, keystroke and scroll so the renderer can
// add zoom, cursor and effects afterwards without re-recording.
import { labelProblems } from './labels.mjs';
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const now = () => Date.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
import { pointOnMove } from './motion.mjs';
import { template } from './template.mjs';
export { pointOnMove };

/** Viewport is always 16:9 so the video is full-bleed; only the width is configurable. */
export function viewport16x9(plan = {}) {
  const width = Math.round(Math.min(2560, Math.max(960, plan.viewportWidth ?? plan.viewport?.width ?? 1600)));
  return { width, height: Math.round((width * 9) / 16) };
}

/** All elements matching a plan target (for counts); locate() narrows it to one. */
export function locateAll(page, target) {
  if (typeof target === 'string') return page.locator(target);
  if (!target || typeof target !== 'object') throw new Error(`Invalid target: ${JSON.stringify(target)}`);
  const exact = target.exact ?? false;
  // selector + role/label/placeholder/testId/text means "inside selector"; selector alone is the element.
  const refined = target.role || target.label || target.placeholder || target.testId || target.text;
  const root = target.selector && refined ? page.locator(target.selector).first() : page;
  let loc;
  if (target.selector && !refined) loc = page.locator(target.selector);
  else if (target.role) loc = root.getByRole(target.role, target.name ? { name: target.name, exact } : {});
  else if (target.label) loc = root.getByLabel(target.label, { exact });
  else if (target.placeholder) loc = root.getByPlaceholder(target.placeholder, { exact });
  else if (target.testId) loc = root.getByTestId(target.testId);
  else if (target.text) loc = root.getByText(target.text, { exact });
  else throw new Error(`Target needs one of selector/role/label/placeholder/testId/text: ${JSON.stringify(target)}`);
  return loc;
}

/** Turns a plan target into a Playwright locator for one element. */
export function locate(page, target) {
  const loc = locateAll(page, target);
  if (typeof target === 'object' && target?.nth !== undefined) return loc.nth(target.nth);
  return loc.first();
}

/**
 * One browser page driven by plan steps. mode 'record' animates the cursor and paces actions for the video;
 * mode 'qa' (tests and inspection) acts as fast as Playwright allows, with no animation or holds.
 */
export class Session {
  constructor(page, viewport, mode = 'record') {
    this.page = page;
    this.viewport = viewport;
    this.qa = mode === 'qa';
    this.cursor = { x: viewport.width / 2, y: viewport.height / 2 };
    this.events = [];
  }

  log(ev) {
    this.events.push(ev);
  }

  /** Pacing pause: real in recordings, skipped in qa mode. */
  pace(ms) {
    return this.qa ? undefined : sleep(ms);
  }

  async moveTo(x, y, { speed = 1 } = {}) {
    const from = { ...this.cursor };
    const to = { x, y };
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (dist < 2) return;
    if (this.qa) {
      // Tests and inspection: no need to animate.
      await this.page.mouse.move(to.x, to.y);
      this.cursor = to;
      return;
    }
    // Duration grows with distance but stays in a comfortable range.
    const duration = Math.min(0.8, Math.max(0.3, 0.22 + dist / 2200)) / speed; // brisk: long trips stay under 0.8s
    // Slight arc: control point offset perpendicular to the path.
    const nx = -(to.y - from.y) / dist;
    const ny = (to.x - from.x) / dist;
    const bend = Math.min(80, dist * 0.12) * (from.x < to.x ? 1 : -1);
    const ctrl = { x: (from.x + to.x) / 2 + nx * bend, y: (from.y + to.y) / 2 + ny * bend };
    const move = { type: 'move', from, to, ctrl, t0: now(), t1: 0 };
    const start = move.t0;
    for (;;) {
      const p = (now() - start) / duration;
      if (p >= 1) break;
      const pt = pointOnMove(move, p);
      await this.page.mouse.move(pt.x, pt.y);
      await sleep(14);
    }
    await this.page.mouse.move(to.x, to.y);
    move.t1 = now();
    this.cursor = to;
    this.log(move);
  }

  /** Waits for the element, smooth-scrolls it into view if needed, returns its box. */
  async reveal(loc, timeout) {
    await loc.waitFor({ state: 'visible', timeout });
    let box = await loc.boundingBox();
    const vp = this.viewport;
    const inView = box && box.y >= 0 && box.y + box.height <= vp.height && box.x >= 0 && box.x + box.width <= vp.width;
    if (!inView) {
      const t0 = now();
      await loc.evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }));
      await this.waitStable(loc);
      this.log({ type: 'scroll', t0, t1: now() });
      box = await loc.boundingBox();
    }
    if (!box) throw new Error('Element has no bounding box');
    return box;
  }

  async waitStable(loc) {
    let prev = null;
    for (let i = 0; i < 40; i++) {
      await sleep(60);
      const b = await loc.boundingBox();
      if (b && prev && Math.abs(b.x - prev.x) < 0.5 && Math.abs(b.y - prev.y) < 0.5) return;
      prev = b;
    }
  }
}

/**
 * Settles the page: network quiet (best effort) and no visible loading indicators.
 */
export async function settle(page, timeout = 10000, { quick = false } = {}) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: Math.min(timeout, quick ? 1500 : 4000) }).catch(() => {});
  await page
    .waitForFunction(
      () => {
        const sel = '[aria-busy="true"], .skeleton, [class*="skeleton"], [class*="spinner"], [role="progressbar"]';
        return ![...document.querySelectorAll(sel)].some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        });
      },
      null,
      { timeout: quick ? Math.min(timeout, 5000) : timeout },
    )
    .catch(() => {});
}

/** What the real cursor would look like over the point: hand on clickable things, I-beam on text fields. */
async function cursorKind(page, x, y) {
  return page
    .evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return 'arrow';
        const c = getComputedStyle(el).cursor;
        const field = el.closest('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea, [contenteditable=""], [contenteditable=true], [role=textbox], [role=searchbox], [role=combobox]');
        if (c === 'text' || field) return 'text';
        const clickable = el.closest('a[href], button, summary, label, select, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=switch], [role=radio], [onclick]');
        return c === 'pointer' || clickable ? 'pointer' : 'arrow';
      },
      [x, y],
    )
    .catch(() => 'arrow');
}

/** Status matcher for request steps: 200, [200, 201], "2xx". Default: any 2xx/3xx. */
export function statusOk(status, want) {
  if (want == null) return status >= 200 && status < 400;
  const list = Array.isArray(want) ? want : [want];
  return list.some((w) => (typeof w === 'string' && /^\dxx$/i.test(w) ? Math.floor(status / 100) === Number(w[0]) : Number(w) === status));
}

/**
 * HTTP call from the browser context (shares its cookies). Used by request steps (seed/clean data in
 * setup/teardown) and by QA api asserts. opts.apiBaseUrl/baseUrl resolve relative urls; opts.apiHeaders()
 * adds auth headers.
 */
export async function httpRequest(page, req, opts = {}) {
  const url = new URL(req.url, opts.apiBaseUrl ?? opts.baseUrl ?? page.url()).toString();
  const headers = { ...((await opts.apiHeaders?.()) ?? {}), ...(req.headers ?? {}) };
  const res = await page.context().request.fetch(url, {
    method: (req.method ?? 'GET').toUpperCase(),
    headers,
    data: req.body,
    timeout: req.timeout ?? 30000,
    failOnStatusCode: false,
  });
  const body = await res.text().catch(() => '');
  let json;
  try {
    json = JSON.parse(body);
  } catch {}
  return { url, status: res.status(), body, json };
}

function resolveFiles(files, opts) {
  const list = Array.isArray(files) ? files : [files];
  return list.map((f) => (path.isAbsolute(f) ? f : path.resolve(opts.fixtures ?? process.cwd(), f)));
}

async function runStep(s, step, opts) {
  const { page } = s;
  const timeout = step.timeout ?? opts.stepTimeout;
  const zoom = step.zoom; // per-step camera hint, passed through to the timeline
  const tag = (ev) => s.log({ ...ev, step: opts.index, ...(zoom !== undefined ? { zoom } : {}) });
  const quick = s.qa;
  // After a click/submit: if the URL changed, wait for the new page like a person would.
  const afterNavigation = async (urlBefore) => {
    if (page.url() !== urlBefore) {
      await settle(page, timeout, { quick });
      tag({ type: 'navigate', t: now(), url: page.url() });
    }
  };

  switch (step.action) {
    case 'goto':
    case 'navigate': {
      const t = now();
      await page.goto(new URL(step.url, opts.baseUrl ?? undefined).toString(), { waitUntil: 'domcontentloaded', timeout });
      await settle(page, timeout, { quick });
      tag({ type: 'navigate', t, t1: now(), url: page.url() });
      break;
    }
    case 'click':
    case 'hover': {
      const loc = locate(page, step.target);
      if (s.qa) {
        // Playwright's own actionability checks (visible, enabled, not covered) make failures precise.
        const urlBefore = page.url();
        if (step.action === 'hover') await loc.hover({ timeout });
        else await loc.click({ timeout });
        await sleep(50);
        await afterNavigation(urlBefore);
        break;
      }
      const box = await s.reveal(loc, timeout);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await s.moveTo(x, y);
      const cursor = await cursorKind(page, x, y);
      if (step.action === 'hover') {
        const t = now();
        await sleep(step.hold ?? 600);
        tag({ type: 'hover', t, t1: now(), x, y, box, cursor });
        break;
      }
      await sleep(120);
      const t = now();
      const urlBefore = page.url();
      await page.mouse.down();
      await sleep(70);
      await page.mouse.up();
      tag({ type: 'click', t, x, y, box, cursor });
      await sleep(250);
      await afterNavigation(urlBefore);
      break;
    }
    case 'type':
    case 'fill': {
      const loc = locate(page, step.target);
      if (s.qa) {
        if (step.action === 'fill') await loc.fill(step.text, { timeout });
        else {
          await loc.click({ timeout });
          if (step.clear !== false) await loc.fill('');
          await page.keyboard.type(step.text);
        }
      } else {
        const box = await s.reveal(loc, timeout);
        const x = box.x + Math.min(box.width / 2, 40);
        const y = box.y + box.height / 2;
        await s.moveTo(x, y);
        await sleep(100);
        const tc = now();
        await page.mouse.down();
        await sleep(60);
        await page.mouse.up();
        tag({ type: 'click', t: tc, x, y, box, cursor: 'text' });
        if (step.clear !== false) {
          await loc.fill('');
        }
        await sleep(150);
        const t0 = now();
        if (step.action === 'fill') await loc.fill(step.text);
        else await page.keyboard.type(step.text, { delay: step.delay ?? 55 });
        tag({ type: 'type', t0, t1: now(), box, text: step.text });
      }
      if (step.submit) {
        await s.pace(200);
        const urlBefore = page.url();
        await page.keyboard.press('Enter');
        tag({ type: 'key', t: now(), key: 'Enter' });
        await settle(page, timeout, { quick });
        if (s.qa) await afterNavigation(urlBefore);
      }
      break;
    }
    case 'select': {
      // Native <select>: pick by value or label. (Custom dropdowns: click the trigger, then the option.)
      const loc = locate(page, step.target);
      if (!s.qa) {
        const box = await s.reveal(loc, timeout);
        await s.moveTo(box.x + box.width / 2, box.y + box.height / 2);
        tag({ type: 'click', t: now(), x: box.x + box.width / 2, y: box.y + box.height / 2, box, cursor: 'pointer' });
        await sleep(150);
      }
      const values = Array.isArray(step.value) ? step.value : [step.value];
      try {
        await loc.selectOption(values, { timeout });
      } catch (e) {
        if (!/did not find some options/i.test(e.message)) throw e;
        await loc.selectOption(values.map((label) => ({ label })), { timeout });
      }
      await s.pace(250);
      break;
    }
    case 'upload': {
      // target: the <input type=file> (may be hidden) or the button that opens the file chooser.
      const files = resolveFiles(step.files, opts);
      for (const f of files) await fs.access(f).catch(() => Promise.reject(new Error(`upload file not found: ${f}`)));
      const loc = locate(page, step.target);
      await loc.waitFor({ state: 'attached', timeout });
      const isInput = await loc.evaluate((el) => el.tagName === 'INPUT' && el.type === 'file');
      if (isInput) {
        if (!s.qa && (await loc.isVisible())) {
          const box = await s.reveal(loc, timeout);
          await s.moveTo(box.x + box.width / 2, box.y + box.height / 2);
          tag({ type: 'click', t: now(), x: box.x + box.width / 2, y: box.y + box.height / 2, box, cursor: 'pointer' });
        }
        await loc.setInputFiles(files, { timeout });
      } else {
        const chooser = page.waitForEvent('filechooser', { timeout });
        if (s.qa) await loc.click({ timeout });
        else {
          const box = await s.reveal(loc, timeout);
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          await s.moveTo(x, y);
          await sleep(120);
          await page.mouse.down();
          await sleep(70);
          await page.mouse.up();
          tag({ type: 'click', t: now(), x, y, box, cursor: 'pointer' });
        }
        await (await chooser).setFiles(files);
      }
      await s.pace(300);
      break;
    }
    case 'request': {
      // Not shown in videos: seed or clean up data through the app's API.
      const r = await httpRequest(page, step, opts);
      if (!statusOk(r.status, step.status)) {
        throw new Error(`${(step.method ?? 'GET').toUpperCase()} ${r.url} returned ${r.status}: ${r.body.slice(0, 300)}`);
      }
      if (step.save && opts.vars) opts.vars[step.save] = r.json ?? r.body;
      break;
    }
    case 'press': {
      const t = now();
      const urlBefore = page.url();
      await page.keyboard.press(step.key);
      tag({ type: 'key', t, key: step.key });
      await (s.qa ? sleep(50) : sleep(200));
      if (s.qa) await afterNavigation(urlBefore);
      break;
    }
    case 'scroll': {
      const t0 = now();
      if (step.target) {
        const loc = locate(page, step.target);
        await loc.waitFor({ state: 'attached', timeout });
        if (s.qa) await loc.scrollIntoViewIfNeeded({ timeout });
        else {
          await loc.evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }));
          await s.waitStable(loc);
        }
      } else {
        const dy = step.y ?? step.by ?? 600;
        const dx = step.x ?? 0;
        if (s.qa) await page.mouse.wheel(dx, dy);
        else {
          // Wheel in small increments so it reads as a smooth scroll.
          const n = Math.max(8, Math.round(Math.abs(dy) / 40));
          for (let i = 0; i < n; i++) {
            await page.mouse.wheel(dx / n, dy / n);
            await sleep(16);
          }
        }
        await (s.qa ? sleep(100) : sleep(300));
      }
      tag({ type: 'scroll', t0, t1: now() });
      break;
    }
    case 'waitFor': {
      const loc = locate(page, step.target);
      // Waiting is free in the final video (idle time is sped up), so default to a generous timeout.
      await loc.waitFor({ state: step.state ?? 'visible', timeout: step.timeout ?? Math.max(opts.stepTimeout, 120000) });
      break;
    }
    case 'wait': {
      await sleep(step.ms ?? 1000);
      break;
    }
    case 'focus':
    case 'highlight': {
      // Camera-only beat: zoom onto an element (e.g. the result of an action) and hold.
      const loc = locate(page, step.target);
      if (s.qa) {
        await loc.waitFor({ state: 'visible', timeout });
        break;
      }
      const box = await s.reveal(loc, timeout);
      // Corner radius lets the highlight hug the element's real shape.
      const radius = await loc.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0).catch(() => 0);
      const t0 = now();
      await sleep(step.hold ?? 1800);
      tag({ type: 'focus', t0, t1: now(), box, radius, spotlight: step.action === 'highlight' || !!step.spotlight });
      break;
    }
    case 'chapter': {
      tag({ type: 'chapter', t: now(), title: step.title });
      break;
    }
    default:
      throw new Error(`Unknown action "${step.action}"`);
  }
  if (step.pause && !s.qa) await sleep(step.pause);
}

export { runStep };

/**
 * Records a plan. Returns { dir, recording, failure }.
 * plan: { url, steps, setup?, viewport?, deviceScaleFactor?, storageState?, colorScheme?, stepTimeout? }
 */
export async function record(plan, outDir) {
  const viewport = viewport16x9(plan);
  // Headless screencast only captures above 1x when the scale is forced at launch.
  // [device scale, JPEG quality]. 2x keeps text sharp under the default 1.4x camera zoom (1.5x was upscaled ~1.1x,
  // more on highlights); the cost is ~20% fewer page frames during typing/animation (cursor and camera stay 60fps).
  const CAPTURE = { smooth: [1.5, 85], balanced: [2, 88], crisp: [2.5, 90] };
  // 4K output needs more source pixels than 2x gives; default it to crisp.
  const preset = plan.capture ?? (plan.style?.resolution === '4k' ? 'crisp' : 'balanced');
  const [presetDsf, presetQ] = CAPTURE[preset] ?? CAPTURE.balanced;
  const dsf = plan.deviceScaleFactor ?? presetDsf;
  const jpegQuality = plan.jpegQuality ?? presetQ;
  const framesDir = path.join(outDir, 'frames');
  await fs.mkdir(framesDir, { recursive: true });

  const browser = await chromium.launch({ headless: true, args: [`--force-device-scale-factor=${dsf}`] });
  const consoleErrors = [];
  const failedRequests = [];
  let failure = null;
  const frames = [];
  let s;
  let tStart;
  let cdp;
  try {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: dsf,
      colorScheme: plan.colorScheme ?? 'light',
      storageState: plan.storageState,
      ignoreHTTPSErrors: true,
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)));
    page.on('requestfailed', (r) => failedRequests.push(`${r.failure()?.errorText} ${r.url()}`.slice(0, 300)));
    // Hide native scrollbars and caret blinking noise is left alone; scrollbars look bad in demos.
    if (plan.hideScrollbars !== false) {
      await page.addInitScript(() => {
        const css = '::-webkit-scrollbar{display:none!important} *{scrollbar-width:none!important}';
        const add = () => {
          const st = document.createElement('style');
          st.textContent = css;
          (document.head || document.documentElement).appendChild(st);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add);
        else add();
      });
    }

    s = new Session(page, viewport);
    const opts = { baseUrl: plan.url, stepTimeout: plan.stepTimeout ?? 15000, fixtures: plan.fixtures ?? process.env.TAKEONE_QA_FIXTURES, vars: {} };
    // QA specs can be recorded as-is: resolve their {{runId}}/{{qaPrefix}}/{{vars.x}} templates the same way.
    const tctx = {
      runId: new Date().toISOString().replace(/\D/g, '').slice(0, 14),
      qaPrefix: process.env.TAKEONE_QA_PREFIX ?? '[qa]',
      baseUrl: plan.url,
      fixtures: opts.fixtures,
      vars: opts.vars,
    };
    const resolve = (step) => template(step, tctx);

    // Open the start URL first, then run setup (dismiss panels, seed data, open a dialog...). Neither is recorded.
    if (plan.url) {
      await page.goto(plan.url, { waitUntil: 'domcontentloaded', timeout: Math.max(opts.stepTimeout, 30000) });
      await settle(page, opts.stepTimeout);
    }
    for (const [i, step] of (plan.setup ?? []).entries()) {
      try {
        await runStep(s, resolve(step), { ...opts, index: `setup.${i}` });
      } catch (e) {
        throw Object.assign(new Error(`setup step ${i} (${step.action}) failed: ${e.message.split('\n')[0]}`), {
          stepIndex: `setup.${i}`,
          snapshot: true,
        });
      }
    }
    await settle(page, opts.stepTimeout);
    s.events = [];

    // Start the screencast once the first page is ready.
    cdp = await context.newCDPSession(page);
    let frameNo = 0;
    const pending = [];
    cdp.on('Page.screencastFrame', (f) => {
      const file = `${String(frameNo++).padStart(6, '0')}.jpg`;
      frames.push({ file, t: f.metadata.timestamp ?? now() });
      pending.push(fs.writeFile(path.join(framesDir, file), Buffer.from(f.data, 'base64')));
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: jpegQuality,
      maxWidth: viewport.width * dsf,
      maxHeight: viewport.height * dsf,
      everyNthFrame: 1,
    });
    // Nudge a repaint so we always have a first frame.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
    await sleep(400);
    tStart = now();
    s.log({ type: 'start', t: tStart });

    for (const [i, step] of plan.steps.entries()) {
      const t0 = now();
      try {
        await runStep(s, resolve(step), { ...opts, index: i });
        s.log({
          type: 'step', index: i, action: step.action, label: stepLabel(resolve(step)), t0, t1: now(),
          ...(typeof step.label === 'string' && step.label.trim() ? { caption: step.label.trim() } : {}),
          ...(Number.isFinite(step.labelNumber) ? { labelNumber: step.labelNumber } : {}),
        });
      } catch (e) {
        failure = { stepIndex: i, step, error: e.message.split('\n').slice(0, 3).join(' '), url: page.url() };
        failure.ariaSnapshot = await snapshot(page).catch(() => undefined);
        break;
      }
    }
    await sleep(plan.tail ?? 1200);
    s.log({ type: 'end', t: now() });
    await cdp.send('Page.stopScreencast').catch(() => {});
    await Promise.all(pending);
    await context.close();
  } catch (e) {
    failure = failure ?? { stepIndex: e.stepIndex ?? null, error: e.message.split('\n')[0] };
    if (e.snapshot && s?.page) {
      failure.url = s.page.url();
      failure.ariaSnapshot = await snapshot(s.page).catch(() => undefined);
    }
  } finally {
    await browser.close();
  }

  const recording = {
    version: 1,
    viewport,
    deviceScaleFactor: dsf,
    tStart,
    tEnd: s?.events.at(-1)?.t,
    frames,
    events: s?.events ?? [],
    plan,
    diagnostics: { consoleErrors: consoleErrors.slice(0, 20), failedRequests: failedRequests.slice(0, 20) },
    failure,
  };
  await fs.writeFile(path.join(outDir, 'recording.json'), JSON.stringify(recording, null, 1));
  return { dir: outDir, recording, failure };
}

/** Opens a page (optionally running steps first) and returns a compact accessibility snapshot. */
export async function inspect({ url, setup = [], steps = [], viewportWidth, storageState, scope, maxChars, full, stepOpts = {} }) {
  const viewport = viewport16x9({ viewportWidth });
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport, storageState, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const s = new Session(page, viewport, 'qa');
    const opts = { baseUrl: url, stepTimeout: 15000, ...stepOpts };
    if (url) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await settle(page);
    }
    for (const [i, step] of [...setup, ...steps].entries()) {
      try {
        await runStep(s, step, { ...opts, index: i });
      } catch (e) {
        const snap = await snapshot(page, { scope, maxChars, full }).catch(() => '');
        throw new Error(`step ${i} (${step.action}) failed: ${e.message.split('\n')[0]}\nPage at failure (${page.url()}):\n${snap}`);
      }
    }
    return { url: page.url(), title: await page.title(), snapshot: await snapshot(page, { scope, maxChars, full }) };
  } finally {
    await browser.close();
  }
}

const NEEDS = {
  goto: ['url'], navigate: ['url'], click: ['target'], hover: ['target'], type: ['target', 'text'], fill: ['target', 'text'],
  press: ['key'], scroll: [], waitFor: ['target'], wait: [], focus: ['target'], highlight: ['target'], chapter: ['title'],
  select: ['target', 'value'], upload: ['target', 'files'], request: ['url'],
};

/** Problems with a list of steps (shared by demo plans and QA specs). */
export function validateSteps(list, where) {
  const p = [];
  (list ?? []).forEach((st, i) => {
    if (!st || typeof st !== 'object') return p.push(`${where}[${i}]: not an object`);
    if (!NEEDS[st.action]) return p.push(`${where}[${i}]: unknown action "${st.action}"`);
    for (const k of NEEDS[st.action]) if (st[k] == null || st[k] === '') p.push(`${where}[${i}] ${st.action}: missing "${k}"`);
    if (st.zoom !== undefined && st.zoom !== false && !(st.zoom >= 1 && st.zoom <= 3)) p.push(`${where}[${i}]: zoom must be false or 1-3`);
    if (st.label !== undefined && typeof st.label !== 'string') p.push(`${where}[${i}]: label must be a string`);
    if (st.labelNumber !== undefined && !Number.isFinite(st.labelNumber)) p.push(`${where}[${i}]: labelNumber must be a number`);
  });
  return p;
}

/** Catches plan mistakes before a browser is launched; returns a list of problems. */
export function validatePlan(plan) {
  const p = [];
  if (!plan.url) p.push('url is required');
  if (!plan.steps?.length) p.push('steps must have at least one step');
  p.push(...validateSteps(plan.setup, 'setup'), ...validateSteps(plan.steps, 'steps'));
  if (plan.output && !plan.output.endsWith('.mp4')) p.push('output must end with .mp4');
  p.push(...labelProblems(plan.style?.labels));
  return p;
}

/** Short human label for a step (used in beats and warnings). */
export function stepLabel(step) {
  const t = step.target;
  const target = !t ? '' : typeof t === 'string' ? t : t.name ?? t.text ?? t.label ?? t.placeholder ?? t.testId ?? t.selector ?? t.role ?? '';
  return [
    step.action,
    target && `"${target}"`,
    step.text && `text "${String(step.text).slice(0, 40)}"`,
    step.title && `"${step.title}"`,
    step.key,
    step.action === 'request' && `${(step.method ?? 'GET').toUpperCase()} ${step.url}`,
    step.action === 'select' && `"${step.value}"`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Aria snapshot without URLs and with long runs of similar siblings collapsed. */
export async function snapshot(page, { scope, maxChars = 8000, full = false } = {}) {
  const raw = await page.locator(scope ?? 'body').first().ariaSnapshot({ timeout: 5000 });
  return full ? raw : compactSnapshot(raw, maxChars);
}

export function compactSnapshot(raw, maxChars = 8000) {
  // Parse into a tree (indentation based), dropping /url lines.
  const root = { line: null, indent: -1, children: [] };
  const stack = [root];
  for (const line of raw.split('\n')) {
    if (!line.trim() || /^\s*- \/url:/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    while (stack.at(-1).indent >= indent) stack.pop();
    const node = { line, indent, children: [] };
    stack.at(-1).children.push(node);
    stack.push(node);
  }
  const role = (n) => (n.line.trim().match(/^- ([a-z]+)/) ?? [])[1] ?? '';
  const KEEP = 6;
  // Collapse long runs of siblings that repeat a role pattern of 1-4 nodes (list items, table rows).
  const compact = (nodes) => {
    const out = [];
    let i = 0;
    while (i < nodes.length) {
      let done = false;
      for (let p = 1; p <= 4 && !done; p++) {
        let len = p;
        while (i + len < nodes.length && role(nodes[i + len]) === role(nodes[i + (len % p)])) len++;
        const reps = Math.floor(len / p);
        if (reps > KEEP + 1) {
          for (const n of nodes.slice(i, i + KEEP * p)) out.push({ ...n, children: compact(n.children) });
          const pattern = nodes.slice(i, i + p).map(role).join(', ');
          out.push({ line: `${' '.repeat(nodes[i].indent)}- … ${reps - KEEP} more ${p > 1 ? `groups of (${pattern})` : pattern}`, children: [] });
          i += reps * p;
          done = true;
        }
      }
      if (!done) {
        out.push({ ...nodes[i], children: compact(nodes[i].children) });
        i++;
      }
    }
    return out;
  };
  const out = [];
  const emit = (nodes) =>
    nodes.forEach((n) => {
      // Drop a dangling ':' when the only children were /url lines.
      out.push(!n.children.length && n.line.endsWith(':') ? n.line.slice(0, -1) : n.line);
      emit(n.children);
    });
  emit(compact(root.children));
  let text = out.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars) + `\n… (truncated at ${maxChars} chars; pass scope to focus on a region)`;
  return text;
}

/** Outline lines that share words with the failed target's name: likely what the agent meant. */
export function similarElements(f) {
  const t = f.step?.target;
  const name = typeof t === 'string' ? t : t?.name ?? t?.text ?? t?.label ?? t?.placeholder ?? '';
  const words = name.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  if (!words.length || !f.ariaSnapshot) return [];
  return f.ariaSnapshot
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^- [a-z]+ "/.test(l))
    .map((l) => {
      const hits = words.filter((w) => l.toLowerCase().includes(w)).length;
      const interactive = /^- (button|link|textbox|combobox|switch|option|menuitem|tab|checkbox|radio|searchbox) /.test(l);
      return { l, score: hits * 2 + (interactive ? 1 : 0), hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.score - a.score)
    .reduce((acc, x) => {
      const hit = acc.find((y) => y.l === x.l);
      if (hit) hit.n++;
      else acc.push({ ...x, n: 1 });
      return acc;
    }, [])
    .slice(0, 6)
    .map((x) => (x.n > 1 ? `${x.l} (×${x.n})` : x.l));
}
