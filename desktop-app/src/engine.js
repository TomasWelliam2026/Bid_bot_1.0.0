// Loads the extension's background.js — unchanged — against the app's chrome,
// so the job pipeline (find, check, open, generate, save, next page) is the
// extension's own code and is never copied here.
//
// Each profile gets its own engine instance: its own McpBrowser, its own
// chrome object, and its own run of background.js in a Node vm context. A
// plain `await import(...)` would not do this — Node's module cache would
// collapse a second import of the same background.js into the first
// instance, so the second profile would silently share (and corrupt) the
// first one's module-level state (feedTabId, active, …). A vm context gives
// each profile a fresh global object instead, with background.js's
// top-level `const`/`let` living in that context alone.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { McpBrowser } = require("./mcp-browser");
const { createChromeApi, installExtensionFetch } = require("./chrome-api");
const { ExtLink } = require("./ext-link");

function runBackgroundScript(extensionDir, chrome) {
  const file = path.join(extensionDir, "background.js");
  // vm.Script runs this as a classic script, not the ES module Chrome loads
  // it as (manifest.json's background.type is "module") — so background.js's
  // static `import "./bridge.js"` would be a syntax error here. Strip it:
  // bridge.js only matters to a real installed extension talking to the app
  // over its own socket, which a CDP-mode profile (this sandbox) isn't.
  const source = fs.readFileSync(file, "utf8").replace(/^import\s+["']\.\/bridge\.js["'];?\s*$/m, "");
  const sandbox = {
    chrome,
    console,
    // Proxied rather than captured: installExtensionFetch (and, in tests,
    // the harness) replace globalThis.fetch after this context is built,
    // and background.js's own fetch(...) calls need to see that current
    // value each time, not a snapshot of whatever it was at startup.
    fetch: (...args) => globalThis.fetch(...args),
    AbortController,
    AbortSignal,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  const context = vm.createContext(sandbox);
  new vm.Script(source, { filename: file }).runInContext(context);
  return context;
}

// The extension's fetch shim (app://ext/ URLs) is global — the same for
// every profile — so it only needs installing once, however many engine
// instances get created.
let fetchInstalled = false;

// id can be a composite "<choice id>\u0001<profile dir>" key (see main.js)
// when a browser's second OS profile is connected alongside its first —
// sanitized here since that separator isn't a valid filename character.
// Exported so main.js can compute the same path when retargeting an
// already-running engine's storage to a different profile's own file
// (api.storage.rebind) without recreating the engine.
function storageFileFor(dataDir, id) {
  return path.join(dataDir, `extension-storage${id ? `-${String(id).replace(/[^a-z0-9-]+/gi, "_")}` : ""}.json`);
}

function createEngineInstance({ id, extensionDir, dataDir, toPanel, onBadge, log = console.log, ensureConnected }) {
  if (!fetchInstalled) {
    installExtensionFetch(extensionDir);
    fetchInstalled = true;
  }
  const browser = new McpBrowser({ extensionDir, log });
  // A run started before Connect connects to the browser picked in the bar.
  browser.ensureConnected = ensureConnected;

  const api = createChromeApi({
    browser,
    extensionDir,
    storageFile: storageFileFor(dataDir, id),
    toPanel,
    onBadge
  });

  const context = runBackgroundScript(extensionDir, api.chrome);

  return {
    id,
    browser,
    api,
    context,
    dispose: () => browser.disconnect().catch(() => {})
  };
}

// An extension-mode profile's engine: background.js runs for real, in that
// browser (see jobright-monitor/bridge.js), so there is no vm sandbox and no
// chrome-api.js shim here — just an ExtLink relaying panel traffic and
// proxying chrome.storage.local over the socket. `toPanel`/`fromPanel` carry
// exactly the same message shapes the CDP path's chrome-api.js already uses,
// so main.js's IPC handlers (rt:send, app:profileStatus, …) don't need to
// know which kind of engine they're talking to.
function createExtEngineInstance({ id, extServer, installId, label, getOcto, toPanel }) {
  const browser = new ExtLink({ extServer, installId, label, getOcto });
  browser.on("message", (message, sender) => toPanel(message, sender));

  const api = {
    chrome: { storage: { local: browser.storage } },
    storage: browser.storage,
    fromPanel: (message, opts) => browser.fromPanel(message, opts),
    toBrowserUrl: (url) => url
  };

  return {
    id,
    browser,
    api,
    context: null,
    dispose: () => browser.disconnect().catch(() => {})
  };
}

// Backward-compatible single-instance helper.
async function startEngine(opts) {
  const { browser, api } = createEngineInstance(opts);
  return { browser, api };
}

module.exports = { startEngine, createEngineInstance, createExtEngineInstance, installExtensionFetch, storageFileFor };
