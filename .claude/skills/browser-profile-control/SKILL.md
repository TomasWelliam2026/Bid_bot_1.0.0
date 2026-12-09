---
name: browser-profile-control
description: Core architecture for an app that drives real Chrome browser profiles to automate work on websites (job boards, forms, any site) — dual transport (installed-extension bridge vs CDP sandbox), profile discovery, one-engine-per-profile isolation, and the message contract that keeps business logic out of the browser. Use when building or porting a "desktop app + browser automation" product.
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

## The core principle: one logical "browser" interface, two transports

Everything above the transport layer (UI, business logic, the automation
script itself) talks to an abstract `Browser` object with the same shape
regardless of *how* it reaches the real Chrome window:

```
browser.state                     // "connected" | "disconnected"
browser.query(info) / get(id) / create(props) / update(id, props) / remove(ids)
browser.executeScript(details)    // run a function in a tab's page context
browser.sendMessage(tabId, msg)   // to a content script
browser.on("created"|"updated"|"removed"|"activated"|"message", fn)
browser.storage                   // get/set/remove/clear, mirrors chrome.storage.local
browser.connect() / disconnect()
```

Two implementations satisfy this interface:

1. **Extension bridge** (see [[extension-bridge-protocol]]) — a real,
   installed Chrome extension running in the user's actual profile, talking
   to the app over a plain WebSocket. Zero "Allow remote debugging?" prompts,
   because the extension's permissions were already granted once at install
   time via its manifest, not via CDP.
2. **CDP sandbox** (see [[cdp-sandbox-engine]]) — the app launches/attaches
   to a Chrome instance via DevTools Protocol and plays the role of the
   extension itself (its own `chrome.*` shim), running the *same* automation
   script that would otherwise be the extension's background worker.

Because both expose the identical interface, every piece of business logic —
the resume generator, the job-matching pipeline, the preflight checklist —
is written once against `browser`/`chrome.*` and never needs to know which
transport it's running over. This is the single most important design
decision to copy: **decide the abstract browser interface first, then build
both transports to it.** Trying to special-case "if ext-mode do X else do Y"
anywhere above that line is the architecture leaking.

## One engine instance per profile — never share module state

If your automation script is a plain Node module re-used across profiles
(`require("./automation")`), its top-level `let`/`const` state (current tab
id, in-flight request flags, caches) is process-wide — a second profile
silently corrupts the first one's run. Two fixes, matched to the two
transports:

- **CDP sandbox**: load the script with `vm.createContext()` +
  `new vm.Script(source).runInContext(context)` per profile, never
  `require()`/`import()`. Each profile gets a fresh global object; the
  script's own top-level state lives in that context alone, and Node's
  module cache (which would otherwise collapse a second `import` of the same
  file into the first instance) never enters the picture.
- **Extension bridge**: the real browser process already provides isolation
  — each installed copy of the extension runs in its own profile's own
  service-worker realm. Nothing extra needed.

Either way: **one `installId`/`profileId` → one engine instance → one
storage file / one socket.** Compute a per-profile storage path by
sanitizing the id into a filename (`extension-storage-<id>.json` or
equivalent) rather than sharing one file.

## Profile discovery (what's actually running on this PC)

Don't ask the user to type a profile name. Enumerate what's really there:

1. List OS processes for each target browser's main executable (filter out
   renderer/GPU child processes, which carry a `--type=` flag the main
   browser process never has).
2. For each distinct `--user-data-dir` (or the vendor's default path),
   read that folder's `Local State` JSON → `profile.info_cache` for the
   list of profiles, and `profile.last_active_profiles` for which ones
   currently have a window open.
3. Only a browser that was started with remote debugging on (or has
   `DevToolsActivePort` written by Chrome itself) is CDP-attachable — read
   that file, then confirm the port actually answers (the file can outlive
   a crashed process, so never trust its presence alone).
4. To find which profiles already have *your* extension installed, read
   each profile's `Preferences`/`Secure Preferences` → `extensions.settings`,
   matching by the extension's manifest name (an id alone isn't portable
   across installs — unpacked vs. Web Store gives different ids).

This lets the UI show "Chrome — 3 profiles found, 1 has the connector
installed, 2 you'd need to pair" instead of asking the user to configure
anything by hand.

## Why this split exists (don't skip straight to CDP)

CDP/`--remote-debugging-port` is the obvious first approach, but:

- Chrome shows a visible "_Chrome is being controlled by automated test
  software_" bar and periodically prompts "Allow remote debugging?" —
  trust-breaking for a product the user runs daily.
- It requires relaunching the browser with a flag, which fights the user's
  normal browsing session.

A real installed extension sidesteps both: permissions are granted once at
install (`tabs`, `scripting`, `storage`, `sidePanel` in the manifest), and
nothing about the browser's own UI changes. Reserve the CDP sandbox path for
profiles that **can't or won't install the extension** (testing, a "try it
without installing anything" onboarding mode, headless CI) — treat it as the
fallback transport, not the primary one, even though it's simpler to build
first.

## Related skills

- [[extension-bridge-protocol]] — the WebSocket wire format and pairing flow.
- [[cdp-sandbox-engine]] — the `vm`-sandboxed in-process chrome shim.
- [[readiness-splash-gate]] — gating the UI on "is this profile actually
  ready to do work" (extension connected, required settings present).
- [[ai-profile-data-pipeline]] — keeping business/profile data in the app,
  not the browser extension, so the extension stays a pure mechanical
  executor.
