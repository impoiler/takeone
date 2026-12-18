#!/usr/bin/env node
// Streamable HTTP transport for the same tools as src/server.mjs (for remote clients and MCP gateways).
// Env: TAKEONE_HTTP_HOST (default 127.0.0.1), TAKEONE_HTTP_PORT (default 3030),
//      TAKEONE_HTTP_TOKEN (optional; when set, requests need "Authorization: Bearer <token>").
// Endpoint: POST/GET/DELETE /mcp. GET /health answers "ok" without auth.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { build } from './server.mjs';

const HOST = process.env.TAKEONE_HTTP_HOST ?? '127.0.0.1';
const PORT = Number(process.env.TAKEONE_HTTP_PORT ?? 3030);
const TOKEN = process.env.TAKEONE_HTTP_TOKEN ?? '';

const handler = createMcpHandler(build);

function authorized(req) {
  if (!TOKEN) return true;
  const got = Buffer.from(req.headers.authorization ?? '');
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function toRequest(req) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
  }
  return new Request(`http://${req.headers.host ?? `${HOST}:${PORT}`}${req.url}`, { method: req.method, headers, body });
}

async function send(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return res.end();
  const reader = response.body.getReader();
  res.on('close', () => reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    if (path !== '/mcp') return void res.writeHead(404).end();
    if (!authorized(req)) return void res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
    await send(res, await handler.fetch(await toRequest(req)));
  } catch (e) {
    console.error('takeone http:', e);
    if (!res.headersSent) res.writeHead(500).end(String(e?.message ?? e));
    else res.end();
  }
});
// Tool calls (takeone_create) can run for minutes; don't let node cut them off.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;
server.listen(PORT, HOST, () => console.error(`takeone MCP (streamable HTTP) on http://${HOST}:${PORT}/mcp${TOKEN ? ' (bearer auth)' : ''}`));
