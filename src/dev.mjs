// Generic dev-environment helpers for browser testing next to the chrome-devtools MCP server.
// chrome-devtools drives the page; these cover what it does not: probing local services, a throwaway headless Chrome
// on the DevTools port, reading a local Mailpit inbox, running a short step list (e.g. a login) in one call, and
// ready-made chrome-devtools inputs. Nothing project-specific lives here: URLs, accounts and recipes are arguments,
// so project instructions decide them. Never starts or stops app servers, never touches a Chrome it did not start.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { chromium } from 'playwright';
import { locate, locateAll, snapshot } from './recorder.mjs';
import { devState, statePath, totp, emulationSummary, watchSummary, logLinesNear } from './devx.mjs';

import { OUTPUT_DIR, DEFAULT_CHROME_URL, DEFAULT_MAILPIT_URL, chromeVersion, trimUrl } from './devenv.mjs';

export { DEFAULT_CHROME_URL, DEFAULT_MAILPIT_URL, chromeVersion };
const CHROME_STATE = path.join(OUTPUT_DIR, 'dev-chrome.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (e) => String(e?.message ?? e).split('\n')[0].replace(/^(locator|page|frame)\.\w+: /, '').slice(0, 300);
const ago = (ms) => (ms < 90e3 ? `${Math.round(ms / 1000)}s ago` : `${Math.round(ms / 60e3)}m ago`);
const trim = trimUrl;

// ---------------------------------------------------------------- probes

async function httpUp(url, ms = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: 'manual' });
    return { up: true, detail: `HTTP ${r.status}` };
  } catch (e) {
    return { up: false, detail: e.cause?.code ?? e.name };
  }
}

function tcpUp(hostPort, ms = 1500) {
  const i = hostPort.lastIndexOf(':');
  const host = hostPort.slice(0, i);
  const port = Number(hostPort.slice(i + 1));
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (up, detail) => (s.destroy(), resolve({ up, detail }));
    s.setTimeout(ms, () => done(false, 'timeout'));
    s.on('connect', () => done(true, 'tcp open'));
    s.on('error', (e) => done(false, e.code));
  });
}

function processUp(pattern) {
  const re = new RegExp(pattern);
  return new Promise((resolve) =>
    execFile('ps', ['-eo', 'pid=,args='], (err, out) => {
      if (err) return resolve({ up: false, detail: 'ps failed' });
      const hit = out.split('\n').find((l) => re.test(l) && !l.includes('ps -eo'));
      resolve(hit ? { up: true, detail: `pid ${hit.trim().split(/\s+/)[0]}` } : { up: false, detail: 'no matching process' });
    }),
  );
}

function readChromeState() {
  try {
    return JSON.parse(fs.readFileSync(CHROME_STATE, 'utf8'));
  } catch {
    return null;
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const portOf = (url) => Number(new URL(url).port || 9222);

// ---------------------------------------------------------------- dev_status

/**
 * services: [{ name, url }] (http(s) URL → any HTTP answer is "up"; "host:port" → TCP connect) or [{ name, process }]
 * (regex over running command lines). The DevTools Chrome is always checked.
 */
export async function devStatus({ services = [], chromeUrl = DEFAULT_CHROME_URL } = {}) {
  chromeUrl = trim(chromeUrl);
  const pad = (s, n) => (s.length >= n ? s + ' ' : (s + ' '.repeat(n)).slice(0, n));
  const w = Math.max(8, ...services.map((s) => (s.name ?? '').length + 2));
  const lines = [];

  const v = await chromeVersion(chromeUrl);
  const st = readChromeState();
  const ours = v && st && alive(st.pid) && st.port === portOf(chromeUrl);
  lines.push(
    v
      ? `${pad('Chrome', w)}up    ${chromeUrl}  ${v.Browser}${ours ? ` (${st.headless === false ? 'windowed' : 'headless'}, from dev_chrome_start, ${st.profile ? `profile "${st.profile}"` : 'throwaway profile'})` : ''}`
      : `${pad('Chrome', w)}DOWN  ${chromeUrl}  → ask the user to start their debug Chrome, or call dev_chrome_start for a headless one`,
  );

  const results = await Promise.all(
    services.map((s) => (s.process ? processUp(s.process) : /^https?:\/\//.test(s.url ?? '') ? httpUp(s.url) : s.url ? tcpUp(s.url) : { up: false, detail: 'needs url or process' })),
  );
  let down = 0;
  services.forEach((s, i) => {
    const r = results[i];
    if (!r.up && !s.optional) down++;
    const state = r.up ? 'up  ' : s.optional ? 'off ' : 'DOWN';
    const hint = !r.up && s.start ? `  → ask the user to run \`${s.start}\`` : '';
    lines.push(`${pad(s.name ?? s.url ?? s.process, w)}${state}  ${s.url ?? `process /${s.process}/`}  (${r.detail})${hint}`);
  });
  const extras = [
    emulationSummary(chromeUrl) && `emulating: ${emulationSummary(chromeUrl)}`,
    watchSummary(chromeUrl) && `dev_watch: ${watchSummary(chromeUrl)}`,
    listUsers(chromeUrl).length && `users: ${listUsers(chromeUrl).join('; ')}`,
  ].filter(Boolean);
  if (extras.length) lines.push('', ...extras);
  if (down) lines.push('', 'Do not start or restart services yourself: ask the user.');
  return lines.join('\n');
}

// ---------------------------------------------------------------- headless Chrome

const PW_CACHE = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');

/** Chrome for Testing from Playwright's cache: unlike branded Chrome 137+, it still loads --load-extension. */
function findChromeForTesting() {
  try {
    const p = chromium.executablePath();
    if (fs.existsSync(p)) return p;
  } catch {}
  try {
    for (const d of fs.readdirSync(PW_CACHE).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const sub of fs.readdirSync(path.join(PW_CACHE, d))) {
        for (const rel of ['Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'Chromium.app/Contents/MacOS/Chromium', 'chrome', 'chrome.exe']) {
          const p = path.join(PW_CACHE, d, sub, rel);
          if (fs.existsSync(p)) return p;
        }
      }
    }
  } catch {}
  return null;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }
  // Playwright's own builds as a last resort.
  try {
    const p = chromium.executablePath();
    if (fs.existsSync(p)) return p;
  } catch {}
  const cache = PW_CACHE;
  try {
    for (const d of fs.readdirSync(cache).filter((d) => d.startsWith('chromium')).sort().reverse()) {
      for (const sub of fs.readdirSync(path.join(cache, d))) {
        for (const bin of ['chrome', 'headless_shell', 'chrome-headless-shell']) {
          const p = path.join(cache, d, sub, bin);
          if (fs.existsSync(p)) return p;
        }
      }
    }
  } catch {}
  return null;
}

const CHANNELS = {
  darwin: {
    stable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    beta: '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    dev: '/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
    canary: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  },
  linux: { stable: '/opt/google/chrome/chrome', beta: '/opt/google/chrome-beta/chrome', dev: '/opt/google/chrome-unstable/chrome', canary: '/opt/google/chrome-canary/chrome' },
};

export const PROFILES_DIR = path.join(OUTPUT_DIR, 'profiles');

/**
 * Starts Chrome on the DevTools port. Defaults: headless, throwaway profile. For tests closer to a real user:
 * headless false (a visible window, also what Google/OAuth sign-ins accept), profile "<name>" (kept between runs, so
 * logins and settings survive), channel, locale, timezone, fake camera/mic, unpacked extensions.
 */
export async function chromeStart({
  chromeUrl = DEFAULT_CHROME_URL, width = 1440, height = 900, chromePath, headless = true, profile, channel, args: extra = [],
  extensions = [], proxy, lang, timezone, acceptInsecureCerts = false, fakeMedia = false, url = 'about:blank',
} = {}) {
  chromeUrl = trim(chromeUrl);
  const port = portOf(chromeUrl);
  const v = await chromeVersion(chromeUrl);
  if (v) {
    const st = readChromeState();
    const ours = st && alive(st.pid) && st.port === port;
    return `Chrome already listening on ${chromeUrl} (${v.Browser}${ours ? `, ${st.headless === false ? 'windowed' : 'headless'}, from dev_chrome_start` : ', not started by takeone: leave it running'}). Use it as is${ours ? ', or dev_chrome_stop first to start it with other options' : ''}.`;
  }
  let bin = chromePath;
  if (!bin && channel) {
    bin = CHANNELS[process.platform]?.[channel];
    if (!bin || !fs.existsSync(bin)) throw new Error(`Chrome ${channel} is not installed${bin ? ` at ${bin}` : ''}: install it or pass chromePath`);
  }
  bin ??= extensions.length ? (findChromeForTesting() ?? findChrome()) : findChrome();
  if (!bin) throw new Error('no Chrome/Chromium found: pass chromePath or set CHROME_PATH');
  if (!fs.existsSync(bin)) throw new Error(`no browser at ${bin}`);
  let dir;
  if (profile) {
    if (!/^[\w.-]{1,64}$/.test(profile)) throw new Error('profile must be a short name (letters, digits, . _ -)');
    dir = path.join(PROFILES_DIR, profile);
    await fsp.mkdir(dir, { recursive: true });
  } else dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'takeone-chrome-'));
  const args = [
    ...(headless ? ['--headless=new'] : []), `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, `--window-size=${width},${height}`,
    '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen',
  ];
  if (lang) args.push(`--lang=${lang}`, `--accept-lang=${lang}`);
  if (proxy) args.push(`--proxy-server=${proxy}`);
  if (acceptInsecureCerts) args.push('--ignore-certificate-errors');
  if (fakeMedia) args.push('--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream');
  if (extensions.length) {
    const abs = extensions.map((e) => path.resolve(e));
    for (const e of abs) if (!fs.existsSync(path.join(e, 'manifest.json'))) throw new Error(`no manifest.json in ${e}: extensions are unpacked extension folders`);
    // Branded Chrome 137+ ignores --load-extension unless this feature is switched off.
    args.push(`--load-extension=${abs.join(',')}`, `--disable-extensions-except=${abs.join(',')}`, '--disable-features=DisableLoadExtensionCommandLineSwitch');
  }
  args.push(...extra);
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  await fsp.mkdir(OUTPUT_DIR, { recursive: true });
  const log = path.join(OUTPUT_DIR, 'dev-chrome.log');
  const env = { ...process.env, ...(timezone ? { TZ: timezone } : {}) };
  const launch = async (more = []) => {
    const out = fs.openSync(log, 'w');
    const child = spawn(bin, [...args, ...more, url], { detached: true, stdio: ['ignore', out, out], env });
    fs.closeSync(out);
    let spawnError = null;
    child.on('error', (e) => (spawnError = e));
    child.unref();
    await fsp.writeFile(CHROME_STATE, JSON.stringify({ pid: child.pid, dir, port, bin, headless, profile: profile ?? null, startedAt: new Date().toISOString() }));
    for (let i = 0; i < 75; i++) {
      await sleep(200);
      const ver = await chromeVersion(chromeUrl);
      if (ver) return ver;
      if (child.exitCode !== null || spawnError) break;
    }
    if (spawnError) throw new Error(`cannot run ${bin}: ${spawnError.code ?? spawnError.message}`);
    return null;
  };
  let ver = await launch();
  const logText = () => fs.readFileSync(log, 'utf8');
  // Ubuntu 23.10+ blocks unprivileged user namespaces for non-system builds (e.g. Playwright's): like Playwright
  // itself, fall back to running without the sandbox.
  if (!ver && /No usable sandbox/.test(logText())) ver = await launch(['--no-sandbox']);
  if (!ver && profile && /ProcessSingleton|profile appears to be in use/i.test(logText())) {
    throw new Error(`profile "${profile}" is in use by another Chrome (${dir}): close it, or pick another profile name`);
  }
  if (ver) {
    const notes = [
      lang && `lang ${lang}`, timezone && `TZ ${timezone}`, proxy && `proxy ${proxy}`, acceptInsecureCerts && 'insecure certs accepted',
      fakeMedia && 'fake camera/mic (auto-allowed)', extensions.length && `${extensions.length} extension(s)${/for Testing|Chromium/.test(bin) ? '' : '; branded Chrome 137+ may ignore them, chromePath to Chrome for Testing if they do not load'}`,
    ].filter(Boolean);
    return `${headless ? 'headless' : 'windowed'} Chrome up on ${chromeUrl} (${ver.Browser}, ${width}x${height}, ${profile ? `profile "${profile}" kept in ${dir}` : `throwaway profile ${dir}`}${notes.length ? `; ${notes.join(', ')}` : ''}). Stop it with dev_chrome_stop when done.`;
  }
  const reason = logText().split('\n').filter((l) => /FATAL|ERROR|error/.test(l)).pop()?.replace(/^\[[^\]]*\]\s*/, '').slice(0, 200);
  await chromeStop().catch(() => {});
  throw new Error(`Chrome (${bin}) did not open port ${port} within 10s${reason ? `: ${reason}` : ''}`);
}

export async function chromeStop() {
  const st = readChromeState();
  if (!st) return 'no headless Chrome started by dev_chrome_start. A Chrome the user started is never stopped by takeone.';
  const kill = (sig) => {
    try {
      process.kill(-st.pid, sig); // detached → its own process group
    } catch {
      try {
        process.kill(st.pid, sig);
      } catch {}
    }
  };
  kill('SIGTERM');
  for (let i = 0; i < 20 && alive(st.pid); i++) await sleep(100);
  if (alive(st.pid)) kill('SIGKILL');
  // Same as `pkill -f <throwaway-dir>`: catches helpers that left the group.
  await new Promise((r) => execFile('pkill', ['-f', `--user-data-dir=${st.dir}`], () => r()));
  await closeUsers();
  await fsp.rm(CHROME_STATE, { force: true });
  if (st.profile) return `stopped Chrome (pid ${st.pid}); profile "${st.profile}" kept in ${st.dir} for next time`;
  await fsp.rm(st.dir, { recursive: true, force: true }).catch(() => {});
  return `stopped Chrome (pid ${st.pid}) and removed ${st.dir}`;
}

// ---------------------------------------------------------------- Mailpit

const addrs = (list) => (list ?? []).map((a) => a.Address?.toLowerCase());

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.json();
}

function mailText(msg) {
  return `${msg.Subject ?? ''}\n${msg.Text ?? ''}\n${(msg.HTML ?? '').replace(/<[^>]+>/g, ' ')}`;
}

/** First match of codePattern (group 1 if any), else the first 4–8 digit number. */
function extractCode(msg, codePattern) {
  const text = mailText(msg);
  if (codePattern) {
    const m = new RegExp(codePattern).exec(text);
    return m ? (m[1] ?? m[0]) : null;
  }
  return /\b(\d{6})\b/.exec(text)?.[1] ?? /\b(\d{4,8})\b/.exec(text)?.[1] ?? null;
}

function extractLinks(msg, linkPattern) {
  const all = [...new Set([...(msg.Text ?? '').matchAll(/https?:\/\/[^\s<>"')\]]+/g), ...(msg.HTML ?? '').matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => (m[1] ?? m[0]).replace(/&amp;/g, '&')))];
  return linkPattern ? all.filter((l) => new RegExp(linkPattern).test(l)) : all;
}

/** Newest message (optionally to `to`, newer than `since`); waits up to `wait` seconds for one. */
export async function latestMail({ mailpitUrl = DEFAULT_MAILPIT_URL, to, subject, since, wait = 0, codePattern, linkPattern } = {}) {
  const base = trim(mailpitUrl);
  const after = since === undefined ? 0 : typeof since === 'number' ? Date.now() - since * 1000 : Date.parse(since);
  const subj = subject ? new RegExp(subject, 'i') : null;
  const deadline = Date.now() + wait * 1000;
  for (;;) {
    let list;
    try {
      list = await getJson(`${base}/api/v1/messages?limit=50`);
    } catch (e) {
      throw new Error(`Mailpit not reachable at ${base} (${firstLine(e)})`);
    }
    const hit = (list.messages ?? []).find(
      (m) => (!to || addrs(m.To).includes(to.toLowerCase())) && (!subj || subj.test(m.Subject ?? '')) && Date.parse(m.Created) >= after,
    );
    if (hit) {
      const full = await getJson(`${base}/api/v1/message/${hit.ID}`);
      const links = extractLinks(full, linkPattern);
      return { ...full, Created: hit.Created, code: extractCode(full, codePattern), link: links[0] ?? null, links };
    }
    if (Date.now() >= deadline) return null;
    await sleep(1000);
  }
}

export async function devMail({ body = false, ...q } = {}) {
  const m = await latestMail(q);
  if (!m) return `no mail${q.to ? ` to ${q.to}` : ''}${q.since !== undefined ? ' in that window' : ''}${q.wait ? ` after waiting ${q.wait}s` : ''}`;
  const head = `${m.code ? `code ${m.code} — ` : ''}"${m.Subject}" to ${addrs(m.To).join(', ')}, ${ago(Date.now() - Date.parse(m.Created))} (id ${m.ID})`;
  const links = m.links.slice(0, 5);
  if (!body) return `${head}${links.length ? `\nlinks: ${links.join(' ')}` : ''}`;
  return `${head}\n\n${(m.Text ?? '').trim().slice(0, 1500)}${links.length ? `\n\nLinks:\n${links.join('\n')}` : ''}`;
}

// ---------------------------------------------------------------- dev_run: steps in the DevTools Chrome

export const RUN_ACTIONS = [
  'goto', 'click', 'fill', 'type', 'press', 'select', 'check', 'hover', 'drag', 'upload', 'scroll', 'dialog',
  'waitFor', 'waitForUrl', 'wait', 'expect', 'snapshot', 'screenshot', 'mail', 'totp',
];

const fill = (s, vars) =>
  typeof s === 'string' ? s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (all, k) => {
    const v = k.split('.').reduce((o, p) => o?.[p], vars);
    if (v === undefined || v === null) throw new Error(`{{${k}}} is not set`);
    return String(v);
  }) : s;

function deepFill(v, vars) {
  if (typeof v === 'string') return fill(v, vars);
  if (Array.isArray(v)) return v.map((x) => deepFill(x, vars));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepFill(x, vars)]));
  return v;
}

const stepName = (s) => `${s.action}${s.target ? ` ${JSON.stringify(s.target)}` : s.url ? ` ${s.url}` : s.key ? ` ${s.key}` : s.text ? ` "${s.text}"` : ''}`;

// Named isolated users: each is its own browser context (separate cookies and storage) in the DevTools Chrome, kept
// with a Playwright connection that stays open, so two people can be signed in side by side (invites, sharing,
// permissions). chrome-devtools sees their tabs in list_pages.
const users = new Map(); // `${chromeUrl} ${name}` → { browser, context, name }

async function userContext(chromeUrl, name, state) {
  const key = `${chromeUrl} ${name}`;
  const u = users.get(key);
  if (u && u.browser.isConnected()) return { ...u, created: false };
  const browser = await chromium.connectOverCDP(chromeUrl);
  const context = await browser.newContext({ viewport: null, storageState: state ? statePath(state) : undefined });
  const entry = { browser, context, name };
  users.set(key, entry);
  browser.on('disconnected', () => users.delete(key));
  return { ...entry, created: true };
}

export function listUsers(chromeUrl = DEFAULT_CHROME_URL) {
  return [...users.entries()].filter(([k, u]) => k.startsWith(`${trim(chromeUrl)} `) && u.browser.isConnected()).map(([, u]) => u)
    .map((u) => `${u.name} (${u.context.pages().length} tab(s): ${u.context.pages().map((p) => p.url()).join(', ') || 'none'})`);
}

export async function closeUsers(name, chromeUrl = DEFAULT_CHROME_URL) {
  const closed = [];
  for (const [key, u] of users) {
    if (name && (u.name !== name || !key.startsWith(`${trim(chromeUrl)} `))) continue;
    await u.context.close().catch(() => {});
    await u.browser.close().catch(() => {});
    users.delete(key);
    closed.push(u.name);
  }
  return closed;
}

export async function userStorageState(name, chromeUrl = DEFAULT_CHROME_URL) {
  const u = users.get(`${trim(chromeUrl)} ${name}`);
  if (!u) throw new Error(`no live user "${name}": dev_run with user "${name}" creates one`);
  return u.context.storageState();
}

/**
 * Tabs of the shared (default) context. Over connectOverCDP, Playwright files tabs of other contexts (dev_run users,
 * chrome-devtools isolatedContext) under the default one, so filter by the context Chrome reports for each tab.
 */
async function sharedPages(browser, ctx) {
  const pages = ctx.pages();
  const bs = await browser.newBrowserCDPSession();
  try {
    const { browserContextIds = [] } = await bs.send('Target.getBrowserContexts');
    if (!browserContextIds.length) return pages;
    const isolated = new Set(browserContextIds);
    const keep = [];
    for (const p of pages) {
      const cs = await ctx.newCDPSession(p);
      const { targetInfo } = await cs.send('Target.getTargetInfo');
      await cs.detach().catch(() => {});
      if (!isolated.has(targetInfo.browserContextId)) keep.push(p);
    }
    return keep;
  } finally {
    await bs.detach().catch(() => {});
  }
}

async function until(fn, timeout, what) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    last = await fn().catch((e) => ({ ok: false, actual: firstLine(e) }));
    if (last.ok) return;
    if (Date.now() > end) throw new Error(`expected ${what}, got ${last.actual}`);
    await sleep(150);
  }
}

/**
 * Runs steps in a page of the Chrome on the DevTools port (the same browser chrome-devtools drives), so whatever they
 * do (log in, seed state) is there afterwards. A `mail` step waits for an email sent since the previous step and
 * sets {{mail.code}} / {{mail.link}} for later steps; `totp` sets {{totp}}. block: URL substrings answered with an
 * empty 200 during the run. Console errors, uncaught exceptions and failed requests during the run are reported
 * (errors: "fail" makes them fail the run).
 */
export async function devRun({
  steps, url, vars = {}, block = [], chromeUrl = DEFAULT_CHROME_URL, mailpitUrl = DEFAULT_MAILPIT_URL, stepTimeout = 15000,
  screenshotDir, newPage = false, user, state, errors = 'report', ignoreErrors = [],
}) {
  chromeUrl = trim(chromeUrl);
  if (!(await chromeVersion(chromeUrl))) throw new Error(`no Chrome on ${chromeUrl}: ask the user to start their debug Chrome, or call dev_chrome_start`);
  const notes = [];
  let browser;
  let ctx;
  if (user) {
    const u = await userContext(chromeUrl, user, state);
    ({ browser, context: ctx } = u);
    if (u.created) notes.push(`user "${user}": new isolated context${state ? ` from state "${state}"` : ''}`);
    else if (state) notes.push(`user "${user}" already exists, state "${state}" not reapplied (dev_state close-user first to start over)`);
  } else {
    if (state) notes.push((await devState({ action: 'load', name: state, chromeUrl })).split('.')[0]);
    browser = await chromium.connectOverCDP(chromeUrl);
    ctx = browser.contexts()[0] ?? (await browser.newContext());
  }
  const pages = user ? ctx.pages() : await sharedPages(browser, ctx);
  const origin = url && /^https?:/.test(url) ? new URL(url).origin : null;
  const page =
    (!newPage && ((origin && pages.find((p) => p.url().startsWith(origin))) ?? pages.find((p) => p.url() === 'about:blank') ?? pages[0])) ||
    (await ctx.newPage());
  const blocked = [];
  const route = async (r) => {
    if (!block.some((b) => r.request().url().includes(b))) return r.fallback();
    blocked.push(new URL(r.request().url()).pathname);
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  };
  const problems = [];
  const serverSide = new Map(); // problem line → time, for server log lines written around it
  const problem = (kind, text, url) => {
    if (ignoreErrors.some((p) => text.includes(p)) || problems.length >= 200) return;
    const line = `[${kind}] ${text.slice(0, 300)}`;
    problems.push(line);
    if (/^http\.5|^request\.failed/.test(kind)) serverSide.set(line, { t: Date.now(), url });
  };
  // Waits a moment so the server has written its log line, then adds up to 3 lines per server-side problem.
  const withLogs = async (list) => {
    if (![...serverSide.keys()].some((l) => list.includes(l))) return list;
    await sleep(800);
    return list.flatMap((l) => [l, ...(serverSide.has(l) ? logLinesNear(chromeUrl, serverSide.get(l).t, serverSide.get(l).url).map((x) => `    ↳ ${x}`) : [])]);
  };
  const onConsole = (m) => m.type() === 'error' && problem('console.error', m.text());
  const onPageError = (e) => problem('exception', firstLine(e));
  const onFailed = (r) => !/ERR_ABORTED|cancel/i.test(r.failure()?.errorText ?? '') && problem('request.failed', `${r.method()} ${r.url()} → ${r.failure()?.errorText}`, r.url());
  const onResponse = (r) => r.status() >= 400 && problem(`http.${r.status()}`, `${r.request().method()} ${r.url()}`, r.url());
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onFailed);
  page.on('response', onResponse);
  const output = [];
  const v = { ...vars };
  let mark = Date.now();
  let i = -1; // -1: opening url
  const t0 = Date.now();
  const scope = (t) => (t && typeof t === 'object' && t.frame ? page.frameLocator(t.frame) : page);
  try {
    if (block.length) await page.route('**/*', route);
    await page.bringToFront().catch(() => {});
    if (url) await page.goto(fill(url, v), { waitUntil: 'domcontentloaded' });
    for (i = 0; i < steps.length; i++) {
      const s = steps[i].action === 'mail' ? steps[i] : deepFill(steps[i], v);
      const timeout = s.timeout ?? stepTimeout;
      const opts = { timeout };
      const el = (t = s.target) => locate(scope(t), t);
      const before = Date.now();
      switch (s.action) {
        case 'goto': await page.goto(new URL(s.url, page.url() === 'about:blank' ? url : page.url()).href, { waitUntil: 'domcontentloaded', ...opts }); break;
        case 'click': await el().click({ ...opts, ...(s.double ? { clickCount: 2 } : {}), ...(s.button ? { button: s.button } : {}), ...(s.modifiers ? { modifiers: s.modifiers } : {}) }); break;
        case 'fill': await el().fill(s.text ?? '', opts); if (s.submit) await el().press('Enter', opts); break;
        case 'type': if (s.target) await el().click(opts); await page.keyboard.type(s.text ?? '', { delay: s.delay ?? 30 }); if (s.submit) await page.keyboard.press('Enter'); break;
        case 'press': if (s.target) await el().press(s.key, opts); else await page.keyboard.press(s.key); break;
        case 'select': await el().selectOption(s.value ?? { label: s.label }, opts); break;
        case 'check': await el().setChecked(s.checked ?? true, opts); break;
        case 'hover': await el().hover(opts); break;
        case 'drag': await el().dragTo(el(s.to), opts); break;
        case 'upload': await el().setInputFiles([].concat(s.files ?? []).map((f) => path.resolve(f)), opts); break;
        case 'scroll':
          if (s.target) await el().scrollIntoViewIfNeeded(opts);
          else await page.mouse.wheel(0, s.y ?? 600);
          break;
        case 'dialog': {
          // Arms a handler for the next alert/confirm/prompt/beforeunload, then the following step triggers it.
          const accept = s.accept ?? true;
          page.once('dialog', (d) => {
            output.push(`dialog (${d.type()}): "${d.message().slice(0, 200)}" → ${accept ? 'accepted' : 'dismissed'}`);
            (accept ? d.accept(s.text) : d.dismiss()).catch(() => {});
          });
          break;
        }
        case 'waitFor': await (s.target ? el() : page.getByText(s.text).first()).waitFor({ state: s.state ?? 'visible', ...opts }); break;
        case 'waitForUrl': await page.waitForURL((u) => (s.matches ? new RegExp(s.matches).test(u.href) : u.href.includes(s.contains ?? '')), opts); break;
        case 'wait': await sleep(s.ms ?? 1000); break;
        case 'expect': {
          const not = !!s.not;
          if (s.matches || s.contains) {
            const ok = (u) => (s.matches ? new RegExp(s.matches).test(u) : u.includes(s.contains));
            await until(async () => ({ ok: ok(page.url()) !== not, actual: page.url() }), timeout, `URL ${not ? 'not ' : ''}${s.matches ? `matching /${s.matches}/` : `containing "${s.contains}"`}`);
          } else if (s.count !== undefined) {
            await until(async () => { const n = await locateAll(scope(s.target), s.target).count(); return { ok: (n === s.count) !== not, actual: `${n}` }; }, timeout, `${not ? 'not ' : ''}${s.count} match(es) of ${JSON.stringify(s.target)}`);
          } else if (s.value !== undefined) {
            await until(async () => { const val = await el().inputValue({ timeout: 1000 }); return { ok: (val === s.value) !== not, actual: JSON.stringify(val) }; }, timeout, `value ${not ? 'not ' : ''}"${s.value}"`);
          } else if (s.target && s.text) {
            await until(async () => { const t = (await el().innerText({ timeout: 1000 })).trim(); return { ok: t.includes(s.text) !== not, actual: JSON.stringify(t.slice(0, 200)) }; }, timeout, `${JSON.stringify(s.target)} ${not ? 'not ' : ''}containing "${s.text}"`);
          } else if (s.target || s.text) {
            const loc = s.target ? el() : page.getByText(s.text).first();
            const want = not ? 'hidden' : (s.state ?? 'visible');
            await loc.waitFor({ state: want, ...opts }).catch(() => { throw new Error(`expected ${s.target ? JSON.stringify(s.target) : `text "${s.text}"`} to be ${want}`); });
          } else throw new Error('expect needs text, target (with count/value/text/state), matches or contains');
          break;
        }
        case 'snapshot': output.push(`snapshot at step ${i + 1} (${page.url()}):\n${await snapshot(s.target ? el() : scope(undefined), { maxChars: s.maxChars ?? 3000 }).catch(async () => snapshot(page, { maxChars: s.maxChars ?? 3000 }))}`); break;
        case 'screenshot': {
          const dir = screenshotDir ?? path.join(OUTPUT_DIR, 'dev');
          await fsp.mkdir(dir, { recursive: true });
          const file = s.path ? path.resolve(s.path) : path.join(dir, `run-step${i + 1}-${Date.now()}.png`);
          await (s.target ? el().screenshot({ path: file, ...opts }) : page.screenshot({ path: file, fullPage: !!s.fullPage }));
          output.push(`screenshot step ${i + 1}: ${file}`);
          break;
        }
        case 'mail': {
          const q = deepFill({ ...s, action: undefined }, v);
          const m = await latestMail({ mailpitUrl, to: q.to, subject: q.subject, since: new Date(mark - 2000).toISOString(), wait: (s.timeout ?? 30000) / 1000, codePattern: q.codePattern, linkPattern: q.linkPattern });
          if (!m) throw new Error(`no email${q.to ? ` to ${q.to}` : ''} in Mailpit (${mailpitUrl}) within ${(s.timeout ?? 30000) / 1000}s`);
          v[s.save ?? 'mail'] = { code: m.code, link: m.link, subject: m.Subject };
          if (!m.code && !m.link) throw new Error(`email "${m.Subject}" has no code or link`);
          break;
        }
        case 'totp': {
          if (!s.secret) throw new Error('totp needs secret (base32 or otpauth:// URI)');
          let t = totp(s.secret);
          if (t.remaining < 4) { await sleep(t.remaining * 1000 + 300); t = totp(s.secret); }
          v[s.save ?? 'totp'] = t.code;
          break;
        }
        default: throw new Error(`unknown action "${s.action}" (one of ${RUN_ACTIONS.join(', ')})`);
      }
      if (s.action !== 'mail' && s.action !== 'totp') mark = before;
    }
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    if (errors === 'fail' && problems.length) {
      const uniq = await withLogs([...new Set(problems)].slice(0, 15));
      throw new Error(`OK ${steps.length}/${steps.length} steps, but ${uniq.length} problem(s) during the run fail it (errors: "fail"):\n${uniq.join('\n')}\nat ${page.url()}`);
    }
    const got = Object.entries(v).filter(([k]) => !(k in vars)).map(([k, x]) => `${k}=${JSON.stringify(x)}`);
    const uniq = errors === 'ignore' ? [] : await withLogs([...new Set(problems)].slice(0, 15));
    return [
      `OK ${steps.length}/${steps.length} steps (${((Date.now() - t0) / 1000).toFixed(1)}s) → ${page.url()}${user ? ` as user "${user}"` : ''}`,
      ...notes,
      got.length ? `vars: ${got.join(' ')}` : '',
      block.length ? `blocked: ${blocked.length ? [...new Set(blocked)].join(', ') : 'nothing was called'} (only during this run; for later loads use chrome-devtools mock_network)` : '',
      uniq.length ? `${new Set(problems).size} problem(s) seen during the run:\n${uniq.join('\n')}` : '',
      ...output,
    ].filter(Boolean).join('\n');
  } catch (e) {
    if (/^OK \d+\/\d+ steps, but/.test(e.message)) throw e;
    let detail = '';
    try {
      const dir = screenshotDir ?? path.join(OUTPUT_DIR, 'dev');
      await fsp.mkdir(dir, { recursive: true });
      const shot = path.join(dir, `run-fail-${Date.now()}.png`);
      await page.screenshot({ path: shot });
      detail = `\nat ${page.url()}\n${await snapshot(page, { maxChars: 1500 })}\nscreenshot: ${shot}`;
      const uniq = await withLogs([...new Set(problems)].slice(0, 10));
      if (uniq.length) detail += `\nproblems during the run:\n${uniq.join('\n')}`;
    } catch {}
    throw new Error(`${i < 0 ? `opening ${url}` : `step ${i + 1}/${steps.length} (${stepName(steps[i])})`} failed: ${firstLine(e)}${detail}`);
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    page.off('requestfailed', onFailed);
    page.off('response', onResponse);
    if (block.length) await page.unroute('**/*', route).catch(() => {});
    // A shared-context run only disconnects: Chrome, its pages and the session stay for chrome-devtools. A named
    // user keeps its connection, or its isolated context would close.
    if (!user) await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- snippets for chrome-devtools

export const SNIPPETS = ['block-requests', 'unhide-file-input', 'scroll-container', 'devtools-bridge'];

export function devSnippet({ name, patterns = [], selector = 'main' }) {
  switch (name) {
    case 'block-requests':
      if (!patterns.length) throw new Error('block-requests needs patterns (URL substrings, e.g. ["/api/track"])');
      return [
        'Prefer chrome-devtools mock_network (needs --categoryNetworkMocks): it answers every later request too, e.g.',
        ...patterns.map((p) => `  mock_network { route: "*${p}*", body: "{}" }`),
        '',
        `Without it: navigate_page with this initScript (runs before the page's own scripts on that load; fetch/XHR/sendBeacon to ${patterns.join(', ')} get an empty 200):`,
        '',
        `(() => { const block = ${JSON.stringify(patterns)}; const hit = (u) => block.some((b) => String(u).includes(b));
  const f = window.fetch; window.fetch = (i, o) => hit(i?.url ?? i) ? Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) : f(i, o);
  const o = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u, ...r) { if (hit(u)) u = 'data:application/json,{}'; return o.call(this, m, u, ...r); };
  const b = navigator.sendBeacon?.bind(navigator); if (b) navigator.sendBeacon = (u, d) => hit(u) ? true : b(u, d); })();`,
        '',
        'The initScript applies to that navigation only: pass it again on every navigate_page. Check with list_network_requests.',
      ].join('\n');
    case 'unhide-file-input':
      return [
        'evaluate_script, then take_snapshot and upload_file on the now-visible input (chrome-devtools only reads files under its allowed roots, usually the repo). dev_run upload does this without unhiding:',
        '',
        `() => { const els = [...document.querySelectorAll('input[type=file]')]; for (const el of els) { el.hidden = false; el.style.cssText = 'display:block!important;position:static!important;opacity:1!important;width:200px;height:30px;visibility:visible!important'; el.removeAttribute('aria-hidden'); } return els.length; }`,
      ].join('\n');
    case 'scroll-container':
      return [
        `For pages that scroll inside an element (fullPage screenshots miss what is below its fold), step through "${selector}" with evaluate_script and take a screenshot after each:`,
        '',
        `() => { const m = document.querySelector(${JSON.stringify(selector)}); if (!m) return 'not found'; const before = m.scrollTop; m.scrollTop += m.clientHeight * 0.9; return { scrollTop: m.scrollTop, scrollHeight: m.scrollHeight, moved: m.scrollTop !== before }; }`,
      ].join('\n');
    case 'devtools-bridge':
      return [
        'The app can hand the agent its own debug tools (app state, feature flags, seeding) through chrome-devtools third-party developer tools.',
        'Start chrome-devtools with --categoryExperimentalThirdParty, add a dev-only module like examples/devtools-bridge.js (in the takeone repo) to the app,',
        'then on a page of the app: list_3p_developer_tools, and execute_3p_developer_tool { toolName, params: "<JSON>" }.',
        'Tools exist only on pages that registered them and are gone after a navigation until the app registers them again.',
      ].join('\n');
    default:
      throw new Error(`unknown snippet "${name}"; one of ${SNIPPETS.join(', ')}`);
  }
}
