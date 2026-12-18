#!/usr/bin/env node
// MCP server (stdio) exposing the demo recorder to coding agents.
// Design goals: an agent should never need to read this source, and every response stays small.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';
import { fileURLToPath } from 'node:url';
import { createDemo, rerender, OUTPUT_DIR } from './demo.mjs';
import { inspect } from './recorder.mjs';
import { contactSheet, videoDuration } from './sheet.mjs';
import { devStatus, chromeStart, chromeStop, devMail, devRun, devSnippet, SNIPPETS, RUN_ACTIONS, DEFAULT_CHROME_URL, DEFAULT_MAILPIT_URL } from './dev.mjs';
import { devState, devEmulate, devWatch, devDiff, devTotp, devPlan, statePath } from './devx.mjs';
import { screenshot, previewImage } from './screenshot.mjs';
import { devSuite } from './devsuite.mjs';

const target = z
  .union([
    z.string().describe('CSS or Playwright selector, e.g. "[data-review-setup]", "#save"'),
    z.object({
      role: z.string().optional(),
      name: z.string().optional(),
      text: z.string().optional(),
      label: z.string().optional(),
      placeholder: z.string().optional(),
      testId: z.string().optional(),
      selector: z.string().optional().describe('Alone: CSS selector of the element. With role/text/label/...: search only inside it'),
      exact: z.boolean().optional().describe('Exact name/text match (default false = substring, case-insensitive)'),
      nth: z.number().int().optional().describe('Pick the nth match (default first)'),
    }),
  ])
  .describe('Element. Prefer {role, name} copied from takeone_inspect, e.g. {"role":"button","name":"Save"}.');

const step = z.object({
  action: z.enum(['goto', 'click', 'hover', 'type', 'fill', 'press', 'scroll', 'waitFor', 'wait', 'focus', 'highlight', 'chapter', 'select', 'upload', 'request']),
  target: target.optional(),
  url: z.string().optional().describe('goto: absolute, or relative to the plan url'),
  text: z.string().optional().describe('type/fill: text to enter'),
  submit: z.boolean().optional().describe('type/fill: press Enter afterwards'),
  clear: z.boolean().optional().describe('type: clear the field first (default true)'),
  key: z.string().optional().describe('press: e.g. "Enter", "Escape", "Meta+K"'),
  ms: z.number().optional().describe('wait: milliseconds'),
  y: z.number().optional().describe('scroll without target: pixels (default 600)'),
  state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional().describe('waitFor: default visible'),
  hold: z.number().optional().describe('focus/highlight: ms to hold (default 1800); hover: default 600'),
  title: z.string().optional().describe('chapter: caption text'),
  label: z
    .string()
    .optional()
    .describe('Numbered on-screen step label shown from this step on, e.g. "Add Bifrost to ~/.codex/config.toml". Only when the user wants a tutorial / step-by-step instructions'),
  labelNumber: z.number().optional().describe('Override the automatic label number (1, 2, 3...); later labels count on from it'),
  zoom: z
    .union([z.number(), z.literal(false)])
    .optional()
    .describe('Camera for this step: false = stay wide, 1.1-2 = zoom level. Omit to use the automatic zoom.'),
  pause: z.number().optional().describe('Extra ms after the step (rarely useful: still moments are trimmed; to hold on something use highlight/focus/hover hold)'),
  timeout: z.number().optional().describe('ms to wait for the target (default 15000; waitFor default 120000)'),
  value: z.union([z.string(), z.array(z.string())]).optional().describe('select: option value or label of a native <select>'),
  files: z.union([z.string(), z.array(z.string())]).optional().describe('upload: file path(s); relative = under the fixtures dir. Target the <input type=file> or the button that opens the chooser'),
  method: z.string().optional().describe('request: HTTP method (default GET). request steps call the app API (not shown in videos) to seed or clean data'),
  body: z.any().optional().describe('request: JSON body'),
  headers: z.record(z.string(), z.string()).optional().describe('request: extra headers'),
  status: z.union([z.number(), z.string(), z.array(z.union([z.number(), z.string()]))]).optional().describe('request: expected status, e.g. 201 or "2xx" (default 2xx/3xx)'),
  save: z.string().optional().describe('request: keep the JSON response as {{vars.<save>}} for later steps/asserts'),
});

// setup/teardown reuse the step format; typed loosely so the schema is not repeated (validated server-side).
const looseStep = z.record(z.string(), z.any());

const style = z
  .object({
    autoZoom: z.boolean().optional().describe('Zoom toward clicks and typing (default true)'),
    zoom: z.number().optional().describe('Automatic zoom level (default 1.4)'),
    maxIdle: z.union([z.number(), z.literal(false)]).optional().describe('Loading stretches longer than this (s) are fast-forwarded (default 1.2); false keeps real time everywhere, no trimming'),
    idle: z.enum(['speed', 'cut']).optional().describe('Long loading stretches: speed = brief fast-forward (default), cut = jump'),
    cursorScale: z.number().optional().describe('Cursor size multiplier (default 1)'),
    settle: z.number().optional().describe('Seconds a settled page stays still before the next action (default 0.6; longer still moments are trimmed)'),
    clickEffect: z.boolean().optional().describe('Click ripples (default true)'),
    motionBlur: z.boolean().optional().describe('Motion blur on camera moves and cursor glides (default true)'),
    cursorHide: z.union([z.number(), z.literal(false)]).optional().describe('Fade the cursor out after this many idle seconds (default 2.5; false = always shown)'),
    resolution: z
      .enum(['1080p', '1440p', '4k'])
      .optional()
      .describe('Output size. 1080p (default) suits almost everything. 1440p: sharper on retina screens, ~2x render time. 4k: only when asked, for short videos; ~4x render time and memory (capture defaults to crisp)'),
    keys: z.boolean().optional().describe('Keycap badges for press steps, e.g. ⌘ K (default false: on-screen text)'),
    labels: z
      .union([
        z.literal(false),
        z.object({
          position: z.enum(['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right']).optional().describe('default bottom-left'),
          numbered: z.boolean().optional().describe('Number badge (default true)'),
          accent: z.string().optional().describe('Badge colour #hex (default #5fd3a0); match the product brand colour'),
          theme: z
            .enum(['dark', 'light', 'auto'])
            .optional()
            .describe('Pill preset: dark (default) suits light pages, light suits dark pages, auto picks from the video under the label'),
          colors: z
            .object({
              background: z.string().optional().describe('Pill fill, e.g. "rgba(255,255,255,0.95)" or "#0f172a"'),
              border: z.string().optional().describe('Pill outline, e.g. "rgba(0,0,0,0.1)"'),
              text: z.string().optional().describe('Label text colour'),
              number: z.string().optional().describe('Number colour on the badge (default: dark or white from the accent)'),
              shadow: z.string().optional().describe('Drop shadow colour, e.g. "rgba(0,0,0,0.3)"'),
            })
            .optional()
            .describe('CSS colours (#hex, rgb(a), hsl(a), names) overriding the theme; pick them to fit the app (e.g. its surface, border and text colours) and keep text/background contrast high'),
          hold: z.union([z.number(), z.literal(false)]).optional().describe('Hide each label after N seconds (default false: stays until the next label / the end)'),
          size: z.number().optional().describe('Scale, 0.5-2 (default 1)'),
          text: z
            .record(z.string(), z.string())
            .optional()
            .describe('Render-time labels by step # (as in beats): add or fix labels without re-recording; "" removes one'),
        }),
      ])
      .optional()
      .describe('Step labels (steps with a label): look and position; false hides them'),
    frame: z.enum(['full', 'window']).optional().describe('full (default) = page fills the 16:9 video. window = framed browser on a gradient; only if asked.'),
    background: z.string().optional().describe('window frame background: aurora | ocean | sunset | forest | slate | paper (light) | #hex'),
    displayUrl: z.string().optional().describe('window only: address bar text'),
    padding: z.number().optional().describe('window only: margin as a fraction, 0-0.15'),
  })
  .describe('Look of the video; change later with takeone_render, no re-recording.');

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
const image = (buf) => ({ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' });

/** Compact, readable result: what an agent needs to decide its next move, nothing else. */
function summarize(r) {
  const lines = [];
  if (r.recordingId) lines.push(`recordingId: ${r.recordingId}`);
  if (r.output) lines.push(`video: ${r.output} (${r.duration}s; recorded ${r.recordedSeconds}s, rendered in ${r.renderSeconds}s)`);
  if (r.beats?.length) lines.push('beats (video time, step, action):', ...r.beats.map((b) => `  ${b.at}s–${b.end}s #${b.step} ${b.what}`));
  if (r.trimmedSeconds) lines.push(`trimmed ${r.trimmedSeconds}s of still time`);
  if (r.fastForwards?.length) lines.push(`fast-forwarded waits: ${r.fastForwards.map((f) => `${f.waitedSeconds}s at ${f.at}s`).join(', ')}`);
  if (r.warnings?.length) lines.push('warnings:', ...r.warnings.map((w) => `  - ${w}`));
  else if (r.output) lines.push('warnings: none');
  return lines.join('\n');
}

export function build() {
  const server = new McpServer({ name: 'takeone', version: '0.4.0' }, { capabilities: { tools: {} } });

  server.registerTool(
    'takeone_inspect',
    {
      description:
        'Open a page in a headless browser and return a compact accessibility outline (roles + names, URLs dropped, long lists ' +
        'collapsed). Use it to pick {role,name} targets before takeone_create. To see a later state (a dialog, a second page), pass the ' +
        'steps that lead there; they run instantly, not animated. Use scope (a CSS selector) to outline only one region. ' +
        'Inspecting has no recording cost, but steps do run for real (clicks submit forms).',
      inputSchema: z.object({
        url: z.string(),
        steps: z.array(z.record(z.string(), z.any())).optional().describe('Run these first; same format as takeone_create steps'),
        storageState: z.string().optional().describe('Playwright storageState JSON path for a logged-in session'),
        scope: z.string().optional().describe('CSS selector to outline only that region'),
        maxChars: z.number().optional().describe('Outline size cap (default 8000)'),
      }),
    },
    async ({ url, steps, storageState, scope, maxChars }) => {
      try {
        const r = await inspect({ url, steps, storageState, scope, maxChars });
        return text(`URL: ${r.url}\nTitle: ${r.title}\n\n${r.snapshot}`);
      } catch (e) {
        return fail(`takeone_inspect failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'takeone_create',
    {
      description: [
        'Record a product demo and render a 1920x1080 60fps MP4 where the page fills the whole frame. It blocks until the',
        'video is done (typically 1-4 minutes, real-time recording + rendering): wait for it instead of polling.',
        '',
        'How a run works: open url -> run setup steps (not recorded) -> record steps -> render.',
        'Automatic, so do not add them yourself: an animated cursor glides to every target (hand on clickables, I-beam in fields, hides when idle); the camera zooms toward clicks',
        'and typing and pans between nearby actions; click ripples; dead time is removed: once a page settles it stays ~0.6s, then the',
        'cursor moves on (waits, network idle and wait steps are trimmed), and long loading/AI streaming plays as a quick fast-forward; targets below the fold are scrolled into view smoothly.',
        '',
        'Actions: click | hover | type (visible typing; clears first; submit:true presses Enter) | fill (instant) | press |',
        'scroll (to target, or y pixels) | waitFor (until target is visible/hidden; default timeout 120s, costs nothing in',
        'the video) | wait (ms) | focus (camera zooms onto target and holds) | highlight (zoom + dim everything else: use',
        'once or twice for the key result) | goto | chapter (caption pill; only when the user wants on-screen text) |',
        'select (native <select>: value) | upload (files into a file input or chooser button) | request (API call to seed data; not shown).',
        '',
        'Step labels (optional; only for tutorials / when the user asks for on-screen instructions): add label:"Short instruction" to',
        'a step; it shows as a numbered pill (1, 2, 3...) from that step until the next label, morphing between steps. One short',
        'imperative per label, on the step that starts that instruction (not every click). style.labels sets position (default',
        'bottom-left), theme (dark | light | auto) or colors {background, border, text, number, shadow} and accent to match the app, hold; takeone_render with style.labels.text {"#": "text"} adds or fixes labels without re-recording.',
        '',
        'Tips: get targets from takeone_inspect; target the specific card/panel for focus/highlight, not a page-sized region;',
        'use zoom:false for navigation clicks. The result lists each step\'s time in the video, warnings phrased as fixes,',
        'and a small preview image of the moments after each action; check it and use takeone_render for look-only changes.',
        'If a step fails nothing is rendered: the reply has the error and the page outline at failure; fix and call again.',
      ].join('\n'),
      inputSchema: z.object({
        url: z.string().describe('Start URL'),
        steps: z.array(step).min(1).describe('Recorded steps'),
        setup: z.array(looseStep).optional().describe('Steps (same format) run after opening url, before recording (dismiss panels, open the right state). Not shown.'),
        output: z.string().optional().describe(`Final .mp4 path (default under ${OUTPUT_DIR})`),
        storageState: z.string().optional().describe('Playwright storageState JSON path for a logged-in session'),
        viewportWidth: z.number().optional().describe('Browser width in CSS px (default 1600; height is always 16:9)'),
        capture: z.enum(['smooth', 'balanced', 'crisp']).optional().describe('Page capture: balanced (default, 2x density) suits almost everything; smooth (1.5x) for animation-heavy pages (streaming, charts) where more page frames matter; crisp (2.5x) for heavy zooms on small text'),
        colorScheme: z.enum(['light', 'dark']).optional(),
        style: style.optional(),
        preview: z.boolean().optional().describe('Include the preview image (default true)'),
      }),
    },
    async (plan) => {
      try {
        const r = await createDemo(plan, { withPreview: plan.preview !== false });
        if (r.failure?.stage === 'validation') return fail(`Plan rejected before recording:\n- ${r.failure.problems.join('\n- ')}`);
        if (r.failure && !r.output) {
          const f = r.failure;
          return fail(
            [
              `Recording failed at step ${f.stepIndex}${f.step ? ` (${f.step.action})` : ''}: ${f.error}`,
              f.url && `Page URL at failure: ${f.url}`,
              r.note,
              r.similar?.length && `Similar elements on the page:\n${r.similar.join('\n')}`,
              f.ariaSnapshot && `Page outline at failure:\n${f.ariaSnapshot}`,
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }
        const content = [{ type: 'text', text: summarize(r) }];
        if (r.preview) content.push(image(r.preview));
        return { content };
      } catch (e) {
        return fail(`takeone_create failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'takeone_render',
    {
      description:
        'Re-render an existing recording with a different look (zoom level, autoZoom off, labels, idle handling...). Takes ' +
        'about as long as the video; no browser, no re-recording. Overwrites the original output unless output is given.',
      inputSchema: z.object({
        recordingId: z.string().describe('recordingId from takeone_create'),
        style: style.optional(),
        output: z.string().optional(),
        preview: z.boolean().optional().describe('Include the preview image (default true)'),
      }),
    },
    async ({ recordingId, style: st, output, preview }) => {
      try {
        const r = await rerender(recordingId, st ?? {}, output, { withPreview: preview !== false });
        const content = [{ type: 'text', text: summarize(r) }];
        if (r.preview) content.push(image(r.preview));
        return { content };
      } catch (e) {
        return fail(`takeone_render failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'takeone_frames',
    {
      description:
        'Contact sheet of a video for a closer look than the preview: exact times (at), or evenly spaced frames in a range. ' +
        'Tiles are 320px wide by default; use tileWidth 640 with few frames to read small text.',
      inputSchema: z.object({
        video: z.string(),
        at: z.array(z.number()).max(16).optional().describe('Exact times in seconds'),
        from: z.number().optional(),
        to: z.number().optional(),
        count: z.number().int().min(1).max(16).optional().describe('Evenly spaced frames when at is omitted (default 8)'),
        tileWidth: z.number().int().min(200).max(960).optional(),
      }),
    },
    async ({ video, at, from, to, count = 8, tileWidth = 320 }) => {
      try {
        const dur = await videoDuration(video);
        let times = at;
        if (!times?.length) {
          const a = from ?? 0;
          const b = Math.min(to ?? dur, dur);
          times = Array.from({ length: count }, (_, i) => a + ((i + 0.5) * (b - a)) / count);
        }
        times = times.map((t) => Math.min(Math.max(0, t), dur - 0.05));
        const cols = tileWidth >= 640 ? 2 : 4;
        const buf = await contactSheet(video, times, { tileWidth, cols });
        return { content: [{ type: 'text', text: `${video}: ${dur.toFixed(1)}s` }, image(buf)] };
      } catch (e) {
        return fail(`takeone_frames failed: ${e.message}`);
      }
    },
  );

  const highlightItem = z.union([z.object({ target, badge: z.string().optional() }).strict(), target]);

  server.registerTool(
    'takeone_screenshot',
    {
      description: [
        'Take still screenshots (PNG/JPEG) for docs, READMEs, changelogs, release notes or bug reports, in a fresh headless browser.',
        'Opens url -> runs setup steps -> takes each shot in order (each shot may run its own steps first, so one call can capture',
        'a whole flow: list page, open dialog, filled form...). Steps are the takeone_create step format but run instantly.',
        'Per shot: the viewport (default), fullPage, an element (target, with padding around it), or a clip region; highlight',
        'outlines elements (numbered when more than one, for "1. click here, 2. then here" docs); hide blanks out noise (cookie',
        'banners, chat widgets, personal data). frame:"window" puts the shot in a browser window on a gradient, like the videos.',
        'Animations are frozen and the caret hidden. Files are saved full size; the reply lists paths and shows small previews.',
        'If a step fails, the reply has the error and the page outline: fix it and call again.',
      ].join('\n'),
      inputSchema: z.object({
        url: z.string().describe('Start URL'),
        setup: z.array(looseStep).optional().describe('Steps run once after opening url, before any shot (dismiss banners, open the right page)'),
        shots: z
          .array(
            z.object({
              name: z.string().optional().describe('File name without extension (default shot-1, shot-2...)'),
              steps: z.array(looseStep).optional().describe('Steps run just before this shot (after the previous shot)'),
              target: target.optional().describe('Capture only this element (plus padding)'),
              padding: z.number().optional().describe('target: CSS px of page around the element (default 16)'),
              fullPage: z.boolean().optional().describe('Whole scrollable page instead of the viewport'),
              clip: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe('Region in page CSS px'),
              highlight: z
                .union([z.array(highlightItem), highlightItem])
                .optional()
                .describe('Outline these elements; {target, badge} sets the badge text, e.g. {"target":{"role":"button","name":"Save"},"badge":"A"}'),
              numbered: z.boolean().optional().describe('Number the highlights (default: when more than one)'),
              hide: z.array(target).optional().describe('Elements to blank out (kept in layout) for this shot'),
              accent: z.string().optional().describe('Highlight colour (default #e5484d)'),
              frame: z.enum(['none', 'window']).optional().describe('Override the request frame for this shot'),
              wait: z.number().optional().describe('ms to wait before capturing (default 300)'),
              scrollTo: z.enum(['top', 'keep']).optional().describe('top = scroll to the top first (default for fullPage); keep = leave the scroll position'),
            }),
          )
          .max(20)
          .optional()
          .describe('Default: one viewport shot'),
        width: z.number().optional().describe('Viewport CSS px (default 1440)'),
        height: z.number().optional().describe('Viewport CSS px (default 900)'),
        scale: z.number().optional().describe('Device pixel ratio, 1-3 (default 2 = retina-sharp)'),
        colorScheme: z.enum(['light', 'dark']).optional(),
        format: z.enum(['png', 'jpeg']).optional().describe('default png'),
        quality: z.number().int().min(1).max(100).optional().describe('jpeg quality (default 90)'),
        frame: z.enum(['none', 'window']).optional().describe('none (default) = plain screenshot; window = browser window on a background'),
        background: z.string().optional().describe('window: aurora | ocean | sunset | forest | slate | paper | #hex | transparent (png)'),
        displayUrl: z.string().optional().describe('window: address bar text (default the page host + path)'),
        framePadding: z.number().optional().describe('window: CSS px of background around the window (default 64)'),
        hide: z.array(target).optional().describe('Elements to blank out in every shot'),
        accent: z.string().optional().describe('Highlight colour for every shot (default #e5484d)'),
        storageState: z.string().optional().describe('Playwright storageState JSON path for a logged-in session'),
        state: z.string().optional().describe('Name of a saved dev_state, instead of storageState'),
        vars: z.record(z.string(), z.any()).optional().describe('Values for {{vars.name}} in steps'),
        outputDir: z.string().optional().describe(`Folder for the files (default ${OUTPUT_DIR}/screenshots/<time>-<host>)`),
        preview: z.boolean().optional().describe('Show small previews of the shots in the reply (default true, up to 6)'),
      }),
    },
    async (args) => {
      try {
        const req = { ...args, ...(args.state && !args.storageState ? { storageState: statePath(args.state) } : {}) };
        if (args.background === 'transparent' && args.format === 'jpeg') return fail('background "transparent" needs format png');
        const r = await screenshot(req);
        const lines = [`saved ${r.shots.length} screenshot${r.shots.length === 1 ? '' : 's'} in ${r.dir}:`];
        for (const sh of r.shots) lines.push(`  ${sh.path} (${sh.width}x${sh.height}) ${sh.url}`);
        const content = [{ type: 'text', text: lines.join('\n') }];
        if (args.preview !== false) {
          for (const sh of r.shots.slice(0, 6)) content.push({ type: 'image', data: (await previewImage(sh.buf)).toString('base64'), mimeType: 'image/jpeg' });
        }
        return { content };
      } catch (e) {
        const saved = e.saved?.length ? `\nSaved before the failure:\n${e.saved.map((s) => `  ${s.path}`).join('\n')}` : '';
        return fail(`takeone_screenshot failed: ${e.message}${saved}`);
      }
    },
  );

  // ------------------------------------------------------------------ dev environment (next to the chrome-devtools MCP)
  // chrome-devtools drives the page on the DevTools port; these tools set the stage around it. Project specifics
  // (service URLs, accounts, login recipes, URLs to block) come from the caller, i.e. project instructions.

  const chromeUrl = z.string().optional().describe(`DevTools endpoint of the browser chrome-devtools uses (default ${DEFAULT_CHROME_URL})`);
  const mailpitUrl = z.string().optional().describe(`Mailpit web/API URL (default ${DEFAULT_MAILPIT_URL})`);

  server.registerTool(
    'dev_status',
    {
      description:
        'Check the local test environment in one call: the DevTools Chrome (always) plus the services you list. One line each: up/DOWN, URL, ' +
        'detail (HTTP status, tcp, pid), and the start command to ask the user for if down. Use before browser testing. Never start services yourself.',
      inputSchema: z.object({
        services: z
          .array(
            z.object({
              name: z.string(),
              url: z.string().optional().describe('http(s) URL (any HTTP answer = up) or "host:port" (TCP connect), e.g. "127.0.0.1:5432"'),
              process: z.string().optional().describe('Instead of url: regex over running command lines, for workers without a port'),
              start: z.string().optional().describe('Command the user runs to start it (shown when down)'),
              optional: z.boolean().optional().describe('Show as "off" instead of DOWN'),
            }),
          )
          .optional(),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        return text(await devStatus(args));
      } catch (e) {
        return fail(`dev_status failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_chrome_start',
    {
      description:
        'Start Chrome on the DevTools port for chrome-devtools and dev_run. Default: headless with a throwaway profile. Closer to a real user: ' +
        'headless false (a visible window; Google/OAuth sign-ins often refuse headless), profile "<name>" (kept between runs, logins survive), ' +
        'channel, lang, timezone, fakeMedia (camera/mic), extensions (unpacked folders). If a Chrome already listens there it is reused, never ' +
        'replaced. Stop it with dev_chrome_stop when done. To use the user\'s own signed-in Chrome instead, they start chrome-devtools with --autoConnect.',
      inputSchema: z.object({
        headless: z.boolean().optional().describe('false = visible window (default true)'),
        profile: z.string().optional().describe('Persistent profile name, kept in takeone output/profiles/<name> (default: throwaway)'),
        channel: z.enum(['stable', 'beta', 'dev', 'canary']).optional().describe('Installed Chrome channel (default: system Chrome)'),
        width: z.number().int().optional().describe('Window width (default 1440)'),
        height: z.number().int().optional().describe('Window height (default 900)'),
        url: z.string().optional().describe('First page (default about:blank)'),
        lang: z.string().optional().describe('UI and Accept-Language, e.g. "de-DE"'),
        timezone: z.string().optional().describe('IANA zone for the whole browser, e.g. "America/New_York" (dev_emulate changes it later without a restart)'),
        proxy: z.string().optional().describe('Proxy server, e.g. "http://127.0.0.1:8080"'),
        acceptInsecureCerts: z.boolean().optional().describe('Ignore TLS certificate errors (self-signed local HTTPS)'),
        fakeMedia: z.boolean().optional().describe('Fake camera and microphone, permission prompts auto-allowed'),
        extensions: z.array(z.string()).optional().describe('Unpacked extension folders to load'),
        args: z.array(z.string()).optional().describe('Extra Chrome flags'),
        chromePath: z.string().optional().describe('Browser binary (default: CHROME_PATH, system Chrome/Chromium, else Playwright\'s)'),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        return text(await chromeStart(args));
      } catch (e) {
        return fail(`dev_chrome_start failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_chrome_stop',
    {
      description: 'Stop the Chrome started by dev_chrome_start (deletes a throwaway profile, keeps a named one) and close dev_run users. Never touches a Chrome the user started.',
      inputSchema: z.object({}),
    },
    async () => {
      try {
        return text(await chromeStop());
      } catch (e) {
        return fail(`dev_chrome_stop failed: ${e.message}`);
      }
    },
  );

  const runTarget = z
    .union([
      z.string().describe('CSS selector'),
      z.object({
        role: z.string().optional(),
        name: z.string().optional(),
        text: z.string().optional(),
        label: z.string().optional(),
        placeholder: z.string().optional(),
        testId: z.string().optional(),
        selector: z.string().optional().describe('Alone: CSS selector. With role/text/...: search only inside it'),
        exact: z.boolean().optional(),
        nth: z.number().int().optional(),
        frame: z.string().optional().describe('CSS selector of the iframe the element is in'),
      }),
    ])
    .describe('Element, e.g. {"role":"button","name":"Verify"} or {"placeholder":"Email"}');

  const runStep = z.object({
    action: z.enum(RUN_ACTIONS),
    target: runTarget.optional(),
    url: z.string().optional().describe('goto'),
    text: z.string().optional().describe('fill/type: text; waitFor/expect: visible text (with target: text the element contains); dialog: prompt answer'),
    submit: z.boolean().optional().describe('fill/type: press Enter afterwards'),
    key: z.string().optional().describe('press: e.g. "Enter", "Control+K"'),
    value: z.string().optional().describe('select: option value; expect: input value'),
    label: z.string().optional().describe('select: option label'),
    checked: z.boolean().optional().describe('check (default true)'),
    double: z.boolean().optional().describe('click: double-click'),
    button: z.enum(['left', 'right', 'middle']).optional().describe('click'),
    modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift', 'ControlOrMeta'])).optional().describe('click'),
    to: z.union([runTarget, z.string()]).optional().describe('drag: drop target; mail: recipient'),
    files: z.union([z.string(), z.array(z.string())]).optional().describe('upload: file path(s), on the <input type=file> (hidden is fine)'),
    y: z.number().optional().describe('scroll without target: pixels (default 600)'),
    accept: z.boolean().optional().describe('dialog: accept (default) or dismiss the next alert/confirm/prompt; put it before the step that opens it'),
    state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional().describe('waitFor/expect (default visible)'),
    count: z.number().int().optional().describe('expect: number of elements matching target'),
    not: z.boolean().optional().describe('expect: negate'),
    contains: z.string().optional().describe('waitForUrl/expect: URL substring'),
    matches: z.string().optional().describe('waitForUrl/expect: URL regex'),
    ms: z.number().optional().describe('wait'),
    delay: z.number().optional().describe('type: ms between keys (default 30)'),
    subject: z.string().optional().describe('mail: subject regex'),
    codePattern: z.string().optional().describe('mail: regex for the code (group 1 if present; default first 6-digit, else 4-8 digit number)'),
    linkPattern: z.string().optional().describe('mail: regex the wanted link must match'),
    secret: z.string().optional().describe('totp: base32 secret or otpauth:// URI; sets {{totp}}'),
    save: z.string().optional().describe('mail/totp: variable name (default "mail" / "totp")'),
    path: z.string().optional().describe('screenshot: file (default takeone output/dev)'),
    fullPage: z.boolean().optional().describe('screenshot'),
    maxChars: z.number().optional().describe('snapshot: outline size (default 3000)'),
    timeout: z.number().optional().describe('ms (mail default 30000, others stepTimeout)'),
  });

  server.registerTool(
    'dev_run',
    {
      description:
        'Run a list of steps in the DevTools Chrome (the same browser and session chrome-devtools drives) in one call: a login, reaching a ' +
        'state, or a quick end-to-end check with expect steps. Actions: goto click fill type press select check hover drag upload scroll ' +
        'dialog waitFor waitForUrl wait expect snapshot screenshot mail totp. "mail" waits for a Mailpit email sent since the previous step ' +
        'and sets {{mail.code}} / {{mail.link}}; "totp" sets {{totp}}; {{name}} also reads vars. user: a named isolated browser context ' +
        '(own cookies), for two people side by side. state: a saved dev_state to start from. Console errors, exceptions and failed/4xx/5xx ' +
        'requests during the run are listed (errors: "fail" fails the run on them). Reply: "OK n/n steps → URL", or the failing step with ' +
        'a page outline and screenshot path.',
      inputSchema: z.object({
        url: z.string().optional().describe('Open this first (absolute). Relative goto steps resolve against the current page'),
        steps: z.array(runStep),
        vars: z.record(z.string(), z.any()).optional().describe('Values for {{name}} in steps, e.g. {"email":"qa@example.com"}'),
        user: z.string().optional().describe('Named isolated user (own cookies and storage, kept until dev_state close-user or dev_chrome_stop)'),
        state: z.string().optional().describe('Saved dev_state to load first (with user: only when that user is created)'),
        errors: z.enum(['report', 'fail', 'ignore']).optional().describe('Problems seen during the run (default report)'),
        ignoreErrors: z.array(z.string()).optional().describe('Substrings of known-noise errors/URLs to leave out'),
        block: z.array(z.string()).optional().describe('URL substrings to answer with an empty 200 during the run'),
        newPage: z.boolean().optional().describe('Use a new tab (default: a tab already on the url origin, else a blank or the first tab)'),
        stepTimeout: z.number().optional().describe('ms per step (default 15000)'),
        screenshotDir: z.string().optional().describe('Where screenshots go (default takeone output/dev)'),
        chromeUrl,
        mailpitUrl,
      }),
    },
    async (args) => {
      try {
        return text(await devRun(args));
      } catch (e) {
        return fail(`dev_run failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_mail',
    {
      description:
        'Newest email in a local Mailpit (login codes, invites, resets): `code 123456 — "Subject" to x, 5s ago` plus links. ' +
        'Filter by recipient, subject and age; wait polls until one arrives. body: true adds the text.',
      inputSchema: z.object({
        to: z.string().optional().describe('Recipient address'),
        subject: z.string().optional().describe('Subject regex'),
        since: z.union([z.number(), z.string()]).optional().describe('Only mail newer than this: seconds ago, or an ISO time'),
        wait: z.number().optional().describe('Seconds to wait for a matching mail (default 0)'),
        codePattern: z.string().optional().describe('Regex for the code (group 1 if present)'),
        linkPattern: z.string().optional().describe('Only list links matching this regex'),
        body: z.boolean().optional().describe('Include the text body (1500 chars)'),
        mailpitUrl,
      }),
    },
    async (args) => {
      try {
        return text(await devMail(args));
      } catch (e) {
        return fail(`dev_mail failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_snippet',
    {
      description:
        'Ready-to-use inputs for chrome-devtools tools: block-requests (mock_network calls, or a navigate_page initScript fallback that stubs ' +
        'fetch/XHR/beacon), unhide-file-input (evaluate_script before upload_file on hidden file inputs), scroll-container (step through an ' +
        'inner scrolling element for screenshots), devtools-bridge (how the app can expose its own debug tools to the agent).',
      inputSchema: z.object({
        name: z.enum(SNIPPETS),
        patterns: z.array(z.string()).optional().describe('block-requests: URL substrings'),
        selector: z.string().optional().describe('scroll-container: the scrolling element (default "main")'),
      }),
    },
    async (args) => {
      try {
        return text(devSnippet(args));
      } catch (e) {
        return fail(`dev_snippet failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_state',
    {
      description:
        'Saved logins for the DevTools Chrome. save: cookies plus localStorage of open app tabs (or origins) to a named state; with user, from ' +
        'that dev_run user. load: put a saved state back (then reload the tab). clear: sign out completely (cookies, storage, IndexedDB, cache, ' +
        'service workers) for origins, default the open tabs. list, delete, close-user (end a dev_run user). Same format as Playwright ' +
        'storageState, so a saved state also works as takeone_create storageState. Log in once with dev_run, save, and later tests start signed in.',
      inputSchema: z.object({
        action: z.enum(['save', 'load', 'clear', 'list', 'delete', 'close-user']),
        name: z.string().optional().describe('State name, e.g. "admin", "free-user" (save/load/delete); close-user: the user (omit = all)'),
        origins: z.array(z.string()).optional().describe('save/clear: app origins, e.g. ["http://localhost:5173"] (default: origins of open tabs)'),
        user: z.string().optional().describe('save: take it from this dev_run user instead of the shared session'),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        if (['save', 'load', 'delete'].includes(args.action) && !args.name && !(args.action === 'save' && args.user)) throw new Error(`${args.action} needs name`);
        return text(await devState(args));
      } catch (e) {
        return fail(`dev_state failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_emulate',
    {
      description:
        'Emulation chrome-devtools emulate does not cover, on every tab (open and new) until reset: timezone, locale (Intl, navigator.language, ' +
        'Accept-Language), permissions per origin (granted/denied/prompt: camera, microphone, notifications, geolocation, clipboard-read, ' +
        'clipboard-write, midi, local-fonts, window-management, storage-access), clock (set a date, shift by seconds, freeze) for expiry and ' +
        '"x days ago" checks, and idle state. Calls merge with earlier ones. Held by the takeone server: a restart drops it.',
      inputSchema: z.object({
        timezone: z.string().optional().describe('IANA zone, e.g. "Asia/Tokyo"; "" clears'),
        locale: z.string().optional().describe('e.g. "fr-FR"; "" clears'),
        permissions: z.record(z.string(), z.enum(['granted', 'denied', 'prompt'])).optional().describe('e.g. {"notifications":"denied","clipboard-read":"granted"}'),
        origin: z.string().optional().describe('permissions: origin (default: the first open app tab)'),
        clock: z
          .object({
            set: z.string().optional().describe('ISO date the page should think it is now'),
            shift: z.number().optional().describe('Move the page clock by this many seconds (e.g. 86400 = a day later); adds up'),
            freeze: z.boolean().optional().describe('Stop the clock at that moment'),
            reset: z.boolean().optional(),
          })
          .optional()
          .describe('Page Date only (Date.now, new Date); timers and the server keep real time'),
        idle: z.enum(['active', 'idle', 'locked', '']).optional().describe('Idle Detection API state; "" clears'),
        reset: z.boolean().optional().describe('Drop all dev_emulate overrides'),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        return text(await devEmulate(args));
      } catch (e) {
        return fail(`dev_emulate failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_watch',
    {
      description:
        'Watch the whole DevTools Chrome session, across tabs and navigations (chrome-devtools only keeps recent navigations): uncaught ' +
        'exceptions, console.error, failed and 4xx/5xx requests, and streams (WebSocket, EventSource, streamed fetch such as SSE/NDJSON ' +
        'AI responses): messages, error payloads, streams that break mid-way, end empty or stall. logs: tail server log files or commands ' +
        '(e.g. docker logs) so each 5xx or broken stream shows the server lines written around it, and dev_run does the same. start ' +
        'before testing; report gives a grouped summary (and starts a new window unless clear: false); har: true also records every ' +
        'request for a HAR file; stop ends it.',
      inputSchema: z.object({
        action: z.enum(['start', 'report', 'stop']),
        warnings: z.boolean().optional().describe('start: include console warnings'),
        har: z.boolean().optional().describe('start: record requests for a HAR; report: write the HAR now'),
        ignore: z.array(z.string()).optional().describe('start: substrings of known noise to drop'),
        ignoreStatus: z.array(z.number()).optional().describe('start: HTTP statuses that are expected, e.g. [401]'),
        clear: z.boolean().optional().describe('report: count from now on next time (default true)'),
        harPath: z.string().optional().describe('report/stop: where the HAR goes (default takeone output/dev)'),
        logs: z
          .array(
            z.object({
              name: z.string().optional().describe('Short label, e.g. "api"'),
              file: z.string().optional().describe('Log file to follow (only lines written from now on)'),
              command: z.array(z.string()).optional().describe('Or a command as argv, no shell, e.g. ["docker","logs","-f","--since","1s","api"]'),
              cwd: z.string().optional().describe('command: working directory'),
              pattern: z.string().optional().describe('Regex for error lines in this log'),
            }),
          )
          .optional()
          .describe('start: server logs to follow; from project instructions'),
        logPattern: z.string().optional().describe('start: regex for error lines (default: error, exception, traceback, panic, fatal, 5xx)'),
        stallSeconds: z.number().optional().describe('An open stream with no data for this long is reported as stalled (default 30)'),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        return text(await devWatch(args));
      } catch (e) {
        return fail(`dev_watch failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_diff',
    {
      description:
        'Visual regression check: screenshot a tab (or one element) and compare it with a named baseline. The first call saves the baseline. ' +
        'Reply: PASS with the changed share, or DIFF with the changed area, file paths and a baseline | current | diff image. mask hides ' +
        'changing parts (timestamps, avatars). update: true accepts the new look.',
      inputSchema: z.object({
        name: z.string().describe('Baseline name, e.g. "settings-page"'),
        page: z.string().optional().describe('Substring of the tab URL (default: the active tab)'),
        selector: z.string().optional().describe('CSS selector: only this element'),
        fullPage: z.boolean().optional(),
        mask: z.array(z.string()).optional().describe('CSS selectors hidden during the shot'),
        threshold: z.number().optional().describe('Per-pixel colour difference that counts, 0-1 (default 0.1)'),
        maxDiff: z.number().optional().describe('Share of pixels allowed to differ, 0-1 (default 0.001)'),
        update: z.boolean().optional().describe('Replace the baseline with the current look'),
        baselineDir: z.string().optional().describe('Folder for baselines, e.g. one in the app repo (default takeone output/baselines)'),
        chromeUrl,
      }),
    },
    async (args) => {
      try {
        const r = await devDiff(args);
        return r.image ? { content: [{ type: 'text', text: r.text }, image(r.image)] } : text(r.text);
      } catch (e) {
        return fail(`dev_diff failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_suite',
    {
      description:
        'Saved dev_run flows as a regression suite, stored as JSON in the app repo (default dir: TAKEONE_FLOWS_DIR, e.g. ' +
        '"<repo>/.takeone/flows"). save: keep a dev_run that passed as a named flow (flow = the dev_run arguments; needs = flows to run ' +
        'first, such as a login; tags to pick groups). run: all flows, or by names/tags, in order with their needs; reply is a pass/fail ' +
        'table and the failing steps. Flows fail on console errors and failed requests unless they set errors. Secrets go in as ' +
        '{{env.NAME}}, read from the takeone server environment. list, delete.',
      inputSchema: z.object({
        action: z.enum(['list', 'save', 'run', 'delete']),
        dir: z.string().optional().describe('Flows folder (default TAKEONE_FLOWS_DIR)'),
        name: z.string().optional().describe('save/delete: flow name, e.g. "checkout-happy-path"'),
        flow: z
          .object({
            url: z.string().optional(),
            steps: z.array(runStep),
            vars: z.record(z.string(), z.any()).optional(),
            user: z.string().optional(),
            state: z.string().optional(),
            errors: z.enum(['report', 'fail', 'ignore']).optional(),
            ignoreErrors: z.array(z.string()).optional(),
            block: z.array(z.string()).optional(),
            newPage: z.boolean().optional(),
            stepTimeout: z.number().optional(),
          })
          .optional()
          .describe('save: the dev_run arguments'),
        description: z.string().optional().describe('save: what the flow checks'),
        tags: z.array(z.string()).optional().describe('save: labels; run: only flows with one of these'),
        needs: z.array(z.string()).optional().describe('save: flows that must pass first (run once per suite run)'),
        names: z.array(z.string()).optional().describe('run: only these flows (plus their needs)'),
        bail: z.boolean().optional().describe('run: stop at the first failure'),
        errors: z.enum(['report', 'fail', 'ignore']).optional().describe('run: default for flows that do not set it (default fail)'),
        overwrite: z.boolean().optional().describe('save: replace an existing flow'),
        stepTimeout: z.number().optional(),
        chromeUrl,
        mailpitUrl,
      }),
    },
    async (args) => {
      try {
        if (['save', 'delete'].includes(args.action) && !args.name) throw new Error(`${args.action} needs name`);
        return text(await devSuite(args));
      } catch (e) {
        return fail(`dev_suite failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_totp',
    {
      description: 'Current TOTP code (authenticator-app 2FA) for a test account\'s secret. In dev_run use a totp step instead.',
      inputSchema: z.object({
        secret: z.string().describe('Base32 secret or otpauth:// URI'),
        digits: z.number().int().optional(),
        period: z.number().int().optional(),
        algorithm: z.enum(['sha1', 'sha256', 'sha512']).optional(),
      }),
    },
    async (args) => {
      try {
        return text(devTotp(args));
      } catch (e) {
        return fail(`dev_totp failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    'dev_plan',
    {
      description:
        'Turn dev_run steps into a takeone_create plan, to record a bug repro or a feature walkthrough as a video. Logins with mail/totp ' +
        'cannot be replayed: log in with dev_run, dev_state save, and pass state plus the steps after the login.',
      inputSchema: z.object({
        url: z.string().describe('Where the video starts'),
        steps: z.array(runStep),
        vars: z.record(z.string(), z.any()).optional(),
        state: z.string().optional().describe('Saved dev_state to record signed in'),
        setupSteps: z.number().int().optional().describe('The first n steps run before recording starts (not shown)'),
        output: z.string().optional().describe('Video path (.mp4)'),
      }),
    },
    async (args) => {
      try {
        return text(devPlan(args));
      } catch (e) {
        return fail(`dev_plan failed: ${e.message}`);
      }
    },
  );

  return server;
}

// Run over stdio only when started directly (src/http.mjs imports build for the HTTP transport).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) serveStdio(build);
