---
name: readiness-splash-gate
description: Pattern for gating a desktop app's main UI behind a percentage-progress splash screen until every prerequisite (extension/transport connected, required settings present, an automated connection test) is actually verified — including a "stuck" visual state when a step won't complete, and re-running the same gate on profile switch. Use whenever a feature can silently fail because setup isn't finished yet.
metadata:
  type: reference
---

# Readiness splash gate

Problem this solves: a user picks a browser profile or opens a feature
before its prerequisites (browser extension connected, API key configured,
an external service reachable) are actually ready, hits a cryptic low-level
error ("Error invoking remote method ... not connected"), and has no idea
what to do about it. The fix isn't better error messages on each button —
it's refusing to show the feature as usable until a checklist has actually
passed, with visible progress instead of a frozen window.

## Shape of the mechanism

Three IPC channels, one reusable client-side component:

1. **A progress channel** — main process pushes
   `{ step, total, label, stuck? }` as each prerequisite is checked, so the
   UI can show a live percentage and label ("Connecting to the browser
   extension…") instead of an indeterminate spinner.
2. **A readiness channel** — one final message,
   `{ items: [{ key, label, ok, detail }], ready: boolean }`, where each
   `item` is one named prerequisite with a human-readable reason it's not
   ready. `ready` is just `items.every(i => i.ok)`.
3. **A trigger** — an `ipcMain.handle` the renderer invokes to *start* the
   check (don't run it unconditionally on every app launch if it's also
   meant to re-run on a user action like switching profiles — see below).

Renderer side: one `openSplashGate({ progressChannel, readinessChannel,
title, fallbackMs })` function, called from more than one place (app
startup, and again on profile switch) with different channel names but
identical rendering logic — build it generically from the start rather than
copy-pasting a startup-only splash and a profile-switch-only splash as two
near-duplicate components.

## Percentage math

```js
pct = Math.round((step / total) * 100);
```
Compute `total` once, as the number of checks you're actually going to run
(don't hardcode a round number) — if you add a check later, the existing
steps automatically produce different percentages and nothing else needs
updating.

## The "stuck" state — don't just stall the bar

A step that's waiting (extension not connecting, API not responding) will
otherwise sit at the same percentage indefinitely with no visual difference
from "working normally, almost done." Flag it explicitly:

```js
displayedPct = Math.max(lastPct, computedPct);  // never go backwards
if (tick.stuck) {
  shell.classList.add("stuck");   // amber/alert colour, subtle pulse animation
  alertEl.textContent = tick.label;  // "Still waiting for the browser extension…"
} else {
  shell.classList.remove("stuck");
}
```
The main-process side marks a step `stuck: true` once it's been retrying
past a short grace period (e.g. 2.5s), not on the very first attempt —
otherwise every normal connection shows as "stuck" for an instant. Keep
polling/retrying past that point up to a much longer real timeout (tens of
seconds to a minute) — the `stuck` flag is purely a *UI* signal, it does not
mean "give up."

## Composing checks — reuse, don't special-case

Structure the readiness computation as a flat list of independent checks,
each producing one `{ key, label, ok, detail }`, and let `ready` fall out of
that list rather than writing bespoke boolean logic per feature:

```js
function computeReadiness(profile) {
  const extOk = transport.isConnected(profile.installId);
  return [
    { key: "extension", label: "Browser extension", ok: extOk,
      detail: extOk ? "Connected" : "Not connected yet — pick this profile again" },
    { key: "user",  label: "User settings",    ok: hasUserSettings(profile), detail: ... },
    { key: "gpt",   label: "AI settings",      ok: hasAiSettings(profile),   detail: ... },
    { key: "link",  label: "Profile link",     ok: isLinked(profile),       detail: ... },
  ];
}
```
This same list doubles as the "what's incomplete" notification content when
`ready` is false at the end — map each failing item's `label`/`detail` to a
clickable row that opens the relevant settings panel (`READINESS_OPEN_FOR =
{ user: ".settings-user", gpt: ".settings-ai", link: ".settings-link" }`),
so the notification is actionable, not just informative.

## Re-running the gate on profile switch, not just at startup

Startup readiness and "I just switched to a different profile" readiness
are *the same check*, run against different scope — don't write a second,
divergent implementation:

```js
async function pick(profileId) {
  await connectCurrent(profileId);
  openSplashGate({
    progressChannel: "app:profileLoadProgress",
    readinessChannel: "app:profileReadiness",
    title: `Checking ${profileName}…`,
    fallbackMs: 60000   // profile connect can legitimately take longer than first-launch
  });
  ipcMain.invoke("app:checkProfileReadiness");  // triggers the same check function
}
```
On the main-process side, the handler for `app:checkProfileReadiness` calls
the *same* `waitForTransportConnection()` / `computeReadiness()` functions
startup already uses, just scoped to the newly-picked profile — the only
thing that differs between the two call sites is which channel names carry
the progress/result and how long the fallback timeout is.

## Fallback timeout

Always set a `fallbackMs` that force-dismisses the splash (showing whatever
readiness state exists at that point, even if incomplete) rather than
letting a bug in the main process hang the UI behind the splash forever.
Startup can use a shorter fallback (users expect a quick first paint);
a profile-switch check that includes a live external-service test can
reasonably need a longer one.

## Related skills

- [[browser-profile-control]] / [[extension-bridge-protocol]] — the
  `isConnected` signal this gate polls for the extension-connected check.
- [[ai-profile-data-pipeline]] — the "AI settings"/"profile link" checks
  typically being gated here are exactly the settings that pipeline owns.
