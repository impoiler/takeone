// Shared entry point used by both the CLI and the MCP server.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { record, validatePlan, similarElements } from './recorder.mjs';
import { render } from './renderer.mjs';
import { labelProblems } from './labels.mjs';
import { contactSheet, previewTimes } from './sheet.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUTPUT_DIR = process.env.TAKEONE_OUTPUT_DIR ?? process.env.DEMO_OUTPUT_DIR ?? path.join(ROOT, 'output');

const slug = (s) => (s || 'demo').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'demo';
const urlName = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return path.basename(u ?? '', path.extname(u ?? ''));
  }
};

const recordingDir = (idOrDir) => (idOrDir.includes('/') ? path.resolve(idOrDir) : path.join(OUTPUT_DIR, 'recordings', idOrDir));

/** Small preview sheet of the moments right after each action (plus the final frame). */
export async function preview(r) {
  const picks = previewTimes(r.beats, r.duration, 8);
  const lastT = r.duration - 0.2;
  if (!picks.some((p) => p.t > lastT - 1.5)) {
    if (picks.length >= 8) picks.pop();
    picks.push({ t: lastT, label: `${lastT.toFixed(1)}s end` });
  }
  return contactSheet(r.output, picks.map((p) => p.t), { labels: picks.map((p) => p.label) });
}

/** Recordings are only needed for re-renders; drop ones older than a week to bound disk use. */
async function pruneRecordings(days = 7) {
  const base = path.join(OUTPUT_DIR, 'recordings');
  const cutoff = Date.now() - days * 86400e3;
  for (const name of await fs.readdir(base).catch(() => [])) {
    const st = await fs.stat(path.join(base, name)).catch(() => null);
    if (st?.isDirectory() && st.mtimeMs < cutoff) await fs.rm(path.join(base, name), { recursive: true, force: true });
  }
}

export async function createDemo(plan, { onProgress, withPreview = false } = {}) {
  pruneRecordings().catch(() => {});
  const problems = validatePlan(plan);
  if (problems.length) return { failure: { stage: 'validation', problems } };
  const id = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${slug(plan.name ?? (path.basename(plan.output ?? '', '.mp4') || urlName(plan.url)))}`;
  const dir = path.join(OUTPUT_DIR, 'recordings', id);
  await fs.mkdir(dir, { recursive: true });
  onProgress?.('recording');
  const { recording, failure } = await record(plan, dir);
  const res = { recordingId: id };
  if (failure) {
    res.failure = failure;
    if (plan.renderOnFailure !== true) {
      res.note = 'Nothing was rendered. Fix the failing step and call takeone_create again.';
      res.similar = similarElements(failure);
      await fs.rm(dir, { recursive: true, force: true });
      delete res.recordingId;
      return res;
    }
  }
  onProgress?.('rendering');
  const out = plan.output ? path.resolve(plan.output) : path.join(OUTPUT_DIR, `${id}.mp4`);
  Object.assign(res, await render(dir, { ...(plan.style ?? {}) }, out));
  if (withPreview) res.preview = await preview(res).catch(() => null);
  return res;
}

export async function rerender(recordingIdOrDir, style, output, { withPreview = false } = {}) {
  const dir = recordingDir(recordingIdOrDir);
  const rec = JSON.parse(await fs.readFile(path.join(dir, 'recording.json'), 'utf8'));
  const out = output ? path.resolve(output) : rec.plan?.output ? path.resolve(rec.plan.output) : path.join(OUTPUT_DIR, `${path.basename(dir)}.mp4`);
  const problems = labelProblems(style.labels);
  if (problems.length) throw new Error(problems.join('; '));
  const base = rec.plan?.style ?? {};
  const merged = { ...base, ...style };
  // Label options merge key by key, so {labels: {position}} keeps the plan's accent, text overrides, etc.
  if (style.labels !== false && base.labels && style.labels && typeof style.labels === 'object') {
    merged.labels = {
      ...base.labels,
      ...style.labels,
      text: { ...(base.labels.text ?? {}), ...(style.labels.text ?? {}) },
      colors: { ...(base.labels.colors ?? {}), ...(style.labels.colors ?? {}) },
    };
  }
  const res = await render(dir, merged, out);
  if (withPreview) res.preview = await preview(res).catch(() => null);
  return res;
}
