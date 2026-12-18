# takeone

An MCP server for product videos and screenshots. An agent writes a plan; takeone records it in headless Chromium and
renders a polished full-bleed 60fps MP4 (1080p by default). It also takes still screenshots for docs and adds
browser-testing tools that sit next to the [chrome-devtools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp).

## Requirements

- Node.js 20+
- `ffmpeg` and `ffprobe` on `PATH` (with libx264)
- Linux or macOS (encoders run under `nice`)
- Chromium for Playwright: `npx playwright install chromium` (on Linux add `--with-deps` for system libraries)

## Install

```
git clone <this repo> takeone && cd takeone
npm install
npx playwright install chromium
npm run demo            # renders examples/orbit-plan.json into output/
```

### Add it to an MCP client

Claude Code (from anywhere):

```
claude mcp add takeone -- node /path/to/takeone/src/server.mjs
```

Inside this repo, `.mcp.json` already registers it. Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.takeone]
command = "node"
args = ["/path/to/takeone/src/server.mjs"]
```

Any other client: run `node /path/to/takeone/src/server.mjs` over stdio, or use the HTTP transport below.

### Environment variables

All optional.

| variable | default | what |
|---|---|---|
| `TAKEONE_OUTPUT_DIR` | `<repo>/output` | videos, recordings, screenshots, states, profiles |
| `TAKEONE_SCRATCH` | `$XDG_CACHE_HOME/takeone` or `~/.cache/takeone` | scratch space for renders |
| `TAKEONE_HTTP_HOST` / `TAKEONE_HTTP_PORT` / `TAKEONE_HTTP_TOKEN` | `127.0.0.1` / `3030` / none | HTTP transport |
| `TAKEONE_CHROME_URL` | `http://127.0.0.1:9222` | DevTools Chrome for the `dev_*` tools |
| `TAKEONE_MAILPIT_URL` | `http://127.0.0.1:8025` | Mailpit for `dev_mail` |
| `TAKEONE_FLOWS_DIR` | none | default `dev_suite` folder |
| `CHROME_PATH` | system Chrome/Chromium, else Playwright's | browser for `dev_chrome_start` |

## Pipeline

1. **Validate** the plan (missing fields, bad zoom, wrong extension) before any browser starts.
2. **Record** (`src/recorder.mjs`): open `url` → run `setup` (not recorded) → record `steps`. The viewport is always
   16:9 (default 1600x900). Frames come from the CDP screencast (`capture` smooth/balanced/crisp = 1.5x/2x/2.5x
   density). Every cursor move, click, keystroke, scroll, focus beat and step boundary goes into `recording.json`.
   A failed step returns the error, similar elements and a compact page outline; nothing is rendered.
3. **Render** (`src/renderer.mjs`, Skia in worker threads → x264 chunks → lossless concat, low CPU priority):
   - page fills the frame; cursor and camera are drawn at 60fps from the timeline
   - spring camera zooms toward clicks/typing, pans between nearby actions, and pulls back to show the whole page
     when a click changes much of it (measured from the captured frames)
   - long idle stretches (page loads, AI streaming) become a 0.6–2s fast-forward (`style.idle: 'cut'` to jump)
   - highlight = zoom + dim the rest; the opening fades in and out, follows the element's own corner radius and has a
     soft light edge; chapter pills; `frame: 'window'` for a framed look
   - motion blur (180° shutter) on camera moves and a fading trail on cursor glides (`motionBlur: false` to disable)
   - cursor reacts: hand on clickable targets, I-beam in text fields (read from the page at record time), press
     squeeze on click, fades out after `cursorHide` idle seconds (default 2.5) and during highlights
   - `resolution`: `1080p` (default), `1440p` (~1.6x render time), `4k` (~3x render time, ~1.8GB peak memory; capture
     defaults to crisp). Everything is drawn in 1080p units and scaled (`src/scale.mjs`), so overlays keep their
     proportions and page text rasterizes at full output detail.
   - `keys: true`: keycap badges (⌘ K, Esc, Enter ↵) for `press` steps and submits; off by default (on-screen text)
   - step labels (opt-in, for tutorials): `"label": "Open settings"` on a step shows a numbered
     pill from that step until the next label. It pops in as the badge and unfurls; between steps the number rolls, the
     text crossfades and the width springs to fit; it collapses back into the badge at the end. `style.labels`:
     `position` (bottom-left default, bottom-center/right, top-left/center/right), `numbered`, `accent` (#hex), `hold`
     (seconds, default: until the next label), `size`, `theme` (`dark` default, `light`, or `auto` = picked from the
     video under the label), `colors` (`background`, `border`, `text`, `number`, `shadow`: CSS colours over the theme, to
     match the app), `text` (`{"<step #>": "text"}` adds/fixes labels on re-render,
     `""` removes one); `labels: false` hides them. `labelNumber` on a step overrides the count.
4. **Report**: per-step video times ("beats"), fast-forwards, warnings phrased as fixes, and a 1280px preview
   sheet of the moments right after each action.

## MCP tools

| tool | what |
|---|---|
| `takeone_inspect` | compact accessibility outline (URLs dropped, repeated rows collapsed), optional `steps` and `scope` |
| `takeone_create` | validate → record → render → beats, warnings, preview image |
| `takeone_render` | re-render a recording with a different look, no browser |
| `takeone_frames` | contact sheet at exact times (`at`) or a range |
| `takeone_screenshot` | still PNG/JPEG screenshots for docs (see below) |
| `dev_status` / `dev_chrome_start` / `dev_chrome_stop` / `dev_run` / `dev_mail` / `dev_state` / `dev_emulate` / `dev_watch` / `dev_diff` / `dev_suite` / `dev_totp` / `dev_plan` / `dev_snippet` | browser testing next to the chrome-devtools MCP (see below) |

### Screenshots

`takeone_screenshot` (`src/screenshot.mjs`) takes stills for docs, READMEs, changelogs and bug reports in a fresh headless
browser: open `url` → run `setup` → take each of `shots` in order. A shot can run its own `steps` first, so one call
captures a whole flow (list, open dialog, filled form). Per shot:

- what: the viewport (default), `fullPage`, an element (`target`, with `padding` around it, default 16px) or a `clip`
  region in page CSS px
- `highlight`: outline elements, numbered when there is more than one; `{target, badge: "Start here"}` sets the badge
  text; `accent` sets the colour
- `hide`: blank out noise (cookie banners, chat widgets, personal data); also request-wide
- `frame: "window"`: the shot in a browser window on the video backgrounds (`background`, `displayUrl`, `framePadding`;
  `background: "transparent"` for a PNG without one)

Viewport `width`/`height` default to 1440x900 at `scale` 2 (retina). Animations are frozen and the caret hidden.
`storageState` or a saved `dev_state` name (`state`) for logged-in pages. Files go to `outputDir` (default
`output/screenshots/<time>-<host>/<name>.png`); the reply lists the paths and shows small previews.

```json
{ "url": "http://localhost:5173/projects", "state": "qa", "hide": ["#intercom-container"],
  "shots": [
    { "name": "projects", "frame": "window", "highlight": { "target": { "role": "button", "name": "New project" }, "badge": "1" } },
    { "name": "new-project-dialog", "steps": [{ "action": "click", "target": { "role": "button", "name": "New project" } }],
      "target": { "role": "dialog" }, "padding": 24 } ] }
```

### Transports

- stdio: `node src/server.mjs` (what `.mcp.json` uses)
- Streamable HTTP: `node src/http.mjs` → `http://$TAKEONE_HTTP_HOST:$TAKEONE_HTTP_PORT/mcp` (defaults `127.0.0.1:3030`;
  `TAKEONE_HTTP_TOKEN` requires `Authorization: Bearer <token>`; `GET /health` is open). For remote clients or to put the
  server behind an MCP gateway.

Recordings live in `$TAKEONE_OUTPUT_DIR/recordings` and are pruned after 7 days.

## CLI / scripts

```
node src/cli.mjs create plan.json
node src/cli.mjs render <recordingId|dir> [style.json] [out.mp4]
node scripts/smoke.mjs <tool> '<json args>'          # call a tool over stdio
npm run test:dev                                     # end-to-end test of the dev_* tools (fixture app, own Chrome)
```

`test:dev` starts a fixture app (`scripts/fixtures/dev-app.html`, with WebSocket, SSE and broken/stalled streams) on
port 5299 and a throwaway Chrome on 9339, and writes only to a temp folder.

### Logged-in apps

Pass a Playwright `storageState` JSON path as `storageState` to `takeone_inspect` / `takeone_create`. One way to make
it: `npx playwright codegen --save-storage=state.json <url>`, log in, close the browser.

## Browser testing (with the chrome-devtools MCP)

End-to-end checks drive a Chrome on the DevTools port (default 9222) through the
[chrome-devtools MCP server](https://github.com/ChromeDevTools/chrome-devtools-mcp), which does the clicking,
snapshots, network, console, performance and Lighthouse. The `dev_*` tools cover what it doesn't. They are generic:
service URLs, accounts, login steps, secrets and URLs to block are arguments, so they belong in project instructions,
not here. The tools never start or stop app servers, and never touch a Chrome they didn't start.

| tool | what |
|---|---|
| `dev_status` | the DevTools Chrome plus the `services` you list (`{name, url}` with an http URL or `host:port`, or `{name, process}` regex; optional `start` hint, `optional`): one up/DOWN line each, plus active emulation, watch and users |
| `dev_chrome_start` / `dev_chrome_stop` | Chrome on the DevTools port. Default headless with a throwaway profile. `headless: false` for a visible window, `profile` for a kept one (`output/profiles/<name>`), `channel`, `lang`, `timezone`, `proxy`, `acceptInsecureCerts`, `fakeMedia` (camera/mic), `extensions` (unpacked; uses Chrome for Testing because branded Chrome 137+ ignores `--load-extension`), `args`. Reuses a Chrome already listening; stop kills only its own and keeps named profiles |
| `dev_run` | a step list in the DevTools Chrome in one call: `goto click fill type press select check hover drag upload scroll dialog waitFor waitForUrl wait expect snapshot screenshot mail totp`. `expect` checks text, URL, element count, input value or hidden. `mail` waits for a Mailpit email sent since the previous step and sets `{{mail.code}}` / `{{mail.link}}`; `totp` sets `{{totp}}`; `vars` fill `{{name}}`. `user` runs in a named isolated context (own cookies, kept for later calls) for multi-user flows; `state` starts from a saved state; targets take `frame` for iframes. Console errors, exceptions and failed/4xx/5xx requests during the run are listed (`errors: "fail"` fails on them). `block` answers URL substrings with an empty 200 during the run |
| `dev_state` | `save` cookies + localStorage (shared session, or a `user`) under a name, `load`, `clear` (cookies, storage, IndexedDB, caches, service workers per origin), `list`, `delete`, `close-user`. Playwright `storageState` format, so a state is also a `takeone_create` `storageState`. Files in `output/states`, mode 600 |
| `dev_emulate` | what chrome-devtools `emulate` lacks, on every tab until reset: `timezone`, `locale` (Intl, `navigator.language`, Accept-Language), `permissions` per origin (granted/denied/prompt), `clock` (`set`, `shift`, `freeze` for the page's `Date`), `idle` |
| `dev_watch` | `start` / `report` / `stop`: uncaught exceptions, `console.error`, failed and 4xx/5xx requests across all tabs and navigations, grouped; `har: true` writes a HAR. Streams too: WebSocket frames, EventSource events and streamed fetch responses (SSE, NDJSON), flagging error payloads, streams that break mid-way, end empty or stall (`stallSeconds`). `logs` follows server log files or commands (`{name, file}` or `{name, command: [argv]}`, no shell), so each 5xx, failed request or broken stream shows the server lines written around it, matched by path when the line has it; `dev_run` adds the same lines to its own 5xx results |
| `dev_suite` | saved `dev_run` flows as a regression suite, JSON files in the app repo (`dir`, default `TAKEONE_FLOWS_DIR`). `save` a run that passed (`needs` flows to run first, `tags`), `run` all or by `names` / `tags` → pass/fail table plus the failing steps, `list`, `delete`. Flows fail on console errors and failed requests unless they set `errors`. Secrets go in as `{{env.NAME}}`; `save` warns about plain passwords and TOTP secrets |
| `dev_diff` | screenshot a tab or element and compare with a named baseline (first call saves it): PASS, or DIFF with changed area and a baseline / current / diff image. `mask`, `threshold`, `maxDiff`, `baselineDir`, `update` |
| `dev_mail` | newest Mailpit message (`to`, `subject`, `since`, `wait`, `codePattern`, `linkPattern`): code and links, `body: true` for the text |
| `dev_totp` | current authenticator code for a base32 secret or `otpauth://` URI |
| `dev_plan` | turns `dev_run` steps (+ a saved state) into a `takeone_create` plan, for a video repro |
| `dev_snippet` | chrome-devtools inputs: `block-requests` (`mock_network` calls, or an `initScript` fallback), `unhide-file-input`, `scroll-container`, `devtools-bridge` |

`dev_emulate` and `dev_watch` keep a DevTools connection open in the takeone server process (Chrome drops emulation
overrides when the session that set them goes away), and `dev_run` users keep a Playwright connection. Restarting the
takeone server ends all three.

Chrome sessions persist across calls, so a `dev_run` login leaves chrome-devtools logged in. Example login recipe, as
it might appear in project instructions:

```json
{ "url": "http://localhost:5173/", "vars": { "email": "qa@example.com" }, "block": ["/api/track"],
  "steps": [
    { "action": "click", "target": { "role": "button", "name": "Continue with Email" } },
    { "action": "fill", "target": "input[type=email]", "text": "{{email}}", "submit": true },
    { "action": "mail", "to": "{{email}}" },
    { "action": "type", "target": "input[inputmode=numeric]", "text": "{{mail.code}}" },
    { "action": "click", "target": { "role": "button", "name": "Verify" } },
    { "action": "waitForUrl", "matches": "^(?!.*/login)" },
    { "action": "expect", "target": { "role": "navigation" } } ] }
```

Then `dev_state save {name: "qa"}`. Later runs pass `state: "qa"` and skip the inbox.

Defaults: `TAKEONE_CHROME_URL` (`http://127.0.0.1:9222`), `TAKEONE_MAILPIT_URL` (`http://127.0.0.1:8025`),
`CHROME_PATH` (else system Chrome/Chromium, else Playwright's build). Every tool also takes them as arguments.

### Setting up chrome-devtools

Install it as a plugin so its skills come with it (a11y-debugging, cookie-debugging, debug-optimize-lcp,
memory-leak-debugging, troubleshooting):

```
/plugin marketplace add ChromeDevTools/chrome-devtools-mcp
/plugin install chrome-devtools-mcp@chrome-devtools-plugins
```

The plugin launches its own Chrome. To share the takeone Chrome instead, register the server against the port with
these flags. `claude mcp add` alone installs no skills, so add the plugin's skills by hand if you go this way:

```
claude mcp add chrome-devtools --scope user -- npx -y chrome-devtools-mcp@latest \
  --browserUrl=http://127.0.0.1:9222 \
  --categoryNetworkMocks --categoryWebauthn --memoryDebugging --experimentalVision \
  --categoryExperimentalThirdParty \
  --screenshotFormat=jpeg --screenshotMaxWidth=1280 \
  --maxNavigationSaved=10 \
  --no-performance-crux --no-usage-statistics --redactNetworkHeaders
```

- `--categoryNetworkMocks`: `mock_network` (API errors and empty states, blocking trackers on every load).
- `--categoryWebauthn`: virtual passkeys.
- `--memoryDebugging`: heap snapshot tools.
- `--experimentalVision`: `click_at` for canvas and custom widgets.
- `--categoryExperimentalThirdParty`: tools the app itself exposes (see `examples/devtools-bridge.js`).
- `--screenshotFormat` / `--screenshotMaxWidth`: smaller screenshots, so less context per image.
- `--maxNavigationSaved`: keeps console and network history for more navigations (1-25, default 3).
- `--no-performance-crux`: stops traces sending page URLs (internal and staging ones too) to Google's CrUX API.
- `--no-usage-statistics`: turns off telemetry.
- `--redactNetworkHeaders`: keeps auth headers out of the transcript.
- Optional: `--allowedUrlPattern` (Chrome 149+) keeps the agent on your app's origins. `--acceptInsecureCerts` is for
  local HTTPS.
- Extensions and PWA tools only work when chrome-devtools launches Chrome itself (pipe connection), not with
  `--browserUrl`.

**Using your own Chrome.** Register chrome-devtools with `--autoConnect` instead of `--browserUrl` (Chrome 144+).
Enable remote debugging at `chrome://inspect/#remote-debugging`, then allow the prompt when the agent connects. The
agent then works in your real profile, with every account you're signed into. On macOS, if it can't find
`DevToolsActivePort`, give the terminal or IDE access to Google Chrome under Privacy & Security > Files & Folders.
Point takeone at the same browser with `TAKEONE_CHROME_URL` only if that Chrome also listens on a port.

**Agent workflow.** Copy `skills/takeone-browser-testing` into `~/.claude/skills/` (or the project's
`.claude/skills/`). It describes the loop: status → Chrome → watch → sign in → set the scene → test → report → clean
up.

The browser, Mailpit and the app must be reachable from where takeone runs (the HTTP service included).
Headless Chrome from Playwright's cache falls back to `--no-sandbox` where the OS blocks its sandbox (e.g. Ubuntu's
AppArmor restrictions), as Playwright does.

## Running as a service

Renders are CPU- and memory-heavy (4k peaks around 1.8GB). takeone reads its own cgroup limits before starting a render,
so when running the HTTP transport as a long-lived service, put it in a cgroup with limits, e.g. a systemd unit with
`MemoryHigh=`, `MemoryMax=`, `CPUQuota=` and `KillMode=control-group` (so stopping it also stops ffmpeg), or a container
with memory/CPU limits.

## License

ISC (see `package.json`).
