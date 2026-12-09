---
name: launch-servers
description: Start this project's local dev/preview servers (the call-bridge server, the mock Teams test page) the right way, and know their ports, tokens, and gotchas. Use whenever asked to "launch the server", "start it up", "run it locally", or before any mock/live test that needs one of them running.
---

# Launching this project's servers

Never start these with Bash/PowerShell directly (`node server.js`, `node test/serve.js`, etc.) — always use
`preview_start`, which reads `.claude/launch.json` and opens a Browser pane tab at the right URL. Starting
them another way leaves no tab to drive with the Browser tools and can orphan a process on the port.

## `.claude/launch.json` configurations

| `name` | What it is | Port | Opens at |
|---|---|---|---|
| `bridge-server` | The real call-bridge server (`server/server.js`) | 8787 | `http://localhost:8787/` (the operator console) |
| `mock-teams` | Static file server for the extension's mock test page (`teams-auto-answer/test/serve.js`) | 8765 | `http://localhost:8765/` (404 — see below) |

Start either with `preview_start {name: "bridge-server"}` or `preview_start {name: "mock-teams"}`.
`preview_stop {serverId}` stops it; `preview_logs {serverId}` reads its stdout/stderr (filter with
`level: "error"` or `search`).

## bridge-server

- Token is hardcoded in the launch config: `local-dev-token-not-secret`.
- A call no app has taken gets silence — that's expected, not a bug.
- `curl -s localhost:8787/healthz` shows `teamsComputers` (linked extensions) and `apps` (operator apps).
- After editing `server/server.js` or a file under `server/public/` (the `STATIC` map): restart with
  `preview_stop` + `preview_start`. Public files are served `no-cache`, so reloading the open tab picks up
  edits to *existing* files without a restart; only a new/removed file or a `server.js` change needs one.
- Run `node server/test/smoke.js` after any server-side change, before relying on a live/mock test.

## mock-teams

- `preview_start {name: "mock-teams"}` opens `http://localhost:8765/`, which 404s — the actual page is at
  `/test/mock-teams.html`. Immediately `navigate` there: `http://localhost:8765/test/mock-teams.html`.
- Don't open this page via a bare `file://` URL in the Browser pane — a file outside the project folder
  (and this one, served from inside it, still needs a real HTTP origin for same-origin `fetch()` calls some
  test pages make) renders as a static snapshot with no script execution. Always go through `serve.js`.
- This mock page fakes the `chrome.*` extension APIs (`test/chrome-shim.js`) well enough to run the real
  `page-audio.js`/`bridge.js`/`detector.js`/`content.js` unmodified. Point it at a running bridge-server with:
  ```js
  window.__bridgeConfig = { serverUrl: 'ws://localhost:8787/call', token: 'local-dev-token-not-secret' };
  ```
  (must run before ringing a call — it's read once, at bridge-arm time).
- Ring/answer via the page's own buttons (`#ringA`/`#ringB`, the toast's accept button), or drive it from
  `javascript_tool`: `__ringFluent('Jane Doe')`, then click the rendered accept button.
- `__callerHears()` reports what the simulated caller receives (peak dB of the 220 Hz "mic" tone and the
  440 Hz "voice" tone) — the fastest way to check whether real audio vs. injected/engine audio is reaching
  the call.
- To simulate the background worker pushing a message into content.js (e.g. toggling a feature flag),
  use `window.__sendToContent({ type: '...', ... })` from `javascript_tool` — don't try to click UI that
  doesn't exist on this page (the side panel isn't part of this mock; see `test/panel-states.html` /
  build a throwaway demo page like `test/panel-demo.html` for that instead, and delete it when done).

## Both at once

Live/mock extension tests need both servers running together (the mock page dials the real bridge-server).
Start `bridge-server` first, then `mock-teams`, then `navigate` to the mock page and set `__bridgeConfig`.

## Gotcha: the production exe may be running

`D:\mydata\workspace\production\TopHandler\TopHandler.exe` is a separate, long-running app the user may have
open — it is **not** one of these dev servers and `preview_start`/`preview_stop` don't touch it. If a build
step needs to overwrite that exe, check `Get-Process` for it first and ask before stopping it (see
`release-build`).
