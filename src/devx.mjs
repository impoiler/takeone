// More dev-environment tools for the DevTools Chrome: saved login states, emulation that chrome-devtools' `emulate`
// lacks (timezone, locale, permissions, clock, idle), a session-wide error watcher with HAR export, screenshot diffs
// against baselines, TOTP codes, and turning a dev_run into a takeone video plan. All generic: names, origins, secrets
// and baselines come from the caller.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { keeper, withCdp, withPage } from './cdp.mjs';
import { OUTPUT_DIR, DEFAULT_CHROME_URL, chromeVersion, trimUrl } from './devenv.mjs';

const STATES_DIR = path.join(OUTPUT_DIR, 'states');
const BASELINES_DIR = path.join(OUTPUT_DIR, 'baselines');

async function needChrome(chromeUrl) {
  if (!(await chromeVersion(chromeUrl))) throw new Error(`no Chrome on ${chromeUrl}: ask the user to start their debug Chrome, or call dev_chrome_start`);
}

const originOf = (u) => {
  try {
    const o = new URL(u).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
};

async function pageOrigins(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return [...new Set(targetInfos.filter((t) => t.type === 'page').map((t) => originOf(t.url)).filter((o) => o && /^https?:/.test(o)))];
}

// ---------------------------------------------------------------- dev_state: save / load / clear logins

const safeName = (n) => {
  if (!/^[\w.-]{1,64}$/.test(n ?? '')) throw new Error(`state name "${n}" must be letters, digits, ".", "_" or "-"`);
  return n;
};
export const statePath = (name) => path.join(STATES_DIR, `${safeName(name)}.json`);

const toPwCookie = (c) => ({
  name: c.name,
  value: c.value,
  domain: c.domain,
  path: c.path,
  expires: c.session ? -1 : c.expires,
  httpOnly: c.httpOnly,
  secure: c.secure,
  sameSite: c.sameSite ?? 'Lax',
});

const readLocalStorage = (cdp, sid) =>
  cdp.send('Runtime.evaluate', { expression: 'Object.entries(localStorage).map(([name, value]) => ({ name, value }))', returnByValue: true }, sid).then((r) => r.result.value ?? []);

/**
 * Same file format as Playwright's storageState, so a saved state also works as takeone_create's storageState.
 * localStorage is read from open tabs on each origin (default: every http(s) origin open now).
 */
export async function devState({ action, name, origins, user, chromeUrl = DEFAULT_CHROME_URL }) {
  chromeUrl = trimUrl(chromeUrl);
  if (action === 'close-user') {
    const { closeUsers } = await import('./dev.mjs');
    const closed = await closeUsers(name, chromeUrl);
    return closed.length ? `closed user context(s) ${closed.join(', ')} (their cookies and tabs are gone)` : `no live user${name ? ` "${name}"` : 's'}`;
  }
  if (action === 'save' && user) {
    const { userStorageState } = await import('./dev.mjs');
    const st = await userStorageState(user, chromeUrl);
    const file = statePath(name ?? user);
    await fsp.mkdir(STATES_DIR, { recursive: true });
    await fsp.writeFile(file, JSON.stringify(st, null, 1), { mode: 0o600 });
    return `saved user "${user}" as state "${name ?? user}": ${st.cookies.length} cookies, localStorage for ${st.origins.map((o) => o.origin).join(', ') || 'no origin'} → ${file}\nIt holds live session tokens: keep it out of git.`;
  }
  if (action === 'list') {
    const files = fs.existsSync(STATES_DIR) ? fs.readdirSync(STATES_DIR).filter((f) => f.endsWith('.json')) : [];
    if (!files.length) return `no saved states in ${STATES_DIR}`;
    return files
      .map((f) => {
        const p = path.join(STATES_DIR, f);
        const s = JSON.parse(fs.readFileSync(p, 'utf8'));
        const age = Math.round((Date.now() - fs.statSync(p).mtimeMs) / 60e3);
        return `${f.replace(/\.json$/, '')}: ${s.cookies.length} cookies, localStorage for ${s.origins.map((o) => o.origin).join(', ') || 'no origin'} (${age < 120 ? `${age}m` : `${Math.round(age / 60)}h`} old) → ${p}`;
      })
      .join('\n');
  }
  if (action === 'delete') {
    await fsp.rm(statePath(name), { force: true });
    return `deleted state ${name}`;
  }
  await needChrome(chromeUrl);

  if (action === 'save') {
    const file = statePath(name);
    return withCdp(chromeUrl, async (cdp) => {
      const { cookies } = await cdp.send('Storage.getCookies');
      const want = origins?.length ? origins.map(originOf).filter(Boolean) : await pageOrigins(cdp);
      const out = [];
      for (const origin of want) {
        try {
          const items = await withPage(cdp, origin, async (sid, t) => {
            if (originOf(t.url) !== origin) return null;
            return readLocalStorage(cdp, sid);
          });
          if (items?.length) out.push({ origin, localStorage: items });
        } catch {}
      }
      const state = { cookies: cookies.map(toPwCookie), origins: out };
      await fsp.mkdir(STATES_DIR, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(state, null, 1), { mode: 0o600 });
      const missing = want.filter((o) => !out.some((x) => x.origin === o));
      return [
        `saved state "${name}": ${cookies.length} cookies, localStorage for ${out.map((o) => `${o.origin} (${o.localStorage.length} keys)`).join(', ') || 'no origin'} → ${file}`,
        missing.length ? `no localStorage read for ${missing.join(', ')} (no open tab there, or it is empty)` : '',
        'It holds live session tokens: keep it out of git. Also usable as takeone_create storageState.',
      ].filter(Boolean).join('\n');
    });
  }

  if (action === 'load') {
    const file = statePath(name);
    if (!fs.existsSync(file)) throw new Error(`no state "${name}" (${file}); save one with dev_state save first`);
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return withCdp(chromeUrl, async (cdp) => {
      await cdp.send('Storage.setCookies', {
        cookies: state.cookies.map((c) => ({ ...c, expires: c.expires > 0 ? c.expires : undefined, sameSite: c.sameSite })),
      });
      const done = [];
      for (const o of state.origins ?? []) {
        // DOMStorage needs a document on the origin: use an open tab there, else a short-lived background tab.
        const { targetInfos } = await cdp.send('Target.getTargets');
        let temp = null;
        if (!targetInfos.some((t) => t.type === 'page' && originOf(t.url) === o.origin)) {
          temp = (await cdp.send('Target.createTarget', { url: o.origin, background: true })).targetId;
          await new Promise((r) => setTimeout(r, 1500));
        }
        try {
          await withPage(cdp, o.origin, async (sid) => {
            await cdp.send('Runtime.evaluate', {
              expression: `(${(items) => {
                for (const { name, value } of items) localStorage.setItem(name, value);
              }})(${JSON.stringify(o.localStorage)})`,
            }, sid);
          });
          done.push(o.origin);
        } finally {
          if (temp) await cdp.send('Target.closeTarget', { targetId: temp }).catch(() => {});
        }
      }
      return `loaded state "${name}": ${state.cookies.length} cookies${done.length ? `, localStorage for ${done.join(', ')}` : ''}. Reload open tabs (navigate_page reload) for the app to pick it up.`;
    });
  }

  if (action === 'clear') {
    return withCdp(chromeUrl, async (cdp) => {
      const list = origins?.length ? origins.map(originOf).filter(Boolean) : await pageOrigins(cdp);
      if (!list.length) throw new Error('nothing to clear: pass origins, or open the app first');
      // Storage.clearDataForOrigin fails on the browser session ("Internal error"); a page session works.
      await withPage(cdp, null, async (sid) => {
        for (const origin of list) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }, sid);
      });
      // clearDataForOrigin leaves cookies set for a parent domain (e.g. .example.com); remove those too.
      const hosts = list.map((o) => new URL(o).hostname);
      const { cookies } = await cdp.send('Storage.getCookies');
      const hit = cookies.filter((c) => hosts.some((h) => h === c.domain.replace(/^\./, '') || h.endsWith(c.domain.startsWith('.') ? c.domain : `.${c.domain}`)));
      for (const c of hit) await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }).catch(() => {});
      return `cleared cookies, storage, IndexedDB, caches and service workers for ${list.join(', ')}${hit.length ? ` (+${hit.length} parent-domain cookies)` : ''}. Reload the tab to start signed out.`;
    });
  }
  throw new Error(`unknown action "${action}" (save, load, clear, list, delete, close-user)`);
}

// ---------------------------------------------------------------- dev_emulate

const emu = new Map(); // chromeUrl → settings

const clockScript = (offset, freezeAt) => `(() => {
  const g = globalThis;
  if (!g.__takeoneClock) {
    const D = Date, C = (g.__takeoneClock = { D, now: D.now.bind(D) });
    function FakeDate(...a) { if (!new.target) return new C.D(C.t()).toString(); return a.length ? new C.D(...a) : new C.D(C.t()); }
    FakeDate.prototype = D.prototype; FakeDate.now = () => C.t(); FakeDate.parse = D.parse; FakeDate.UTC = D.UTC;
    Object.setPrototypeOf(FakeDate, D); g.Date = FakeDate;
  }
  const C = g.__takeoneClock;
  C.t = ${freezeAt == null ? `() => C.now() + ${offset}` : `() => ${freezeAt}`};
})();`;

const langScript = (locale) => `(() => { const l = ${JSON.stringify(locale)};
  Object.defineProperty(Navigator.prototype, 'language', { get: () => l, configurable: true });
  Object.defineProperty(Navigator.prototype, 'languages', { get: () => [l, l.split('-')[0]], configurable: true }); })();`;

function emuSetup(s) {
  return async (sid, cdp) => {
    if (s.timezone) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: s.timezone }, sid);
    if (s.locale) {
      await cdp.send('Emulation.setLocaleOverride', { locale: s.locale }, sid);
      await cdp.send('Network.enable', {}, sid);
      await cdp.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': `${s.locale},${s.locale.split('-')[0]};q=0.9` } }, sid);
    }
    if (s.idle) await cdp.send('Emulation.setIdleOverride', { isUserActive: s.idle === 'active', isScreenUnlocked: s.idle !== 'locked' }, sid);
    const scripts = [];
    if (s.locale) scripts.push(langScript(s.locale));
    if (s.clock) scripts.push(clockScript(s.clock.offset, s.clock.freezeAt));
    if (scripts.length) {
      const src = scripts.join('\n');
      await cdp.send('Page.enable', {}, sid);
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: src }, sid);
      await cdp.send('Runtime.evaluate', { expression: src }, sid);
    }
  };
}

function describeEmu(s) {
  const parts = [];
  if (s.timezone) parts.push(`timezone ${s.timezone}`);
  if (s.locale) parts.push(`locale ${s.locale}`);
  if (s.idle) parts.push(`idle ${s.idle}`);
  if (s.clock) parts.push(s.clock.freezeAt != null ? `clock frozen at ${new Date(s.clock.freezeAt).toISOString()}` : `clock ${s.clock.offset >= 0 ? '+' : ''}${Math.round(s.clock.offset / 1000)}s (now ${new Date(Date.now() + s.clock.offset).toISOString()})`);
  if (s.permissions) parts.push(`permissions ${Object.entries(s.permissions.set).map(([k, v]) => `${k}=${v}`).join(' ')} on ${s.permissions.origin}`);
  return parts.join(', ');
}

/** True while dev_emulate holds overrides on this Chrome (for dev_status). */
export const emulationSummary = (chromeUrl = DEFAULT_CHROME_URL) => {
  const s = emu.get(trimUrl(chromeUrl));
  return s && keeper(trimUrl(chromeUrl)).has('emulate') ? describeEmu(s) : '';
};

export async function devEmulate({ timezone, locale, permissions, origin, clock, idle, reset = false, chromeUrl = DEFAULT_CHROME_URL }) {
  chromeUrl = trimUrl(chromeUrl);
  await needChrome(chromeUrl);
  const k = keeper(chromeUrl);
  const prev = emu.get(chromeUrl) ?? {};
  if (reset) {
    emu.delete(chromeUrl);
    if (prev.permissions) await withCdp(chromeUrl, (c) => c.send('Browser.resetPermissions')).catch(() => {});
    k.drop('emulate');
    return 'emulation reset: timezone, locale, idle, clock and permissions are back to normal on new loads. Reload open tabs to clear page-level overrides.';
  }
  const s = { ...prev };
  if (timezone !== undefined) s.timezone = timezone || undefined;
  if (locale !== undefined) s.locale = locale || undefined;
  if (idle !== undefined) s.idle = idle || undefined;
  if (clock) {
    if (clock.reset) s.clock = undefined;
    else {
      const offset = clock.set ? Date.parse(clock.set) - Date.now() : (s.clock?.offset ?? 0) + (clock.shift ?? 0) * 1000;
      if (Number.isNaN(offset)) throw new Error(`clock.set "${clock.set}" is not a date`);
      s.clock = { offset, freezeAt: clock.freeze ? Date.now() + offset : null };
    }
  }
  const cdp = await k.use('emulate', { setup: emuSetup(s) });
  if (permissions && Object.keys(permissions).length) {
    const o = originOf(origin ?? '') ?? (await pageOrigins(cdp))[0];
    if (!o) throw new Error('permissions need origin (or an open tab on the app)');
    for (const [name, setting] of Object.entries(permissions)) await cdp.send('Browser.setPermission', { permission: { name }, setting, origin: o });
    s.permissions = { origin: o, set: { ...(s.permissions?.origin === o ? s.permissions.set : {}), ...permissions } };
  }
  emu.set(chromeUrl, s);
  return `emulating ${describeEmu(s) || 'nothing'} on every tab (open and new) while the takeone server runs. Clock and locale scripts apply to open pages now and to every load after; reload if the app read them at startup.`;
}

// ---------------------------------------------------------------- dev_watch: console errors, exceptions, failed requests, HAR

const watches = new Map(); // chromeUrl → watch

function newWatch(opts) {
  return { opts, startedAt: Date.now(), since: Date.now(), events: [], requests: new Map(), entries: [], streams: new Map(), logs: [] };
}

// ------------------------------------------------ server logs: tail files or command output while watching

const DEFAULT_LOG_PATTERN = '\\b(error|exception|traceback|panic|fatal|unhandled|uncaught|stack trace)\\b|\\s5\\d\\d\\s';
const MAX_LOG_LINES = 5000;

function startLog(src, pattern) {
  const log = { name: src.name ?? src.file ?? src.command?.[0] ?? 'log', lines: [], partial: '', stop: () => {}, note: '' };
  const re = new RegExp(src.pattern ?? pattern ?? DEFAULT_LOG_PATTERN, 'i');
  const add = (chunk) => {
    const parts = (log.partial + chunk).split(/\r?\n/);
    log.partial = parts.pop();
    const t = Date.now();
    for (const text of parts) {
      if (!text.trim()) continue;
      log.lines.push({ t, text: text.slice(0, 500), error: re.test(text) });
      if (log.lines.length > MAX_LOG_LINES) log.lines.splice(0, log.lines.length - MAX_LOG_LINES);
    }
  };
  if (src.file) {
    const file = path.resolve(src.file);
    let offset = fs.existsSync(file) ? fs.statSync(file).size : 0; // only lines written from now on
    const timer = setInterval(() => {
      try {
        const size = fs.statSync(file).size;
        if (size < offset) offset = 0; // rotated or truncated
        if (size === offset) return;
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(Math.min(size - offset, 4 << 20));
        fs.readSync(fd, buf, 0, buf.length, offset);
        fs.closeSync(fd);
        offset += buf.length;
        add(buf.toString('utf8'));
      } catch (e) {
        log.note = `cannot read ${file} (${e.code ?? e.message})`;
      }
    }, 400);
    timer.unref();
    log.stop = () => clearInterval(timer);
    log.source = file;
  } else if (src.command?.length) {
    // argv, no shell: e.g. ["docker", "logs", "-f", "--since", "1s", "api"]
    const child = spawn(src.command[0], src.command.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], cwd: src.cwd });
    child.stdout.on('data', (d) => add(d.toString()));
    child.stderr.on('data', (d) => add(d.toString()));
    child.on('error', (e) => (log.note = `cannot run ${src.command[0]}: ${e.code ?? e.message}`));
    child.on('exit', (code) => (log.note ||= `exited with code ${code}`));
    log.stop = () => child.kill();
    log.source = src.command.join(' ');
  } else throw new Error(`log source needs file or command: ${JSON.stringify(src)}`);
  return log;
}

/** Server log lines written around time t (3s before to 1.5s after), error lines first; [] when not tailing logs. */
export function logLinesNear(chromeUrl, t, url) {
  const w = watches.get(trimUrl(chromeUrl));
  return w?.logs.length ? logLinesFor(w, t, url) : [];
}

// ------------------------------------------------ streams: WebSocket, EventSource, streamed fetch (SSE / NDJSON)

const STREAM_MIME = /text\/event-stream|ndjson|jsonl|stream\+json/i;
const ERRORISH = /"(type|event|status)"\s*:\s*"(error|failed|failure)"|"error"\s*:\s*("[^"]|\{)|^event:\s*error/im;

function streamOf(w, key, init) {
  let st = w.streams.get(key);
  if (!st) {
    if (w.streams.size >= 500) return null;
    st = { msgs: 0, sent: 0, bytes: 0, chunks: 0, opened: Date.now(), last: Date.now(), ended: null, endReason: null, errors: 0, tail: [], ...init };
    w.streams.set(key, st);
  }
  return st;
}

function streamMessage(w, st, text, push) {
  st.msgs++;
  st.last = Date.now();
  if (st.tail.length >= 3) st.tail.shift();
  st.tail.push(text.slice(0, 200));
  if (ERRORISH.test(text)) {
    st.errors++;
    push({ kind: `stream.error`, text: `${st.kind} ${st.url.slice(0, 150)} sent: ${text.slice(0, 250)}`, page: st.page });
  }
}

/** Splits streamed fetch bytes into messages: SSE events (blank-line separated) or NDJSON lines. */
function streamChunk(w, st, data, push) {
  st.buf = (st.buf ?? '') + data;
  const sse = st.mime?.includes('event-stream');
  const parts = st.buf.split(sse ? /\r?\n\r?\n/ : /\r?\n/);
  st.buf = parts.pop();
  for (const p of parts) if (p.trim()) streamMessage(w, st, p.trim(), push);
}


const MAX_EVENTS = 2000;
const MAX_ENTRIES = 5000;

function watchFeature(w) {
  const push = (e) => {
    if (w.opts.ignore?.some((p) => (e.text + ' ' + (e.url ?? '')).includes(p))) return;
    if (w.events.length < MAX_EVENTS) w.events.push({ t: Date.now(), ...e });
  };
  const fmtArg = (a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.description ?? a.unserializableValue ?? a.type));
  return {
    setup: async (sid, cdp) => {
      await cdp.send('Runtime.enable', {}, sid);
      await cdp.send('Log.enable', {}, sid);
      await cdp.send('Network.enable', {}, sid);
    },
    onEvent: (method, p, sid, sess, cdp) => {
      if (!sess) return;
      const page = sess.url;
      const key = `${sid}:${p.requestId}`;
      switch (method) {
        case 'Network.webSocketCreated':
          streamOf(w, key, { kind: 'ws', url: p.url, page });
          break;
        case 'Network.webSocketHandshakeResponseReceived': {
          const st = w.streams.get(key);
          if (st && p.response.status !== 101) push({ kind: 'ws.handshake', text: `${st.url} → ${p.response.status}`, page });
          break;
        }
        case 'Network.webSocketFrameReceived':
        case 'Network.webSocketFrameSent': {
          const st = w.streams.get(key);
          if (!st) break;
          const d = p.response.opcode === 1 ? p.response.payloadData : `<binary ${p.response.payloadData.length}b>`;
          st.bytes += p.response.payloadData.length;
          if (method === 'Network.webSocketFrameSent') {
            st.sent++;
            st.last = Date.now();
          } else streamMessage(w, st, d, push);
          break;
        }
        case 'Network.webSocketFrameError': {
          const st = w.streams.get(key);
          if (st) st.errors++;
          push({ kind: 'ws.error', text: `${st?.url ?? 'WebSocket'}: ${p.errorMessage}`, page });
          break;
        }
        case 'Network.webSocketClosed': {
          const st = w.streams.get(key);
          if (st) {
            st.ended = Date.now();
            st.endReason = 'closed';
          }
          break;
        }
        case 'Network.eventSourceMessageReceived': {
          const r = w.requests.get(key);
          const st = streamOf(w, key, { kind: 'sse', url: r?.req.url ?? '?', page });
          if (!st) break;
          st.bytes += p.data.length;
          if (p.eventName === 'error') {
            st.errors++;
            push({ kind: 'stream.error', text: `sse ${st.url.slice(0, 150)} event "error": ${p.data.slice(0, 250)}`, page });
            st.msgs++;
          } else streamMessage(w, st, `${p.eventName && p.eventName !== 'message' ? `event: ${p.eventName} ` : ''}${p.data}`, push);
          break;
        }
        case 'Network.dataReceived': {
          const st = w.streams.get(key);
          if (!st || st.kind === 'sse') break;
          st.chunks++;
          st.bytes += p.dataLength;
          st.last = Date.now();
          if (p.data) streamChunk(w, st, Buffer.from(p.data, 'base64').toString('utf8'), push);
          break;
        }
        case 'Runtime.exceptionThrown': {
          const d = p.exceptionDetails;
          push({ kind: 'exception', text: (d.exception?.description ?? d.text ?? 'exception').split('\n').slice(0, 3).join(' | '), url: d.url, page });
          break;
        }
        case 'Runtime.consoleAPICalled':
          if (p.type === 'error' || p.type === 'assert' || (w.opts.warnings && p.type === 'warning')) {
            const top = p.stackTrace?.callFrames?.[0];
            push({ kind: `console.${p.type}`, text: p.args.map(fmtArg).join(' ').slice(0, 400), url: top ? `${top.url}:${top.lineNumber + 1}` : undefined, page });
          }
          break;
        case 'Log.entryAdded':
          if (p.entry.level === 'error' || (w.opts.warnings && p.entry.level === 'warning')) {
            if (p.entry.source === 'network') break; // the request itself is reported below
            push({ kind: `log.${p.entry.source}`, text: p.entry.text.slice(0, 400), url: p.entry.url, page });
          }
          break;
        case 'Network.requestWillBeSent': {
          const prev = w.requests.get(key);
          if (prev && p.redirectResponse) finishEntry(w, prev, p.redirectResponse);
          w.requests.set(key, { started: p.wallTime * 1000, ts: p.timestamp, req: p.request, type: p.type, page });
          break;
        }
        case 'Network.responseReceived': {
          const r = w.requests.get(key);
          if (r) r.res = p.response;
          if (r && STREAM_MIME.test(p.response.mimeType ?? '') && p.type !== 'EventSource' && w.streams.size < 500) {
            const st = streamOf(w, key, { kind: 'fetch-stream', url: r.req.url, page, mime: p.response.mimeType });
            // Ask Chrome to hand over the bytes as they arrive (dataReceived.data), so messages can be read.
            cdp?.send('Network.streamResourceContent', { requestId: p.requestId }, sid)
              .then((x) => x?.bufferedData && streamChunk(w, st, Buffer.from(x.bufferedData, 'base64').toString('utf8'), push))
              .catch(() => (st.countOnly = true));
          }
          break;
        }
        case 'Network.loadingFinished':
        case 'Network.loadingFailed': {
          const r = w.requests.get(key);
          const st = w.streams.get(key);
          if (st && !st.ended) {
            st.ended = Date.now();
            st.endReason = method === 'Network.loadingFailed' ? (p.canceled ? 'canceled' : p.errorText) : 'finished';
            if (st.buf?.trim()) streamMessage(w, st, st.buf.trim(), push);
            st.buf = '';
            // A short stream can finish before streamResourceContent takes effect: read the whole body instead.
            if (method === 'Network.loadingFinished' && st.kind === 'fetch-stream' && !st.msgs && cdp) {
              cdp.send('Network.getResponseBody', { requestId: p.requestId }, sid)
                .then((b) => {
                  streamChunk(w, st, b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body, push);
                  if (st.buf?.trim()) streamMessage(w, st, st.buf.trim(), push);
                  st.buf = '';
                })
                .catch(() => {});
            }
            if (method === 'Network.loadingFailed' && !p.canceled && !/ERR_ABORTED/.test(p.errorText ?? '')) {
              push({ kind: 'stream.broken', text: `${st.kind} ${st.url.slice(0, 150)} broke after ${st.msgs} message(s), ${Math.round((st.ended - st.opened) / 1000)}s: ${p.errorText}`, page: st.page, reqUrl: st.url });
            }
          }
          if (!r) break;
          w.requests.delete(key);
          r.end = p.timestamp;
          r.size = p.encodedDataLength;
          if (method === 'Network.loadingFailed') {
            r.failed = p.canceled ? 'canceled' : p.blockedReason ? `blocked:${p.blockedReason}` : p.errorText;
            if (!p.canceled && !/ERR_ABORTED/.test(p.errorText ?? '')) push({ kind: 'request.failed', text: `${r.req.method} ${r.req.url.slice(0, 200)} → ${r.failed}`, page, reqUrl: r.req.url });
          } else if (r.res?.status >= 400 && !w.opts.ignoreStatus?.includes(r.res.status)) {
            push({ kind: `http.${r.res.status}`, text: `${r.req.method} ${r.req.url.slice(0, 200)} → ${r.res.status} ${r.res.statusText ?? ''}`.trim(), page, reqUrl: r.req.url });
          }
          finishEntry(w, r, r.res);
          break;
        }
      }
    },
  };
}

function finishEntry(w, r, res) {
  if (!w.opts.har || w.entries.length >= MAX_ENTRIES) return;
  const hdrs = (h = {}) => Object.entries(h).map(([name, value]) => ({ name, value: String(value) }));
  const time = r.end && r.ts ? Math.max(0, (r.end - r.ts) * 1000) : 0;
  w.entries.push({
    startedDateTime: new Date(r.started).toISOString(),
    time,
    _resourceType: r.type,
    _error: r.failed,
    _page: r.page,
    request: { method: r.req.method, url: r.req.url, httpVersion: res?.protocol ?? '', headers: hdrs(r.req.headers), queryString: [], cookies: [], headersSize: -1, bodySize: r.req.postData?.length ?? 0, ...(r.req.postData ? { postData: { mimeType: r.req.headers?.['Content-Type'] ?? '', text: r.req.postData.slice(0, 10000) } } : {}) },
    response: { status: res?.status ?? 0, statusText: res?.statusText ?? '', httpVersion: res?.protocol ?? '', headers: hdrs(res?.headers), cookies: [], content: { size: r.size ?? 0, mimeType: res?.mimeType ?? '' }, redirectURL: res?.headers?.location ?? res?.headers?.Location ?? '', headersSize: -1, bodySize: r.size ?? -1 },
    cache: {},
    timings: { send: 0, wait: time, receive: 0 },
  });
}

function streamLines(w, { stallSeconds = 30, max = 10 } = {}) {
  const now = Date.now();
  const rows = [...w.streams.values()]
    .filter((st) => !st.ended || st.ended >= w.since)
    .map((st) => {
      const flags = [];
      if (st.endReason && !['finished', 'closed', 'canceled'].includes(st.endReason)) flags.push(`BROKE: ${st.endReason}`);
      if (st.errors) flags.push(`${st.errors} error message(s)`);
      if (st.ended && st.endReason !== 'canceled' && !st.msgs && !st.chunks) flags.push('ended with no messages');
      if (!st.ended && now - st.last > stallSeconds * 1000) flags.push(`STALLED: nothing for ${Math.round((now - st.last) / 1000)}s`);
      const dur = Math.round(((st.ended ?? now) - st.opened) / 1000);
      const count = st.kind === 'ws' ? `${st.msgs} in / ${st.sent} out` : st.countOnly && !st.msgs ? `${st.chunks} chunks` : `${st.msgs} msg`;
      const state = st.ended ? `${st.endReason} after ${dur}s` : `open ${dur}s`;
      const tail = flags.length && st.tail.length ? `\n    last: ${st.tail.map((t) => JSON.stringify(t)).join(' | ')}` : '';
      return { bad: flags.length > 0, text: `${flags.length ? '!! ' : ''}[${st.kind}] ${st.url.slice(0, 120)}  ${count}, ${state}${flags.length ? `  ${flags.join('; ')}` : ''}${tail}` };
    })
    .sort((a, b) => b.bad - a.bad);
  if (!rows.length) return [];
  const bad = rows.filter((r) => r.bad).length;
  return [`streams (${rows.length}${bad ? `, ${bad} with problems` : ''}):`, ...rows.slice(0, max).map((r) => `  ${r.text}`), ...(rows.length > max ? [`  … ${rows.length - max} more`] : [])];
}

function logSection(w) {
  const out = [];
  for (const l of w.logs) {
    const errs = l.lines.filter((x) => x.t >= w.since && x.error);
    const all = l.lines.filter((x) => x.t >= w.since).length;
    out.push(`server log ${l.name} (${l.source}): ${all} line(s), ${errs.length} error line(s)${l.note ? `; ${l.note}` : ''}`);
    for (const x of errs.slice(-8)) out.push(`  ${x.text}`);
  }
  return out;
}

function watchReport(w, { clear = false, max = 30, stallSeconds } = {}) {
  const evs = w.events.filter((e) => e.t >= w.since);
  const groups = new Map();
  for (const e of evs) {
    const key = `${e.kind} ${e.text}`;
    const g = groups.get(key) ?? { ...e, n: 0 };
    g.n++;
    g.t = e.t;
    groups.set(key, g);
  }
  const byKind = {};
  for (const e of evs) byKind[e.kind.split('.')[0]] = (byKind[e.kind.split('.')[0]] ?? 0) + 1;
  const secs = Math.round((Date.now() - w.since) / 1000);
  const head = evs.length
    ? `${evs.length} problem(s) in the last ${secs}s: ${Object.entries(byKind).map(([k, n]) => `${n} ${k}`).join(', ')}`
    : `no console errors, exceptions, failed requests or stream errors in the last ${secs}s`;
  const lines = [];
  for (const g of [...groups.values()].slice(0, max)) {
    lines.push(`${g.n > 1 ? `${g.n}× ` : ''}[${g.kind}] ${g.text}${g.url ? `  (${g.url})` : ''}${g.page ? `  on ${g.page}` : ''}`);
    if (w.logs.length && /^http\.5|^request\.failed|^stream\.broken/.test(g.kind)) {
      for (const l of logLinesFor(w, g.t, g.reqUrl)) lines.push(`    ↳ ${l}`);
    }
  }
  if (groups.size > max) lines.push(`… ${groups.size - max} more`);
  const extra = [...streamLines(w, { stallSeconds: stallSeconds ?? w.opts.stallSeconds }), ...logSection(w)];
  if (clear) w.since = Date.now();
  return [head, ...lines, ...(extra.length ? ['', ...extra] : [])].join('\n');
}

/**
 * Server log lines for a request at time t: lines in the window that mention its path first; otherwise error lines
 * written around the same moment, marked as matched by time only (they may belong to another request).
 */
function logLinesFor(w, t, url) {
  const near = w.logs.flatMap((l) => l.lines.filter((x) => x.t >= t - 3000 && x.t <= t + 1500).map((x) => ({ ...x, name: l.name })));
  let pathname = null;
  try {
    pathname = url ? new URL(url).pathname : null;
  } catch {}
  const byPath = pathname && pathname !== '/' ? near.filter((x) => x.text.includes(pathname)) : [];
  if (byPath.length) return [...byPath.filter((x) => x.error), ...byPath.filter((x) => !x.error)].slice(0, 3).map((x) => `${x.name}: ${x.text}`);
  return near.filter((x) => x.error).slice(0, 2).map((x) => `${x.name} (same time, path not in line): ${x.text}`);
}

async function writeHar(w, file) {
  const out = file ?? path.join(OUTPUT_DIR, 'dev', `session-${new Date(w.startedAt).toISOString().replace(/[:.]/g, '-')}.har`);
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const har = { log: { version: '1.2', creator: { name: 'takeone dev_watch', version: '1' }, pages: [], entries: w.entries } };
  await fsp.writeFile(out, JSON.stringify(har));
  return out;
}

export const watchSummary = (chromeUrl = DEFAULT_CHROME_URL) => {
  const u = trimUrl(chromeUrl);
  const w = watches.get(u);
  if (!w || !keeper(u).has('watch')) return '';
  const n = w.events.filter((e) => e.t >= w.since).length;
  const open = [...w.streams.values()].filter((st) => !st.ended).length;
  return `watching since ${Math.round((Date.now() - w.startedAt) / 1000)}s ago: ${n} problem(s) unreported${open ? `, ${open} open stream(s)` : ''}${w.logs.length ? `, tailing ${w.logs.map((l) => l.name).join(', ')}` : ''}${w.opts.har ? `, ${w.entries.length} requests for the HAR` : ''}`;
};

export async function devWatch({ action, ignore, ignoreStatus, warnings = false, har = false, clear = true, harPath, logs = [], logPattern, stallSeconds, chromeUrl = DEFAULT_CHROME_URL }) {
  chromeUrl = trimUrl(chromeUrl);
  const k = keeper(chromeUrl);
  if (action === 'start') {
    await needChrome(chromeUrl);
    const old = watches.get(chromeUrl);
    old?.logs.forEach((l) => l.stop());
    const w = newWatch({ ignore, ignoreStatus, warnings, har, stallSeconds: stallSeconds ?? 30 });
    w.logs = logs.map((src) => startLog(src, logPattern));
    watches.set(chromeUrl, w);
    await k.use('watch', watchFeature(w));
    return `watching every tab of ${chromeUrl} (open and new): uncaught exceptions, console.error${warnings ? '/warn' : ''}, failed and 4xx/5xx requests, WebSocket/SSE/streamed responses${har ? ', plus every request for a HAR' : ''}${w.logs.length ? `; tailing server logs ${w.logs.map((l) => `${l.name} (${l.source})`).join(', ')}` : ''}. Get them with dev_watch report; dev_watch stop ends it.`;
  }
  const w = watches.get(chromeUrl);
  if (!w || !k.has('watch')) {
    watches.delete(chromeUrl);
    return 'not watching (the takeone server restarted or dev_watch start was never called): call dev_watch start';
  }
  if (action === 'report') {
    const r = watchReport(w, { clear, stallSeconds });
    if (har || harPath) return `${r}\nHAR (${w.entries.length} requests): ${await writeHar(w, harPath)}`;
    return r;
  }
  if (action === 'stop') {
    const r = watchReport(w, { clear: false });
    const file = w.opts.har ? await writeHar(w, harPath) : null;
    w.logs.forEach((l) => l.stop());
    watches.delete(chromeUrl);
    k.drop('watch');
    return `${r}${file ? `\nHAR (${w.entries.length} requests): ${file}` : ''}\nstopped watching.`;
  }
  throw new Error(`unknown action "${action}" (start, report, stop)`);
}

// ---------------------------------------------------------------- dev_diff: screenshot vs baseline

async function capture(chromeUrl, { page: match, selector, fullPage = false, mask = [] }) {
  return withCdp(chromeUrl, (cdp) =>
    withPage(cdp, match, async (sid, t) => {
      const ev = (expression) => cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid).then((r) => r.result.value);
      if (mask.length) {
        await ev(`(() => { const s = document.createElement('style'); s.id = '__takeone_mask'; s.textContent = ${JSON.stringify(`${mask.join(',')} { visibility: hidden !important; }`)}; document.head.append(s); })()`);
      }
      // Let animations from the mask/caret settle.
      await ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      try {
        let clip;
        if (selector) {
          const box = await ev(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; })()`);
          if (!box) throw new Error(`selector ${selector} not found on ${t.url}`);
          clip = { ...box, scale: 1 };
        }
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : fullPage ? { captureBeyondViewport: true, clip: await fullClip(ev) } : {}) }, sid);
        return { buf: Buffer.from(data, 'base64'), url: t.url };
      } finally {
        if (mask.length) await ev(`document.getElementById('__takeone_mask')?.remove()`);
      }
    }),
  );
}

async function fullClip(ev) {
  const s = await ev(`({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })`);
  return { x: 0, y: 0, width: s.w, height: Math.min(s.h, 16000), scale: 1 };
}

async function compare(baseBuf, curBuf, { threshold = 0.1 }) {
  const [a, b] = await Promise.all([loadImage(baseBuf), loadImage(curBuf)]);
  const w = Math.max(a.width, b.width);
  const h = Math.max(a.height, b.height);
  const get = (img) => {
    const c = createCanvas(w, h);
    const x = c.getContext('2d');
    x.fillStyle = '#ff00ff';
    x.fillRect(0, 0, w, h); // size changes count as different pixels
    x.drawImage(img, 0, 0);
    return x.getImageData(0, 0, w, h).data;
  };
  const pa = get(a);
  const pb = get(b);
  const diff = createCanvas(w, h);
  const dx = diff.getContext('2d');
  const out = dx.createImageData(w, h);
  const lim = threshold * 255;
  let changed = 0;
  let box = null;
  for (let i = 0, p = 0; i < pa.length; i += 4, p++) {
    const d = Math.max(Math.abs(pa[i] - pb[i]), Math.abs(pa[i + 1] - pb[i + 1]), Math.abs(pa[i + 2] - pb[i + 2]));
    if (d > lim) {
      changed++;
      out.data[i] = 255;
      out.data[i + 1] = 0;
      out.data[i + 2] = 60;
      out.data[i + 3] = 255;
      const x = p % w;
      const y = (p / w) | 0;
      box = box ? { x0: Math.min(box.x0, x), y0: Math.min(box.y0, y), x1: Math.max(box.x1, x), y1: Math.max(box.y1, y) } : { x0: x, y0: y, x1: x, y1: y };
    } else {
      const g = (pa[i] * 0.3 + pa[i + 1] * 0.59 + pa[i + 2] * 0.11) * 0.35 + 160;
      out.data[i] = out.data[i + 1] = out.data[i + 2] = g;
      out.data[i + 3] = 255;
    }
  }
  dx.putImageData(out, 0, 0);
  return { changed, total: w * h, box, size: { a: [a.width, a.height], b: [b.width, b.height] }, diff, a, b, w, h };
}

/** baseline | current | diff, side by side, at most 1600px wide. */
function sideBySide(r) {
  const gap = 12;
  const scale = Math.min(1, 1600 / (r.w * 3 + gap * 2));
  const cw = Math.round(r.w * scale);
  const ch = Math.round(r.h * scale);
  const c = createCanvas(cw * 3 + gap * 2, ch + 28);
  const x = c.getContext('2d');
  x.fillStyle = '#1b1b1f';
  x.fillRect(0, 0, c.width, c.height);
  x.font = '14px sans-serif';
  x.fillStyle = '#ddd';
  [['baseline', r.a], ['current', r.b], ['diff', r.diff]].forEach(([label, img], i) => {
    x.fillText(label, i * (cw + gap) + 4, 18);
    x.drawImage(img, i * (cw + gap), 28, Math.round(img.width * scale), Math.round(img.height * scale));
  });
  return c.toBuffer('image/png');
}

export async function devDiff({ name, page, selector, fullPage = false, mask = [], threshold = 0.1, maxDiff = 0.001, update = false, baselineDir, chromeUrl = DEFAULT_CHROME_URL }) {
  chromeUrl = trimUrl(chromeUrl);
  await needChrome(chromeUrl);
  const dir = baselineDir ?? BASELINES_DIR;
  const base = path.join(dir, `${safeName(name)}.png`);
  const { buf, url } = await capture(chromeUrl, { page, selector, fullPage, mask });
  await fsp.mkdir(dir, { recursive: true });
  if (update || !fs.existsSync(base)) {
    const existed = fs.existsSync(base);
    await fsp.writeFile(base, buf);
    return { text: `${existed ? 'updated' : 'new'} baseline "${name}" from ${url} → ${base}`, image: null };
  }
  const r = await compare(await fsp.readFile(base), buf, { threshold });
  const ratio = r.changed / r.total;
  const resized = r.size.a.join('x') !== r.size.b.join('x');
  const outDir = path.join(OUTPUT_DIR, 'dev');
  await fsp.mkdir(outDir, { recursive: true });
  const stamp = Date.now();
  const cur = path.join(outDir, `${name}-current-${stamp}.png`);
  const diffPath = path.join(outDir, `${name}-diff-${stamp}.png`);
  await fsp.writeFile(cur, buf);
  const pass = ratio <= maxDiff && !resized;
  if (pass) return { text: `PASS "${name}": ${(ratio * 100).toFixed(3)}% of pixels differ (limit ${(maxDiff * 100).toFixed(3)}%) on ${url}`, image: null };
  const sheet = sideBySide(r);
  await fsp.writeFile(diffPath, sheet);
  return {
    text: [
      `DIFF "${name}": ${(ratio * 100).toFixed(2)}% of pixels differ (limit ${(maxDiff * 100).toFixed(3)}%) on ${url}`,
      resized ? `size changed: baseline ${r.size.a.join('x')} → now ${r.size.b.join('x')}` : '',
      r.box ? `changed area: x ${r.box.x0}-${r.box.x1}, y ${r.box.y0}-${r.box.y1} (page px)` : '',
      `current: ${cur}\nside by side: ${diffPath}\nIf the change is intended, call dev_diff again with update: true.`,
    ].filter(Boolean).join('\n'),
    image: sheet,
  };
}

// ---------------------------------------------------------------- TOTP (RFC 6238)

function base32(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = '';
  for (const ch of clean) {
    const v = alpha.indexOf(ch);
    if (v < 0) throw new Error(`TOTP secret has a non-base32 character "${ch}"`);
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

/** secret: base32 or an otpauth:// URI (its secret/digits/period/algorithm are used). */
export function totp(secret, { digits = 6, period = 30, algorithm = 'sha1', at = Date.now() } = {}) {
  if (/^otpauth:/.test(secret)) {
    const u = new URL(secret);
    secret = u.searchParams.get('secret') ?? '';
    digits = Number(u.searchParams.get('digits') ?? digits);
    period = Number(u.searchParams.get('period') ?? period);
    algorithm = (u.searchParams.get('algorithm') ?? algorithm).toLowerCase();
  }
  const counter = Math.floor(at / 1000 / period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algorithm, base32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  const code = String(n % 10 ** digits).padStart(digits, '0');
  return { code, remaining: period - (Math.floor(at / 1000) % period) };
}

export function devTotp({ secret, digits, period, algorithm }) {
  // A code with under 5s left often expires before the form submits: hand out the next one's wait instead.
  const now = totp(secret, { digits, period, algorithm });
  return `code ${now.code} (valid ${now.remaining}s more${now.remaining < 5 ? '; nearly expired, call again in a few seconds for a fresh one' : ''})`;
}

// ---------------------------------------------------------------- dev_plan: dev_run steps → takeone_create plan

const PLAN_MAP = {
  goto: (s) => ({ action: 'goto', url: s.url }),
  click: (s) => ({ action: 'click', target: s.target }),
  fill: (s) => ({ action: 'type', target: s.target, text: s.text, ...(s.submit ? { submit: true } : {}) }),
  type: (s) => ({ action: 'type', target: s.target, text: s.text, clear: false, ...(s.submit ? { submit: true } : {}) }),
  press: (s) => ({ action: 'press', key: s.key, ...(s.target ? { target: s.target } : {}) }),
  select: (s) => ({ action: 'select', target: s.target, value: s.value ?? s.label }),
  check: (s) => ({ action: 'click', target: s.target }),
  hover: (s) => ({ action: 'hover', target: s.target }),
  scroll: (s) => ({ action: 'scroll', ...(s.target ? { target: s.target } : { y: s.y ?? 600 }) }),
  upload: (s) => ({ action: 'upload', target: s.target, files: s.files }),
  waitFor: (s) => ({ action: 'waitFor', target: s.target ?? { text: s.text }, ...(s.state ? { state: s.state } : {}) }),
  wait: (s) => ({ action: 'wait', ms: s.ms ?? 1000 }),
};
const PLAN_SKIP = new Set(['waitForUrl', 'snapshot', 'expect', 'dialog']);

export function devPlan({ url, steps, vars = {}, state, setupSteps = 0, output }) {
  if (!url) throw new Error('dev_plan needs the url the run starts on');
  const fillVars = (x) =>
    typeof x === 'string'
      ? x.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (all, k) => {
          const v = k.split('.').reduce((o, p) => o?.[p], vars);
          if (v === undefined) throw new Error(`{{${k}}} has no value: pass it in vars, or log in with dev_run, save with dev_state and pass state`);
          return String(v);
        })
      : Array.isArray(x)
        ? x.map(fillVars)
        : x && typeof x === 'object'
          ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fillVars(v)]))
          : x;
  const live = steps.filter((s) => ['mail', 'totp'].includes(s.action));
  if (live.length) throw new Error(`steps with ${[...new Set(live.map((s) => s.action))].join('/')} need a live inbox or secret and cannot be replayed in a video: log in with dev_run, dev_state save, then call dev_plan with state and only the steps after the login`);
  const skipped = [];
  const mapped = [];
  steps.forEach((s, i) => {
    if (PLAN_SKIP.has(s.action)) return skipped.push(`${i + 1} ${s.action}`);
    const f = PLAN_MAP[s.action];
    if (!f) return skipped.push(`${i + 1} ${s.action}`);
    if (s.target?.frame) return skipped.push(`${i + 1} ${s.action} (inside an iframe)`);
    mapped.push(fillVars(f(s)));
  });
  const plan = {
    url: fillVars(url),
    ...(state ? { storageState: statePath(state) } : {}),
    ...(setupSteps ? { setup: mapped.slice(0, setupSteps) } : {}),
    steps: mapped.slice(setupSteps),
    ...(output ? { output } : {}),
  };
  if (state && !fs.existsSync(plan.storageState)) throw new Error(`no saved state "${state}": run dev_state save first`);
  return [
    'takeone_create plan (pass as is; tweak zoom/labels/style if wanted):',
    JSON.stringify(plan, null, 1),
    skipped.length ? `left out (not needed or not possible in a recording): ${skipped.join(', ')}` : '',
  ].filter(Boolean).join('\n');
}
