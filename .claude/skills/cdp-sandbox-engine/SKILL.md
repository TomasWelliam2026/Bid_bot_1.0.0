---
name: cdp-sandbox-engine
description: Running an extension's own background-script source, unmodified, inside the desktop app's process via a vm context and a hand-built chrome.* shim backed by CDP — the fallback transport for profiles without the real extension installed. Covers per-profile vm isolation, the chrome.tabs/storage/runtime shim, and structuredClone identity gotchas. Use when you need "the extension's logic, but no extension installed."
metadata:
  type: reference
---

# CDP sandbox engine (chrome.* shim over DevTools Protocol)

The second transport in [[browser-profile-control]]. Instead of talking to
a real installed extension (see [[extension-bridge-protocol]]), the app
itself plays the role of the extension's runtime: it launches/attaches to a
Chrome instance over DevTools Protocol, and runs the **exact same**
background-script source file inside its own process, against a `chrome`
object it fabricates.

The payoff: your automation logic is written once, as if it were a real
extension's background script, and *both* transports run it unmodified.
This sandbox only exists so profiles that haven't installed anything can
still be driven.

## Why `vm`, not `require()`/`import()`

A background script written as a normal ES module has top-level state
(`let feedTabId`, `let active = false`, caches). `import()`/`require()` is
cached by Node per absolute path — a second profile importing "the same"
script collapses onto the first instance's module object, silently sharing
and corrupting that state across profiles.

Instead:
```js
const vm = require("node:vm");
const sandbox = {
  chrome,                                // this profile's own fabricated chrome
  console,
  fetch: (...args) => globalThis.fetch(...args),   // proxied, not captured —
  // see below for why this must stay a live indirection
  AbortController, AbortSignal, URL,
  setTimeout, clearTimeout, setInterval, clearInterval
};
const context = vm.createContext(sandbox);
const source = fs.readFileSync(backgroundScriptPath, "utf8")
  // strip any static `import "./bridge.js";` — that module is meaningless
  // outside a real installed extension, and vm.Script runs classic-script
  // semantics even if the manifest declares the background as type "module"
  .replace(/^import\s+["']\.\/bridge\.js["'];?\s*$/m, "");
new vm.Script(source, { filename: backgroundScriptPath }).runInContext(context);
```
Each profile gets a fresh global object; the script's own top-level
`const`/`let` bindings live in *that* context alone, never colliding with
another profile's instance. One engine instance per profile, as in
[[browser-profile-control]].

`fetch` is passed as a thin proxy function, not a captured reference,
because something else (a global fetch-interception shim for a custom URL
scheme, or a test harness) may replace `globalThis.fetch` *after* this
context is built — the sandbox needs to see the current value on every
call, not a snapshot taken at construction time.

## The `chrome.*` shim, mapped to real tab control

Build only what the background script actually calls — don't try to
implement the whole Chrome extension API surface speculatively.

| `chrome.*` surface | Backed by |
|---|---|
| `chrome.tabs.query/get/create/update/remove` | CDP target list / `Target.createTarget` / navigate / close |
| `chrome.tabs.sendMessage(id, msg)` | Injected content-script message channel over CDP |
| `chrome.scripting.executeScript(details)` | `Runtime.evaluate` / `Page.addScriptToEvaluateOnNewDocument` equivalent |
| `chrome.storage.local` | A JSON file per profile on disk (see below) |
| `chrome.runtime.onMessage` / `sendMessage` | An in-process pub/sub that also forwards to the app's own UI window, so the app's panel sees the same traffic a real side panel would |
| `chrome.runtime.getURL(path)` | A synthetic `app://ext/<path>` scheme |
| `chrome.action.setBadgeText` | A callback into the app's own tray/badge UI |
| `chrome.permissions.request/contains` | Always `true` — the app already has full control of every tab it opens; there's no permission boundary to enforce |

Tab events (`onCreated`/`onUpdated`/`onRemoved`/`onActivated`) are a plain
listener-set (`Set<fn>`) fed by the underlying CDP connection's own events —
implement one tiny `eventSource()` helper (`addListener`/`removeListener`/
`hasListener`/`emit`) and reuse it for every one of these, rather than
writing bespoke pub/sub four times.

`chrome.runtime.sendMessage` semantics matter: the first listener to call
`sendResponse` wins, a listener returning the literal value `true` means
"I will answer asynchronously," and if nobody answers at all the caller
gets `undefined` — not a hang and not an error. Implement this exactly;
automation scripts tend to rely on these exact semantics (e.g. "is anyone
listening" probes).

## `structuredClone` across the vm boundary

Objects/arrays built *inside* the vm context are structurally identical to
the host realm's but are **not instances of the host realm's own
`Array`/`Object`** — they fail strict-identity checks (including
`assert.deepStrictEqual` in tests) even when every value is equal. Clone
every value crossing the vm boundary (`sendResponse(value)`,
`chrome.runtime.sendMessage(message)`) with `structuredClone`, falling back
to the original value if cloning throws (e.g. it contains something
unclonable like a function). This exactly mirrors what Electron's own IPC
already does when a value crosses to the renderer, so nothing on the
far side ever observes the distinction either way — don't skip it just
because "it looks like the same object."

## Per-profile storage file

`chrome.storage.local` is one JSON file per profile
(`extension-storage-<sanitized-id>.json`), loaded eagerly and flushed on a
short debounce (~150ms) so a burst of `set()` calls becomes one disk write.
Expose:
- `get`/`set`/`remove`/`clear` with Chrome's own key-shape overloads
  (`undefined` = whole bag, a string, an array of strings, or an object of
  key→default).
- `flushNow()` — force any pending debounced write out synchronously,
  needed before the process exits or before switching what the storage
  points at.
- `rebind(newFile)` — repoint an **already-running** engine at a different
  profile's storage file in place, instead of tearing down and recreating
  the whole engine (which would mean reconnecting the underlying browser
  connection and, over real CDP, re-triggering Chrome's own remote-
  debugging consent prompt). Flush the old file first, then load the new
  one. This one method is what makes "switch profile without a flicker/
  reconnect" possible — build it in from the start rather than retrofitting
  it once a "switch profiles" feature is requested.

## Fetch interception for extension-local resources

Background scripts commonly do `fetch(chrome.runtime.getURL("templates/x.html"))`
to read their own bundled files. Install one process-wide `fetch` override
(install it once, guarded by a module-level flag — it's the same for every
profile, not per-engine) that intercepts the synthetic `app://ext/` scheme
and serves the real file off disk, with a path-traversal guard
(`file.startsWith(extensionDir + sep)`) before falling through to the real
`fetch` for every other URL.

## Related skills

- [[browser-profile-control]] — the abstract `browser` interface this
  engine and the extension-bridge transport both implement.
- [[extension-bridge-protocol]] — the other transport; same background
  script, no vm sandbox, because it's running in a real browser.
