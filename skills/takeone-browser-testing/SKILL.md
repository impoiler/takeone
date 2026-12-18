---
name: takeone-browser-testing
description: Test a web app end to end like a real user with the chrome-devtools MCP plus takeone's dev_* tools (environment check, Chrome with real profiles, logins with email codes or TOTP, saved sessions, two users side by side, timezone/locale/clock/permissions, session-wide error, stream and server-log watching, saved regression flows, visual diffs, video repros). Use when asked to test, QA, verify, reproduce or debug something in the browser.
---

# Browser testing with chrome-devtools + takeone

chrome-devtools drives pages (take_snapshot, click, fill, list_network_requests, performance, lighthouse, mock_network).
takeone's `dev_*` tools prepare the browser and collect evidence. Both talk to the same Chrome on the DevTools port,
so a login done by `dev_run` is there for chrome-devtools, and the reverse.

Project details (service URLs, test accounts, login recipe, TOTP secrets, noise to ignore) come from the project's
instructions. Do not invent them. Never start or restart app services yourself: ask the user.

## The loop

1. **Check.** `dev_status` with the project's services. If anything is DOWN, give the user the start command it shows and stop.
2. **Browser.** No Chrome on the port: `dev_chrome_start`. Use `headless: false` when the user wants to watch, or for
   Google/OAuth sign-in. Use `profile: "<name>"` to keep logins between sessions. If the user wants their own
   signed-in Chrome, they set up chrome-devtools with `--autoConnect` instead (Chrome 144+, remote debugging enabled
   at chrome://inspect/#remote-debugging). That browser holds their real accounts, so be careful in it.
3. **Watch.** `dev_watch start` before doing anything.
   - Pass the project's server logs as `logs` (a file, or a command such as `docker logs -f`). Every 5xx, failed
     request and broken stream then comes with the server lines written around it.
   - `har: true` when a bug report may need the network log.
   - For chat or AI features, watch the streams section: error payloads, streams that break mid-way, end empty, or
     stall.
4. **Sign in.**
   - `dev_state list`. If a fresh state exists, load it with `dev_state load` or pass `state` to `dev_run`.
   - Otherwise log in with the project's `dev_run` recipe. Use `mail` steps for email codes and links, `totp` for
     authenticator 2FA. Then `dev_state save` it.
   - Passkeys: chrome-devtools `configure_webauthn` (needs `--categoryWebauthn`).
5. **Set the scene.**
   - `dev_emulate`: timezone, locale, clock (`set` / `shift` for expiry, trials, "3 days ago"), permissions (denied
     notifications or camera), idle.
   - chrome-devtools `emulate`: viewport and mobile, network throttling, CPU, dark mode, reduced motion, geolocation.
   - `mock_network`: error and empty responses from the API.
6. **Test.**
   - Scripted paths: `dev_run` with `expect` steps (text, URL, element count, input value, hidden) and
     `errors: "fail"`.
   - Exploring: chrome-devtools `take_snapshot` → act → `take_snapshot`.
   - Regression: `dev_suite run` (all flows, or by `tags` such as `smoke`) before and after a change. When a new
     `dev_run` check passes and is worth keeping, `dev_suite save` it with `needs` (e.g. the login flow). Secrets go
     in as `{{env.NAME}}`, never in plain text.
   - Two people (invites, sharing, roles): `dev_run` with `user: "alice"` and `user: "bob"`. Each gets its own
     cookies, and chrome-devtools sees their tabs in `list_pages`.
7. **Check what broke.** Call `dev_watch report` after each flow. It covers every tab and navigation, including
   errors the UI hid.
8. **Look.** `dev_diff` against named baselines for screens that should not change. Mask timestamps and avatars.
   `update: true` only when the change is intended.
9. **Report.** Give the failing step, expected vs actual, the `dev_watch` problems, the screenshot path, the HAR
   path, and the steps to reproduce. For a video repro: `dev_plan` (state + steps) → `takeone_create`.
10. **Clean up.**
    - `dev_emulate reset`, `dev_watch stop`, `dev_state close-user`.
    - `dev_chrome_stop` only for a Chrome you started.
    - `dev_state clear` to sign out for a first-run test.

## Habits

- Read pages with `take_snapshot`. Use screenshots only when the look matters (they cost far more context).
- Prefer `fill_form` over repeated `fill` in chrome-devtools. In `dev_run`, batch steps into one call.
- Retry a flaky step once. If it fails again, report it as flaky with both outcomes. Do not loop.
- Saved states hold live session tokens. Never paste their contents into chat, commits or tickets.
- Apps that expose debug tools (`dev_snippet devtools-bridge`) let you read the store, flip flags and seed data
  through `list_3p_developer_tools` / `execute_3p_developer_tool`. Prefer that to clicking through admin UIs to set up
  state.
