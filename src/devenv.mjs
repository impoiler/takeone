// Shared settings for the dev_* tools (kept separate so dev.mjs and devx.mjs can import each other's helpers).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUTPUT_DIR = process.env.TAKEONE_OUTPUT_DIR ?? process.env.DEMO_OUTPUT_DIR ?? path.join(ROOT, 'output');
export const DEFAULT_CHROME_URL = (process.env.TAKEONE_CHROME_URL ?? 'http://127.0.0.1:9222').replace(/\/$/, '');
export const DEFAULT_MAILPIT_URL = (process.env.TAKEONE_MAILPIT_URL ?? 'http://127.0.0.1:8025').replace(/\/$/, '');
export const trimUrl = (u) => String(u).replace(/\/$/, '');

export async function chromeVersion(chromeUrl = DEFAULT_CHROME_URL) {
  try {
    const r = await fetch(`${trimUrl(chromeUrl)}/json/version`, { signal: AbortSignal.timeout(2000) });
    return await r.json();
  } catch {
    return null;
  }
}
