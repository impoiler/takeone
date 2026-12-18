// Minimal stdio MCP client: initialize, list tools, call one tool. Usage: node scripts/smoke.mjs <tool> '<json args>'
import { spawn } from 'node:child_process';
const [tool, args] = process.argv.slice(2);
const p = spawn('node', [new URL('../src/server.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiters = new Map();
p.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    waiters.get(m.id)?.(m);
  }
});
let id = 0;
const req = (method, params) => new Promise((r) => { const i = ++id; waiters.set(i, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const init = await req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
console.log('server:', init.result?.serverInfo, 'protocol', init.result?.protocolVersion);
p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tools = await req('tools/list', {});
console.log('tools:', tools.result.tools.map((t) => t.name).join(', '));
if (tool) {
  const r = await req('tools/call', { name: tool, arguments: JSON.parse(args ?? '{}') });
  for (const c of r.result?.content ?? []) { if (c.type === 'image') { const f = process.env.SAVE_IMAGE ?? '/tmp/mcp-image.png'; (await import('node:fs')).writeFileSync(f, Buffer.from(c.data, 'base64')); console.log('[image saved to ' + f + ']'); } else console.log(c.text); }
  if (r.error) console.log('error', r.error);
}
p.kill();
