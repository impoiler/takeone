// Contact sheets: a grid of labelled frames from a video, kept small so reviewing costs few tokens.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => (c === 0 ? res(out) : rej(new Error(err.slice(-400)))));
  });
}

export async function videoDuration(video) {
  return parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video]));
}

/**
 * Builds a PNG contact sheet of frames at the given times.
 * tileWidth 320 with 4 columns gives a 1280px-wide sheet: enough to judge framing and content.
 */
export async function contactSheet(video, times, { tileWidth = 320, cols = 4, labels } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-sheet-'));
  try {
    const files = [];
    await Promise.all(
      times.map(async (t, i) => {
        const f = path.join(dir, `f${String(i).padStart(3, '0')}.png`);
        await run('ffmpeg', ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', video, '-frames:v', '1', '-vf', `scale=${tileWidth}:-2`, f]);
        files[i] = f;
      }),
    );
    const imgs = [];
    for (const f of files) imgs.push(await loadImage(await fs.readFile(f)).catch(() => null));
    const ok = imgs.filter(Boolean);
    if (!ok.length) throw new Error('no frames could be extracted');
    const th = ok[0].height;
    const c = Math.min(cols, imgs.length);
    const sheet = createCanvas(tileWidth * c, th * Math.ceil(imgs.length / c));
    const g = sheet.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, sheet.width, sheet.height);
    g.font = '11px "DejaVu Sans", sans-serif';
    imgs.forEach((im, i) => {
      const x = (i % c) * tileWidth;
      const y = Math.floor(i / c) * th;
      if (im) g.drawImage(im, x, y, tileWidth, th);
      const label = labels?.[i] ?? `${times[i].toFixed(1)}s`;
      const w = Math.min(tileWidth - 8, g.measureText(label).width + 10);
      g.fillStyle = 'rgba(0,0,0,0.7)';
      g.fillRect(x + 3, y + 3, w, 16);
      g.fillStyle = '#fff';
      g.fillText(label, x + 8, y + 15, tileWidth - 16);
    });
    return sheet.toBuffer('image/png');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Picks up to n preview moments: just after each visible action finishes, else evenly spaced. */
export function previewTimes(beats, duration, n = 8) {
  const all = beats ?? [];
  const visible = all.filter((b) => !/^(wait|waitFor|chapter)\b/.test(b.what));
  let picks = visible.map((b) => {
    const next = all.find((x) => x.at > b.at && x.step > b.step);
    // focus/highlight: mid-hold (effect fully on). Others: once the camera has settled, before the next move.
    const t = /^(focus|highlight)\b/.test(b.what) ? (b.at + b.end) / 2 : b.peek ?? Math.min(b.end + 0.8, next ? next.at + 0.3 : Infinity);
    const t2 = Math.min(duration - 0.1, t);
    return { t: t2, label: `${t2.toFixed(1)}s #${b.step} ${b.what.split(' ')[0]}` };
  });
  if (picks.length > n) {
    const step = picks.length / n;
    picks = Array.from({ length: n }, (_, i) => picks[Math.floor(i * step + step / 2)]);
  }
  if (picks.length < 4) {
    picks = Array.from({ length: n }, (_, i) => {
      const t = ((i + 0.5) * duration) / n;
      return { t, label: `${t.toFixed(1)}s` };
    });
  }
  return picks;
}
