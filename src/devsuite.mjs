// dev_suite: saved dev_run flows as a regression suite. A flow is a dev_run call stored as JSON in the app repo
// (default .takeone/flows), plus a description, tags and `needs` (flows to run first, e.g. a login).
// Secrets stay out of the files: {{env.NAME}} reads the takeone server's environment.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { devRun } from './dev.mjs';
import { OUTPUT_DIR, DEFAULT_CHROME_URL, DEFAULT_MAILPIT_URL } from './devenv.mjs';

const FLOW_KEYS = new Set(['url', 'steps', 'vars', 'user', 'state', 'errors', 'ignoreErrors', 'block', 'newPage', 'stepTimeout']);

function flowsDir(dir) {
  const d = dir ?? process.env.TAKEONE_FLOWS_DIR;
  if (!d) throw new Error('pass dir (e.g. "<app repo>/.takeone/flows") or set TAKEONE_FLOWS_DIR');
  return path.resolve(d);
}

const flowName = (n) => {
  if (!/^[\w.-]{1,80}$/.test(n ?? '')) throw new Error(`flow name "${n}" must be letters, digits, ".", "_" or "-"`);
  return n;
};

function readFlows(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const file = path.join(dir, f);
      try {
        return { name: f.replace(/\.json$/, ''), file, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch (e) {
        return { name: f.replace(/\.json$/, ''), file, broken: e.message };
      }
    });
}

/** Looks for secrets typed into a flow instead of {{env.NAME}}. */
function secretWarnings(flow) {
  const hits = [];
  for (const s of flow.steps ?? []) {
    if (s.action === 'totp' && s.secret && !/\{\{/.test(s.secret)) hits.push('a totp secret');
    if (s.action === 'fill' && typeof s.target === 'string' && /password/i.test(s.target) && s.text && !/\{\{/.test(s.text)) hits.push('a password');
    if (s.action === 'fill' && typeof s.target === 'object' && /password/i.test(JSON.stringify(s.target)) && s.text && !/\{\{/.test(s.text)) hits.push('a password');
  }
  return [...new Set(hits)];
}

async function save({ dir, name, flow, description, tags, needs, overwrite = false }) {
  const file = path.join(dir, `${flowName(name)}.json`);
  if (fs.existsSync(file) && !overwrite) throw new Error(`flow "${name}" exists (${file}); pass overwrite: true to replace it`);
  if (!flow?.steps?.length) throw new Error('flow needs steps (the same arguments as dev_run)');
  const unknown = Object.keys(flow).filter((k) => !FLOW_KEYS.has(k));
  const body = {
    ...(description ? { description } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(needs?.length ? { needs } : {}),
    ...Object.fromEntries(Object.entries(flow).filter(([k]) => FLOW_KEYS.has(k))),
  };
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(body, null, 2)}\n`);
  const warn = secretWarnings(body);
  return [
    `saved flow "${name}" (${body.steps.length} steps) → ${file}`,
    unknown.length ? `dropped unknown keys: ${unknown.join(', ')}` : '',
    warn.length ? `WARNING: it contains ${warn.join(' and ')} in plain text. Use {{env.NAME}} and set NAME where the takeone server runs before committing it.` : '',
  ].filter(Boolean).join('\n');
}

function list(dir) {
  const flows = readFlows(dir);
  if (!flows.length) return `no flows in ${dir}. Save one with dev_suite save (the same arguments as a dev_run that passed).`;
  return [
    `${flows.length} flow(s) in ${dir}:`,
    ...flows.map((f) =>
      f.broken
        ? `  ${f.name}: BROKEN JSON (${f.broken})`
        : `  ${f.name}: ${f.steps?.length ?? 0} steps${f.tags?.length ? ` [${f.tags.join(', ')}]` : ''}${f.needs?.length ? ` needs ${f.needs.join(', ')}` : ''}${f.description ? `  ${f.description}` : ''}`,
    ),
  ].join('\n');
}

const firstLines = (s, n) => s.split('\n').slice(0, n).join('\n');

async function run({ dir, names, tags, bail = false, errors = 'fail', chromeUrl, mailpitUrl, stepTimeout }) {
  const all = readFlows(dir);
  if (!all.length) throw new Error(`no flows in ${dir}`);
  const byName = new Map(all.map((f) => [f.name, f]));
  for (const n of names ?? []) if (!byName.has(n)) throw new Error(`no flow "${n}" in ${dir} (have: ${[...byName.keys()].join(', ')})`);
  let chosen = all.filter((f) => (!names?.length || names.includes(f.name)) && (!tags?.length || f.tags?.some((t) => tags.includes(t))));
  if (!chosen.length) throw new Error(`no flow matches${names?.length ? ` names ${names.join(', ')}` : ''}${tags?.length ? ` tags ${tags.join(', ')}` : ''}`);

  const results = new Map(); // name → { ok, secs, detail }
  const order = [];
  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined));
  const t0 = Date.now();
  let stop = false;

  const runOne = async (flow, chain = []) => {
    if (results.has(flow.name) || stop) return results.get(flow.name);
    if (chain.includes(flow.name)) throw new Error(`needs loop: ${[...chain, flow.name].join(' → ')}`);
    for (const dep of flow.needs ?? []) {
      const d = byName.get(dep);
      const r = d ? await runOne(d, [...chain, flow.name]) : { ok: false, detail: `needs "${dep}", which does not exist` };
      if (!r?.ok) {
        const res = { ok: false, skipped: true, secs: 0, detail: `skipped: needs "${dep}" ${d ? 'failed' : 'is missing'}` };
        results.set(flow.name, res);
        order.push(flow.name);
        return res;
      }
    }
    const started = Date.now();
    let res;
    if (flow.broken) res = { ok: false, secs: 0, detail: `broken JSON: ${flow.broken}` };
    else {
      const args = Object.fromEntries(Object.entries(flow).filter(([k]) => FLOW_KEYS.has(k)));
      try {
        const out = await devRun({
          ...args,
          vars: { ...(args.vars ?? {}), env },
          errors: args.errors ?? errors,
          stepTimeout: args.stepTimeout ?? stepTimeout,
          chromeUrl,
          mailpitUrl,
        });
        const problems = /(\d+) problem\(s\) seen/.exec(out)?.[1];
        res = { ok: true, secs: (Date.now() - started) / 1000, detail: problems ? `${problems} problem(s) reported (errors: "report")` : '', out };
      } catch (e) {
        res = { ok: false, secs: (Date.now() - started) / 1000, detail: e.message };
      }
    }
    results.set(flow.name, res);
    order.push(flow.name);
    if (!res.ok && bail) stop = true;
    return res;
  };

  for (const f of chosen) await runOne(f);

  const passed = order.filter((n) => results.get(n).ok).length;
  const failed = order.filter((n) => !results.get(n).ok && !results.get(n).skipped);
  const skipped = order.filter((n) => results.get(n).skipped);
  const notRun = chosen.filter((f) => !results.has(f.name)).map((f) => f.name);
  const w = Math.max(...order.map((n) => n.length), 4) + 2;
  const lines = [
    `${failed.length ? 'FAIL' : 'PASS'}: ${passed}/${order.length} flow(s) passed in ${((Date.now() - t0) / 1000).toFixed(1)}s${failed.length ? `, ${failed.length} failed` : ''}${skipped.length ? `, ${skipped.length} skipped` : ''}${notRun.length ? `, ${notRun.length} not run (bail)` : ''}`,
    ...order.map((n) => {
      const r = results.get(n);
      return `  ${r.ok ? 'ok  ' : r.skipped ? 'skip' : 'FAIL'}  ${n.padEnd(w)}${r.secs.toFixed(1)}s${r.ok && r.detail ? `  ${r.detail}` : ''}`;
    }),
  ];
  for (const n of failed) lines.push('', `--- ${n}`, firstLines(results.get(n).detail, 25));

  const reportDir = path.join(OUTPUT_DIR, 'dev');
  await fsp.mkdir(reportDir, { recursive: true });
  const report = path.join(reportDir, `suite-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await fsp.writeFile(report, JSON.stringify({ dir, at: new Date().toISOString(), results: order.map((n) => ({ name: n, ...results.get(n) })) }, null, 1));
  lines.push('', `full output per flow: ${report}`);
  return lines.join('\n');
}

export async function devSuite({ action, dir, name, flow, description, tags, needs, names, bail, errors, overwrite, stepTimeout, chromeUrl = DEFAULT_CHROME_URL, mailpitUrl = DEFAULT_MAILPIT_URL }) {
  const d = flowsDir(dir);
  if (action === 'list') return list(d);
  if (action === 'save') return save({ dir: d, name, flow, description, tags, needs, overwrite });
  if (action === 'delete') {
    const file = path.join(d, `${flowName(name)}.json`);
    if (!fs.existsSync(file)) throw new Error(`no flow "${name}" in ${d}`);
    await fsp.rm(file);
    return `deleted flow "${name}"`;
  }
  if (action === 'run') return run({ dir: d, names, tags, bail, errors, chromeUrl, mailpitUrl, stepTimeout });
  throw new Error(`unknown action "${action}" (list, save, run, delete)`);
}
