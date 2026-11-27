// The transport for one extension-mode profile — a drop-in replacement for
// McpBrowser (mcp-browser.js) wherever main.js/engine.js talk to "the
// browser", but backed by a WebSocket to a real installed copy of the
// extension (see ext-server.js) instead of a CDP attach. Because the real
// extension runs background.js for real, in-browser, against its own genuine
// chrome.tabs/chrome.scripting/chrome.storage, this side only ever needs to
// relay panel traffic and proxy chrome.storage.local — it does not re-
// implement tab control the way chrome-api.js does for the CDP path.

const { EventEmitter } = require("node:events");

let reqCounter = 0;
function nextReqId() {
  reqCounter += 1;
  return `r${Date.now().toString(36)}${reqCounter}`;
}

// One request/response round trip to a specific profile's extension, keyed by
// reqId. `extServer`'s "message" event fires for every connected profile, so
// this filters to the one installId this ExtLink was built for.
function makeRequester(extServer, installId) {
  const pending = new Map();
  extServer.on("message", (fromId, msg) => {
    if (fromId !== installId || !msg || typeof msg.reqId !== "string") return;
    const p = pending.get(msg.reqId);
    if (!p) return;
    pending.delete(msg.reqId);
    clearTimeout(p.timer);
    p.resolve(msg);
  });
  return function request(payload, { timeoutMs = 15000, signal } = {}) {
    if (!extServer.isConnected(installId)) return Promise.reject(new Error("that profile's extension is not connected"));
    const reqId = nextReqId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error("timed out waiting for the extension"));
      }, timeoutMs);
      // Best effort, same as elsewhere in this app: Stop abandons the wait
      // immediately rather than leaving the caller hanging until the real
      // timeout, even though whatever the extension is doing for this reqId
      // (a tab mid-automation, say) is not itself guaranteed to notice and
      // stop — there is no "cancel reqId X" message to send it.
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error("stopped"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            if (!pending.has(reqId)) return;
            pending.delete(reqId);
            clearTimeout(timer);
            reject(new Error("stopped"));
          },
          { once: true }
        );
      }
      pending.set(reqId, { resolve, timer });
      extServer.send(installId, { ...payload, reqId });
    });
  };
}

// chrome.storage.local, proxied over the socket to this profile's own real
// storage — same shape fileStorage() (chrome-api.js) exposes, minus rebind
// (there is nothing to repoint: one ExtLink is already exactly one profile).
function makeStorageProxy(request) {
  return {
    get: async (keys) => {
      const reply = await request({ type: "storageGet", keys: keys ?? null });
      if (reply.error) throw new Error(reply.error);
      return reply.value ?? {};
    },
    set: async (items) => {
      const reply = await request({ type: "storageSet", items });
      if (reply.error) throw new Error(reply.error);
    },
    remove: async (keys) => {
      const reply = await request({ type: "storageRemove", keys });
      if (reply.error) throw new Error(reply.error);
    },
    clear: async () => {
      const reply = await request({ type: "storageRemove", keys: null });
      if (reply.error) throw new Error(reply.error);
    },
    flushNow: () => {}, // nothing buffered here — the extension's own storage.local already persists synchronously to disk
    rebind: () => {} // one ExtLink is already exactly one profile; no second profile to repoint to
  };
}

class ExtLink extends EventEmitter {
  constructor({ extServer, installId, label, getOcto = () => false }) {
    super();
    this.extServer = extServer;
    this.installId = installId;
    this.label = label;
    // A live getter, not a value fixed at creation — see main.js's comment
    // where this is passed in: whether this profile counts as Octo can
    // change after the engine already exists (Octo Browser opening after
    // this profile first connected, say), and this engine is never
    // recreated once made, so a frozen value could disagree with the bar's
    // own (always freshly computed) icon forever after.
    this.getOcto = getOcto;
    this.lastError = null;
    const request = makeRequester(extServer, installId);
    this.request = request;
    this.storage = makeStorageProxy(request);

    // A broadcast from the real background.js (bridge.js's wrapped
    // chrome.runtime.sendMessage) — the same traffic chrome-api.js's
    // browser.on("message", ...) delivers for the CDP path.
    extServer.on("message", (fromId, msg) => {
      if (fromId !== installId || msg?.type !== "broadcast") return;
      this.emit("message", msg.message, { id: "bidbot-extension" });
    });
    extServer.on("disconnected", (id) => {
      if (id !== installId) return;
      this.emit("status");
    });
    // Without this, a bar/panel status pushed while this profile's socket
    // happened to be down (e.g. probed right at launch, before the browser
    // had opened) stuck around forever: state is read fresh every time
    // (see the getter below), but nothing told anything to look again once
    // the extension actually connected, so the renderer kept showing the
    // stale "not connected" error it was handed at that first failure.
    extServer.on("connected", (id) => {
      if (id !== installId) return;
      this.lastError = null;
      this.emit("status");
    });
  }

  get state() {
    return this.extServer.isConnected(this.installId) ? "connected" : "disconnected";
  }

  status() {
    return { state: this.state, error: this.lastError, tabs: [], browser: "extension", profile: { name: this.label }, octo: this.getOcto() };
  }

  // The socket is already open the moment the browser profile is — there is
  // nothing to connect; resolve if it's there, reject with the same shape
  // main.js's connect-error handling expects otherwise.
  async connect() {
    if (!this.extServer.isConnected(this.installId)) {
      const err = new Error("that profile's extension is not connected yet — open its browser profile first");
      this.lastError = err.message;
      throw err;
    }
    this.lastError = null;
    this.emit("status");
    return this.status();
  }

  // Disconnecting an extension-mode profile means telling its run to stop —
  // the transport itself (the extension's own WebSocket) stays up for as
  // long as its browser profile is open; there is no CDP connection here to
  // tear down, and no "Allow remote debugging?" dialog to avoid re-asking.
  async disconnect() {
    if (this.extServer.isConnected(this.installId)) {
      try {
        await this.fromPanel({ type: "STOP" });
      } catch {
        /* best effort */
      }
    }
    this.emit("status");
  }

  // Each installId is already its own independent connection — there is no
  // "same browser, different OS profile" to retarget onto (see main.js's
  // app:chooseProfile comment for what this means on the CDP path).
  async retarget() {
    return this.status();
  }

  // Delivers a panel-originated message to the real background.js running in
  // the browser, and waits for its answer — the ext-mode equivalent of
  // chrome-api.js's dispatchMessage(backgroundListeners, ...).
  async fromPanel(message, opts) {
    const reply = await this.request({ type: "panelMessage", message }, opts);
    return reply.value;
  }

  // Manual's Catch Job — mcp-browser.js's McpBrowser implements the same
  // method for a CDP connection, reading a LinkedIn tab over chrome-devtools-
  // mcp directly; this asks the real extension to do the equivalent read
  // over its own chrome.tabs/chrome.scripting instead (see background.js's
  // CATCH_JOB case), since that's the only way in for a connection like this.
  async catchJob() {
    const reply = await this.fromPanel({ type: "CATCH_JOB" });
    if (!reply?.ok) throw new Error(reply?.error || "could not catch the job");
    return reply.job;
  }
}

module.exports = { ExtLink };
