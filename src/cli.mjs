#!/usr/bin/env node
// Usage: node src/cli.mjs create <plan.json> | render <recordingId|dir> [style.json] [out.mp4]
import fs from 'node:fs/promises';
import path from 'node:path';
import { createDemo, rerender } from './demo.mjs';

const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === 'create') {
  const plan = JSON.parse(await fs.readFile(a, 'utf8'));
  // Resolve relative file:// urls in examples against the plan's folder.
  if (plan.url?.startsWith('./')) plan.url = 'file://' + path.resolve(path.dirname(a), plan.url);
  const res = await createDemo(plan, { onProgress: (s) => console.error(`[demo] ${s}…`) });
  console.log(JSON.stringify(res, (k, v) => (k === 'style' ? undefined : v), 2));
  process.exit(res.failure ? 1 : 0);
} else if (cmd === 'render') {
  const style = b ? JSON.parse(await fs.readFile(b, 'utf8')) : {};
  console.log(JSON.stringify(await rerender(a, style, c), null, 2));
} else {
  console.error('usage: cli.mjs create <plan.json> | render <recordingId|dir> [style.json] [out.mp4]');
  process.exit(2);
}
