---
name: browser-profile-control
description: Core architecture for an app that drives real Chrome browser profiles to automate work on websites (job boards, forms, any site) through a real installed extension paired with a backend server — profile discovery, one-engine-per-profile isolation, and the message contract that keeps business logic out of the browser. Use when building or porting a "desktop app + browser automation" product.
metadata:
  type: reference
---

# Browser-profile control architecture

This is the pattern behind Bid Bot: an Electron (or any Node) desktop app that
automates work *inside the user's own, already-logged-in Chrome profiles* —
filling forms, scraping pages, clicking through a job board — without the
user ever seeing a "this program is controlling your browser" dialog, and
without re-implementing login/session/2FA for every site.

It generalizes to any product where "control a real browser profile as the
user, using their existing cookies/sessions" is the core capability: job-bot
tools, price trackers, social schedulers, QA automation against logged-in
staging accounts, etc.

## The core principle: one logical "browser" interface, driven through the backend

Everything above the transport layer (UI, business logic, the automation
script itself) talks to an abstract `Browser` object with the same shape
regardless of implementation detail:

```
browser.state                     // "connected" | "disconnected"
browser.query(info) / get(id) / create(props) / update(id, props) / remove(ids)
browser.executeScript(details)    // run a function in a tab's page context
browser.sendMessage(tabId, msg)   // to a content script
browser.on("created"|"updated"|"removed"|"activated"|"message", fn)
browser.storage                   // get/set/remove/clear, mirrors chrome.storage.local
browser.connect() / disconnect()
```

A real, installed Chrome extension running in the user's actual profile is
the only thing that implements it: permissions were already granted once at
install time via its manifest (`tabs`, `scripting`, `storage`, `sidePanel`) —
no "Allow remote debugging?" prompt, no relaunching the browser with a flag
that fights the user's normal browsing session, and no visible "_Chrome is
being controlled by automated test software_" bar.

The desktop app never talks to that extension directly. It reaches it only
through the backend server's own control-relay endpoint (see
[[extension-bridge-protocol]] for the wire format this now actually
describes: extension ↔ server, not extension ↔ desktop app) — the extension
pairs itself with the server, the desktop app asks the server to drive a
given paired extension, and the server relays. This is deliberately the
*only* transport: an earlier version of this app also supported attaching to
Chrome directly via DevTools Protocol (CDP), running the extension's own
background-script source inside a `vm` sandbox when no real extension was
installed. That dual-transport design was removed — see the project's own
`remove-cdp-local-ext-pairing` plan — because every profile this app needs to
drive already has, or can have, the real extension installed and paired with
the server; the CDP fallback and the desktop app's own local pairing socket
were both complexity with no remaining use case. **Decide the abstract
browser interface first, build the one transport to it, and resist adding a
second transport "just in case" — that is the architecture leaking.**

## One engine instance per profile — never share module state

If your automation script is a plain Node module re-used across profiles
(`require("./automation")`), its top-level `let`/`const` state (current tab
id, in-flight request flags, caches) is process-wide — a second profile
silently corrupts the first one's run. The real browser process already
provides isolation here — each installed copy of the extension runs in its
own profile's own service-worker realm — so the desktop app's own job is
simply never to collapse two profiles' engines into one object: **one
`installId` → one engine instance → one connection to the server.**

## Profile discovery (what's actually paired)

Don't ask the user to type a profile name or hunt for installed Chrome
profiles on disk. The backend server already knows what's paired and
connected right now — poll its admin roster endpoint and show exactly that:
"3 extensions paired with the server, 2 connected right now." Keep every
pairing the server has ever reported (even one not connected at this exact
moment) in the UI rather than letting it disappear the instant its
connection happens to be down.

## Related skills

- [[extension-bridge-protocol]] — the wire format and pairing flow (now
  between the extension and the backend server).
- [[readiness-splash-gate]] — gating the UI on "is this profile actually
  ready to do work" (extension connected, required settings present).
- [[ai-profile-data-pipeline]] — keeping business/profile data in the app,
  not the browser extension, so the extension stays a pure mechanical
  executor.
