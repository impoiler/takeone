#!/usr/bin/env node
// End-to-end test of the dev_* tools against a local fixture app and a throwaway Chrome.
// Usage: npm run test:dev   (needs a Chrome/Chromium; uses ports 9339 and 5299; leaves nothing in output/)
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takeone-test-dev-'));
process.env.TAKEONE_OUTPUT_DIR = path.join(tmp, 'output');
process.env.TAKEONE_FLOWS_DIR = path.join(tmp, 'flows');
process.env.TAKEONE_TEST_NAME = 'Ann';

// Import after the env is set: the modules read their output folder at load time.
const dev = await import('../src/dev.mjs');
const x = await import('../src/devx.mjs');
const { devSuite } = await import('../src/devsuite.mjs');

const CHROME = 'http://127.0.0.1:9339';
const PORT = 5299;
const APP = `http://127.0.0.1:${PORT}/`;
const LOG = path.join(tmp, 'api.log');
fs.writeFileSync(LOG, 'old line from before the watch: error that must not show\n');

// ---------------------------------------------------------------- fixture app

const open = new Set();
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  const sse = (status = 200) => res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (u === '/') return res.writeHead(200, { 'content-type': 'text/html' }), res.end(fs.readFileSync(path.join(here, 'fixtures/dev-app.html')));
  if (u === '/api/fail') {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ERROR db timeout on /api/fail\n`);
    return res.writeHead(500, { 'content-type': 'application/json' }), res.end('{"error":"db"}');
  }
  if (u === '/sse') {
    sse();
    res.write('data: hello\n\n');
    res.write('event: error\ndata: {"msg":"quota exceeded"}\n\n');
    return res.end();
  }
  if (u === '/stream-ok') {
    sse();
    res.write('data: {"delta":"Hel"}\n\n');
    res.write('data: {"delta":"lo"}\n\n');
    return setTimeout(() => res.end('data: [DONE]\n\n'), 100);
  }
  if (u === '/stream-broken') {
    sse();
    res.write('data: {"delta":"half"}\n\n');
    return setTimeout(() => res.socket.destroy(), 150);
  }
  if (u === '/stream-error') {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"delta":"ok"}\n');
    return res.end('{"type":"error","message":"rate limited"}\n');
  }
  if (u === '/stream-stall') {
    sse();
    res.write('data: {"delta":"first"}\n\n');
    open.add(res);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const frame = (text) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);
  socket.write(frame('{"type":"welcome"}'));
  socket.write(frame('{"type":"error","message":"room full"}'));
  setTimeout(() => socket.end(Buffer.from([0x88, 0x00])), 100);
  socket.on('error', () => {});
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ---------------------------------------------------------------- tiny harness

let failed = 0;
let passed = 0;
async function check(name, fn, ...expect) {
  let out;
  try {
    out = await fn();
  } catch (e) {
    out = `THREW: ${e.message}`;
  }
  const text = typeof out === 'string' ? out : JSON.stringify(out);
  const miss = expect.filter((e) => (typeof e === 'string' ? !text.includes(e) : !e.test(text)));
  if (miss.length) {
    failed++;
    console.log(`FAIL  ${name}\n      missing: ${miss.map(String).join(' | ')}\n${text.split('\n').map((l) => `      > ${l}`).join('\n')}`);
  } else {
    passed++;
    console.log(`ok    ${name}`);
  }
  return text;
}
const not = (re) => ({ test: (t) => !re.test(t), toString: () => `NOT ${re}` });
const run = (args) => dev.devRun({ chromeUrl: CHROME, ...args });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- tests

try {
  await check('chrome start (kept profile, lang)', () => dev.chromeStart({ chromeUrl: CHROME, profile: 'test', lang: 'de-DE' }), 'Chrome up', 'profile "test" kept', 'lang de-DE');

  await check('watch start (HAR, server log)', () => x.devWatch({ action: 'start', har: true, stallSeconds: 1, logs: [{ name: 'api', file: LOG }], chromeUrl: CHROME }), 'tailing server logs api', 'streamed');

  await check(
    'emulate timezone, locale, clock, permissions',
    () => x.devEmulate({ timezone: 'Asia/Tokyo', locale: 'fr-FR', clock: { set: '2030-01-15T10:00:00Z' }, permissions: { notifications: 'denied' }, origin: APP, chromeUrl: CHROME }),
    'timezone Asia/Tokyo', 'locale fr-FR', 'notifications=denied',
  );

  const up = path.join(tmp, 'upload.txt');
  fs.writeFileSync(up, 'hi');
  await check(
    'dev_run: every action, expect, iframe, dialog, totp, vars',
    () =>
      run({
        url: APP,
        vars: { n: 'Ann' },
        steps: [
          { action: 'expect', text: 'tz:Asia/Tokyo' },
          { action: 'expect', text: 'lang:fr-FR' },
          { action: 'expect', text: 'now:2030-01-15' },
          { action: 'expect', target: '#items li', count: 3 },
          { action: 'fill', target: { placeholder: 'Name' }, text: '{{n}}' },
          { action: 'expect', target: '#name', value: 'Ann' },
          { action: 'upload', target: '#f', files: up },
          { action: 'expect', target: '#fn', text: 'upload.txt' },
          { action: 'dialog', accept: false },
          { action: 'click', target: { role: 'button', name: 'Confirm' } },
          { action: 'expect', target: '#c', text: 'no' },
          { action: 'click', target: { role: 'button', name: 'Inner', frame: 'iframe' } },
          { action: 'expect', target: { role: 'button', name: 'clicked', frame: 'iframe' } },
          { action: 'click', target: '#err' },
          { action: 'click', target: { role: 'button', name: 'Throw' } },
          { action: 'totp', secret: 'JBSWY3DPEHPK3PXP' },
          { action: 'hover', target: 'h1' },
          { action: 'scroll', y: 200 },
          { action: 'snapshot', maxChars: 300 },
        ],
      }),
    /OK 19\/19 steps/, 'dialog (confirm): "Sure?" → dismissed', '[console.error] boom from button', '[http.404]', '[exception] async kaboom', /totp="\d{6}"/,
  );

  await check('dev_run: failed expect gives outline and screenshot', () => run({ url: APP, steps: [{ action: 'expect', text: 'nope', timeout: 500 }] }), 'THREW', 'step 1/1', 'heading "Test app"', 'screenshot:');
  await check('dev_run: errors "fail"', () => run({ url: APP, errors: 'fail', steps: [{ action: 'click', target: '#err' }, { action: 'wait', ms: 300 }] }), 'THREW', 'fail it (errors: "fail")', 'boom from button');
  await check('dev_run: 5xx shows the server log line', () => run({ url: APP, steps: [{ action: 'click', target: '#fail' }, { action: 'wait', ms: 400 }] }), '[http.500] GET', '↳ api:', 'ERROR db timeout on /api/fail');

  await check(
    'dev_run: streams triggered',
    () => run({ url: APP, steps: ['ws', 'sse', 'stream-ok', 'stream-broken', 'stream-error', 'stream-stall'].map((id) => ({ action: 'click', target: `#${id}` })).concat([{ action: 'wait', ms: 1800 }]) }),
    /OK 7\/7/,
  );
  await check(
    'watch report: errors, streams, server log',
    () => x.devWatch({ action: 'report', chromeUrl: CHROME }),
    '[exception] Error: async kaboom', '[http.500]', '↳ api: ', 'ERROR db timeout',
    /\[ws\] ws:\/\/[^\n]*1 in|\[ws\] ws:\/\/[^\n]*2 in/, 'room full',
    /\[sse\][^\n]*\/sse/, 'quota exceeded',
    /!! \[fetch-stream\][^\n]*stream-broken[^\n]*BROKE/, 'stream.broken',
    /\[fetch-stream\][^\n]*stream-error[^\n]*1 error message/, 'rate limited',
    /\[fetch-stream\][^\n]*stream-stall[^\n]*STALLED/,
    /\[fetch-stream\][^\n]*stream-ok[^\n]*3 msg, finished/,
    not(/must not show/),
    not(/room full[^\n]*\n\s+↳/),
  );
  for (const r of open) r.end();

  await check('state save', () => x.devState({ action: 'save', name: 'qa', chromeUrl: CHROME }), 'saved state "qa"', '1 keys');
  await check('state list', () => x.devState({ action: 'list' }), /qa: \d+ cookies/);
  await check('state clear', () => x.devState({ action: 'clear', chromeUrl: CHROME }), 'cleared cookies');
  await check('state load', () => x.devState({ action: 'load', name: 'qa', chromeUrl: CHROME }), 'loaded state "qa"');
  await check('user run from a state', () => run({ url: APP, user: 'bob', state: 'qa', newPage: true, steps: [{ action: 'expect', text: 'Test app' }] }), 'as user "bob"', 'new isolated context from state "qa"');
  await check('user save', () => x.devState({ action: 'save', user: 'bob', name: 'bob', chromeUrl: CHROME }), 'saved user "bob"');
  await check('status shows emulation, watch, users', () => dev.devStatus({ chromeUrl: CHROME }), 'emulating: timezone Asia/Tokyo', 'dev_watch: watching', 'users: bob');

  await check('diff: new baseline', async () => (await x.devDiff({ name: 'home', page: String(PORT), mask: ['#now'], chromeUrl: CHROME })).text, 'new baseline "home"');
  await check('diff: unchanged passes', async () => (await x.devDiff({ name: 'home', page: String(PORT), mask: ['#now'], chromeUrl: CHROME })).text, 'PASS "home"');
  await run({ url: APP, steps: [{ action: 'fill', target: '#name', text: 'A MUCH LONGER NAME TO CHANGE PIXELS' }] });
  await check('diff: change is caught', async () => { const r = await x.devDiff({ name: 'home', page: String(PORT), mask: ['#now'], chromeUrl: CHROME }); return `${r.text} image:${!!r.image}`; }, 'DIFF "home"', 'changed area', 'image:true');

  await check('totp matches RFC 6238 vector', () => x.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', { digits: 8, at: 59000 }).code, '94287082');
  await check('plan from steps + state', () => x.devPlan({ url: APP, state: 'qa', steps: [{ action: 'fill', target: '#name', text: 'x' }, { action: 'expect', text: 'a' }] }), '"storageState"', '"action": "type"', 'left out', '2 expect');
  await check('plan refuses mail steps', () => x.devPlan({ url: APP, steps: [{ action: 'mail', to: 'a@b.c' }] }), 'THREW', 'cannot be replayed');

  // ---------------------------------------------------------------- dev_suite
  const suite = (args) => devSuite({ chromeUrl: CHROME, ...args });
  await check('suite: empty list', () => suite({ action: 'list' }), 'no flows');
  await check('suite: save home', () => suite({ action: 'save', name: 'home', description: 'home renders', tags: ['smoke'], flow: { url: APP, steps: [{ action: 'expect', text: 'Test app' }, { action: 'fill', target: '#name', text: '{{env.TAKEONE_TEST_NAME}}' }, { action: 'expect', target: '#name', value: 'Ann' }] } }), 'saved flow "home" (3 steps)');
  await check('suite: plain password warns', () => suite({ action: 'save', name: 'login', needs: ['home'], flow: { url: APP, steps: [{ action: 'fill', target: 'input[type=password]', text: 'hunter2' }] } }), 'WARNING', 'a password');
  await check('suite: no overwrite', () => suite({ action: 'save', name: 'home', flow: { steps: [{ action: 'wait' }] } }), 'THREW', 'overwrite: true');
  await suite({ action: 'save', name: 'broken-page', needs: ['home'], tags: ['smoke'], flow: { url: APP, steps: [{ action: 'click', target: '#err' }, { action: 'wait', ms: 300 }] } });
  await suite({ action: 'save', name: 'orphan', needs: ['missing-flow'], flow: { url: APP, steps: [{ action: 'wait', ms: 10 }] } });
  await check('suite: list', () => suite({ action: 'list' }), '4 flow(s)', 'home: 3 steps [smoke]', 'needs home');
  await check(
    'suite: run all',
    () => suite({ action: 'run', names: ['home', 'broken-page', 'orphan'] }),
    'FAIL: 1/3', /ok\s+home/, /FAIL\s+broken-page/, /skip\s+orphan/, '--- broken-page', 'boom from button', 'full output per flow',
  );
  await check('suite: run by tag with errors "report"', () => suite({ action: 'run', tags: ['smoke'], errors: 'report' }), 'PASS: 2/2', 'problem(s) reported');
  await check('suite: delete', () => suite({ action: 'delete', name: 'orphan' }), 'deleted flow "orphan"');

  await check('emulate reset', () => x.devEmulate({ reset: true, chromeUrl: CHROME }), 'emulation reset');
  await check('watch stop writes HAR', () => x.devWatch({ action: 'stop', chromeUrl: CHROME }), /HAR \(\d+ requests\)/, 'stopped watching');
  const har = fs.readdirSync(path.join(tmp, 'output', 'dev')).find((f) => f.endsWith('.har'));
  await check('HAR is valid JSON with entries', () => JSON.parse(fs.readFileSync(path.join(tmp, 'output', 'dev', har), 'utf8')).log.entries.length > 5 ? 'entries ok' : 'too few', 'entries ok');
} finally {
  await check('chrome stop keeps named profile', () => dev.chromeStop(), 'profile "test" kept');
  for (const r of open) r.end();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
