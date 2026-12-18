// A long-lived raw CDP connection to the DevTools Chrome, held by the MCP server process.
// Emulation overrides (timezone, locale, clock script) and event listeners only live as long as the DevTools session
// that set them, so dev_emulate and dev_watch keep one session per page here and re-apply settings to new tabs.
// It never pauses targets (waitForDebuggerOnStart: false), so it does not get in the way of chrome-devtools.

const trim = (u) => String(u).replace(/\/$/, '');

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Set();
    this.closed = false;
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
        else p.resolve(m.result);
      } else for (const h of this.handlers) h(m.method, m.params ?? {}, m.sessionId);
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('CDP connection closed'));
      this.pending.clear();
      for (const h of this.handlers) h('__closed', {});
    });
  }

  static async connect(chromeUrl) {
    const r = await fetch(`${trim(chromeUrl)}/json/version`, { signal: AbortSignal.timeout(3000) });
    const { webSocketDebuggerUrl } = await r.json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error(`cannot open ${webSocketDebuggerUrl}`)), { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }

  on(fn) {
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

/**
 * One connection per DevTools endpoint, attached to every page (existing and new). Features register a `setup(session)`
 * that runs on each attached page and an event handler; when nothing needs the connection any more it is closed.
 */
class Keeper {
  constructor(chromeUrl) {
    this.chromeUrl = chromeUrl;
    this.cdp = null;
    this.sessions = new Map(); // sessionId → { targetId, url }
    this.features = new Map(); // name → { setup(sessionId, cdp), onEvent(method, params, sessionId) }
  }

  async ensure() {
    if (this.cdp && !this.cdp.closed) return this.cdp;
    this.sessions.clear();
    const cdp = await Cdp.connect(this.chromeUrl);
    this.cdp = cdp;
    cdp.on((method, params, sessionId) => {
      if (method === '__closed') {
        this.cdp = null;
        this.sessions.clear();
      } else if (method === 'Target.targetCreated' && params.targetInfo.type === 'page') {
        this.attach(params.targetInfo).catch(() => {});
      } else if (method === 'Target.targetInfoChanged') {
        for (const s of this.sessions.values()) if (s.targetId === params.targetInfo.targetId) s.url = params.targetInfo.url;
      } else if (method === 'Target.detachedFromTarget') {
        this.sessions.delete(params.sessionId);
      }
      for (const f of this.features.values()) f.onEvent?.(method, params, sessionId, this.sessions.get(sessionId), cdp);
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send('Target.getTargets');
    await Promise.all(targetInfos.filter((t) => t.type === 'page').map((t) => this.attach(t).catch(() => {})));
    return cdp;
  }

  async attach(info) {
    if ([...this.sessions.values()].some((s) => s.targetId === info.targetId)) return;
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
    this.sessions.set(sessionId, { targetId: info.targetId, url: info.url, browserContextId: info.browserContextId });
    for (const f of this.features.values()) await f.setup?.(sessionId, this.cdp).catch(() => {});
  }

  async use(name, feature) {
    this.features.set(name, feature);
    const cdp = await this.ensure();
    for (const sessionId of this.sessions.keys()) await feature.setup?.(sessionId, cdp).catch(() => {});
    return cdp;
  }

  drop(name) {
    this.features.delete(name);
    if (!this.features.size && this.cdp) {
      this.cdp.close();
      this.cdp = null;
    }
  }

  has(name) {
    return this.features.has(name) && !!this.cdp && !this.cdp.closed;
  }
}

const keepers = new Map();
export function keeper(chromeUrl) {
  const k = trim(chromeUrl);
  if (!keepers.has(k)) keepers.set(k, new Keeper(k));
  return keepers.get(k);
}

/** Short-lived connection for one-off browser-level calls (cookies, storage, screenshots). */
export async function withCdp(chromeUrl, fn) {
  const cdp = await Cdp.connect(chromeUrl);
  try {
    return await fn(cdp);
  } finally {
    cdp.close();
  }
}

/** Attach to a page target for the duration of fn. Picks the tab whose URL contains `match`, else the first page. */
export async function withPage(cdp, match, fn) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  // Prefer the shared (default) browser context over isolated ones such as dev_run users.
  const { browserContextIds = [] } = await cdp.send('Target.getBrowserContexts').catch(() => ({}));
  const isolated = new Set(browserContextIds);
  const all = targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
  const pages = [...all.filter((t) => !isolated.has(t.browserContextId)), ...all.filter((t) => isolated.has(t.browserContextId))];
  const t = (match && pages.find((p) => p.url.includes(match))) || pages[0];
  if (!t) throw new Error('no open page in the DevTools Chrome');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  try {
    return await fn(sessionId, t);
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}
