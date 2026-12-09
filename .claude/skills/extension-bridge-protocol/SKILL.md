---
name: extension-bridge-protocol
description: Wire protocol and pairing flow for bridging a real installed Chrome (MV3) extension to a desktop app over a plain WebSocket, so the app can drive that browser profile without CDP/remote-debugging prompts. Covers hello/auth, panel-message relay, storage proxy, app-initiated requests, and MV3 service-worker keep-alive. Use when wiring any desktop app to a browser extension it controls.
metadata:
  type: reference
---

# Extension ↔ app bridge protocol

One of the two transports in [[browser-profile-control]]. The extension
(running for real, in the user's actual browser profile) opens a WebSocket
to a tiny server the desktop app hosts locally, and both sides exchange a
small, typed JSON message protocol. No external dependency is required —
the server can hand-roll the WebSocket handshake (RFC 6455) since an
extension service worker only ever sends small text frames, never
fragmented or binary.

## Identity and pairing

- **`installId`**: a UUID the extension generates once and stores in its
  own `chrome.storage.local`, on first load. This — not the extension's
  Chrome-assigned extension id, which is unstable across unpacked vs.
  Web Store installs — is the durable identity of "this one browser
  profile's copy of the extension."
- **Connector key**: one shared secret, generated once by the app
  (persisted in its own settings file) and shown to the user once in the
  app's UI. The *same* key is used for every profile — there is no
  per-install pairing dance beyond "paste this key into the extension's
  side panel once." This is deliberately low-ceremony: the threat model is
  "don't let an unrelated local process impersonate a profile," not
  multi-tenant isolation between profiles.
- The extension's side panel exposes a one-time "name this profile, paste
  the key" UI; after that it stores `{installId, profileName, bridgeKey}`
  and auto-reconnects on every browser launch with no further user action.

## Wire format

Every frame is one JSON object, one WebSocket text frame, no batching.

**Handshake**
```
ext → app:  { type: "hello", installId, name, token }
app → ext:  { type: "welcome" }                         // accepted
            close(4003, "wrong connector key")          // bad token
            close(4002, "installId already connected")  // collision (see below)
```

**App driving the extension (app → ext → app)**
```
app → ext:  { type: "panelMessage", message, reqId }
ext → app:  { type: "panelReply", reqId, value }
```
The extension answers this exactly as if `message` had arrived via
`chrome.runtime.sendMessage` from its own side panel — same handler, same
`sendResponse` semantics (first response wins; a listener returning `true`
means "I'll answer asynchronously"). This is the single entry point the app
uses to ask the extension to do *anything* mechanical: scrape a page, fill
a form, open/close a tab, run the job pipeline's next step.

**Storage proxy (app → ext → app)**
```
app → ext:  { type: "storageGet"|"storageSet"|"storageRemove", reqId, keys|items }
ext → app:  { type: "storageReply", reqId, value | error }
```
Lets the app's own UI read/write the profile's real `chrome.storage.local`
(e.g. to show or edit settings that live in the browser) without opening
the extension's own side panel.

**Extension asking the app for something (ext → app → ext)** — the reverse
channel, same reqId/round-trip shape, used so the extension never needs its
own business logic (see [[ai-profile-data-pipeline]]):
```
ext → app:  { type: "appRequest", reqId, payload }
app → ext:  { type: "appReply", reqId, value }
```
Give this a generous but bounded timeout (minutes, not seconds) — a request
can mean a real LLM call or a multi-step page read — but always bounded, so
a dropped reply on the app's side fails loudly instead of hanging the
extension's caller forever.

**Status broadcast (ext → app)**
```
ext → app:  { type: "broadcast", message }
```
Wraps the extension's own `chrome.runtime.sendMessage` transparently: the
exact same local broadcast its side panel would see (feed progress, status
changes) also reaches the app, as just another listener.

## Collision handling

Copying a browser profile folder (Chrome's "Duplicate profile", or a VM
snapshot) copies the stored `installId` too. If a `hello` arrives for an
`installId` that's already connected and alive, refuse it
(`close(4002, ...)`) rather than silently evicting the earlier socket —
otherwise two different physical profiles share one roster entry and app
commands can land in the wrong browser. The extension's own close-handler
treats `4002` specially: mint a *fresh* `installId`, persist it, and
reconnect — so the collision self-heals instead of looping forever on the
same id. Treat a stale roster entry still inside its grace window (below) as
*not* a collision — that's the normal "service worker restarted" path, not a
duplicate.

## MV3 service-worker lifecycle (the easy-to-miss part)

Two problems, two fixes, both required:

1. **The socket connection itself survives worker restarts.** Chrome can
   tear down an MV3 background service worker — including a long-idle
   WebSocket it's holding — at any time, even mid-use; a plain open socket
   doesn't count as "activity" that keeps the worker alive. From the
   server's side this looks identical to the browser profile actually
   closing. Give a disconnected `installId` a short grace period (several
   seconds) to reconnect under the same id before actually dropping it from
   the roster, so a routine worker restart doesn't flash the profile's
   status off and back on in the UI.
2. **Nothing wakes the worker back up on its own.** A dropped connection
   stays dropped until *some* event re-enters the worker. Register a
   recurring `chrome.alarms` alarm (roughly once a minute) whose handler
   reconnects if the socket isn't open — `chrome.alarms` reliably wakes a
   fully-unloaded worker, unlike `setTimeout`, which dies with the worker.
   Additionally, open a long-lived `chrome.runtime.connect` port from the
   extension's own side panel while it's open, so the profile the user is
   actively looking at reconnects faster than waiting out the alarm. Guard
   both registrations in `try/catch` — `chrome.alarms` is `undefined` until
   the user reloads the extension after the permission is added to the
   manifest, and that must never take down the rest of the module.

## Server-side bookkeeping

- Roster: `Map<installId, { socket, name, connectedAt }>`.
- Emit `connected` / `disconnected` / `message` / `roster` events for the
  app's UI (profile bar status dots) to subscribe to.
- A request/response helper (`makeRequester`) keyed by a locally-generated
  `reqId`, with its own timeout and `AbortSignal` support, turns the raw
  event stream back into `await request(payload)` call sites everywhere
  else in the app — don't make callers deal with the socket directly.
- Expose `isConnected(installId)` as a plain boolean read of the roster —
  this is the live signal everything else (readiness gates, button
  enable/disable, splash screens) should poll/subscribe to, rather than
  each caller tracking its own "did it ever connect" flag.

## Related skills

- [[browser-profile-control]] — where this transport fits against the CDP
  alternative.
- [[readiness-splash-gate]] — using `isConnected`/roster events to drive a
  progress UI instead of letting features fail with a raw transport error.
