// The same drop-in transport ext-link.js's ExtLink provides -- fromPanel/
// catchJob/status/connect/disconnect/retarget, the exact shape engine.js's
// createExtEngineInstance already expects -- but backed by the backend
// server's own control-relay endpoint (POST /api/admin/extensions/:id/
// control, see server.js) instead of this app's own local socket
// (ext-server.js, loopback-only, port 38417).
//
// Why this exists: ExtLink only works for a profile whose extension is
// paired to *this machine's* local ext-server -- useless once the bot app
// and the browser profile it drives are on different machines (the VPS
// overhaul's whole point). Any install reachable through the backend's own
// /ext roster (see ext-link-server.js, jobright-monitor/server-link.js) can
// be driven the same way, from anywhere this app can reach that server.
//
// ExtLink relays a spontaneous broadcast from the extension
// (chrome.runtime.sendMessage, via bridge.js) as a "message" event, used for
// push updates into the bar's own panel (MANUAL_RESULT, GEN_PROGRESS,
// FEED_STATUS, ...). This class gets the same thing a different way: the
// control endpoint is still request/reply only, so background.js's own
// broadcast() also sends these over its websocket to the backend
// (server-link.js's sendServerBroadcast), which buffers them per installId
// (server.js's queueExtBroadcast/GET .../broadcasts) for _poll, below, to
// pick up and re-emit here as "message" -- same event, same shape, just
// arriving a poll tick late instead of instantly.

const { EventEmitter } = require("node:events");

class ServerExtLink extends EventEmitter {
  constructor({ serverUrl, adminKey, installId, label, getOcto = () => false, pollMs = 4000 }) {
    super();
    this.serverUrl = String(serverUrl || "").replace(/\/+$/, "");
    this.adminKey = adminKey || "";
    this.installId = installId;
    this.label = label;
    this.getOcto = getOcto;
    this.lastError = null;
    this.connected = false;
    this._broadcastSeq = 0;
    this._poll().catch((err) => this._pollFailed(err));
    this._timer = setInterval(() => this._poll().catch((err) => this._pollFailed(err)), pollMs);
  }

  _headers() {
    return { "Content-Type": "application/json", ...(this.adminKey ? { "x-api-key": this.adminKey } : {}) };
  }

  // A poll that throws (network refused/reset, DNS failure, ...) used to be
  // swallowed with no trace at all -- `connected` just silently kept its
  // last value, and nothing surfaced for the "Not connected yet" message to
  // say why, confirmed live against the real app (a profile stuck showing
  // that forever with zero diagnostic). This is the only place that can see
  // the actual error, so it's the only place that can record it.
  _pollFailed(err) {
    this.lastError = err?.message || String(err);
    if (this.connected) {
      this.connected = false;
      this.emit("status");
    }
  }

  async _poll() {
    const res = await fetch(`${this.serverUrl}/api/admin/extensions`, { headers: this._headers() });
    const data = await res.json().catch(() => ({}));
    const was = this.connected;
    // A non-OK response (e.g. a bad admin key) still parses as JSON --
    // `{"ok":false,"error":"..."}" -- so it fell through to the same empty
    // `[]`-the-roster-is-just-empty path as a healthy "nothing connected"
    // response, with no distinction between "the key is wrong" and "nothing
    // is paired." Record the server's own error instead of guessing past it.
    if (!res.ok || data?.ok === false) {
      this.connected = false;
      this.lastError = data?.error || `HTTP ${res.status}`;
    } else {
      this.connected = Boolean((data?.extensions || []).some((entry) => entry.installId === this.installId));
      if (this.connected) this.lastError = null;
    }
    if (this.connected !== was) this.emit("status");
    if (this.connected) await this._pollBroadcasts();
  }

  async _pollBroadcasts() {
    const res = await fetch(
      `${this.serverUrl}/api/admin/extensions/${encodeURIComponent(this.installId)}/broadcasts?since=${this._broadcastSeq}`,
      { headers: this._headers() }
    ).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (!data?.ok) return;
    // The backend's own buffer (server.js's queueExtBroadcast) is in-memory
    // and empty again after any backend restart, starting its sequence back
    // at 1 -- but this app's own `_broadcastSeq` lives through that restart
    // unchanged. Left alone, every poll after that asks for `since` a
    // now-stale, too-high number forever: the server always has fewer items
    // than that, `?since=` filters every one of them out, and this app never
    // sees another GEN_PROGRESS/MANUAL_RESULT again until it is itself
    // restarted -- confirmed live, a Manual Generate panel stuck on its last
    // message forever with the actual run long since finished. A `seq` lower
    // than what this app already holds only happens when the buffer behind
    // it is new, so that is the signal to resync to it rather than keep
    // asking a watermark the new buffer can never reach.
    if ((data.seq || 0) < this._broadcastSeq) this._broadcastSeq = 0;
    for (const item of data.items || []) this.emit("message", item.payload, {});
    this._broadcastSeq = Math.max(this._broadcastSeq, data.seq || 0);
  }

  get state() {
    return this.connected ? "connected" : "disconnected";
  }

  status() {
    return { state: this.state, error: this.lastError, tabs: [], browser: "extension", profile: { name: this.label }, octo: this.getOcto() };
  }

  async connect() {
    await this._poll();
    if (!this.connected) {
      const err = new Error("that profile's extension is not paired with the server yet");
      this.lastError = err.message;
      throw err;
    }
    this.lastError = null;
    this.emit("status");
    return this.status();
  }

  async disconnect() {
    if (this.connected) {
      try {
        await this.fromPanel({ type: "STOP" });
      } catch {
        /* best effort, same as ExtLink's own disconnect() */
      }
    }
    this.emit("status");
  }

  async retarget() {
    return this.status();
  }

  // Same shape as ExtLink#fromPanel -- `message` is the raw payload
  // background.js's own onMessage switch recognizes (START/STOP/
  // GENERATE_MANUAL/CATCH_JOB/...), not wrapped in anything: server-link.js
  // dispatches an extRequest's payload straight into that switch, the same
  // way it already does for CHATGPT_TAB_RUN.
  async fromPanel(message, { timeoutMs, signal } = {}) {
    // An MV3 service worker can be mid-restart for a couple of seconds at a
    // time even with the extension's own keep-alive alarm/port running (its
    // repeating alarm only guarantees a wake once a minute; between wakes a
    // real, if brief, gap is expected) -- the backend's own 6s roster grace
    // period (ext-link-server.js's graceMs) exists for exactly this, but
    // this control endpoint checked the roster directly and so didn't
    // benefit from it, failing the whole action over a gap that would have
    // closed itself a moment later. A few short retries on that one specific
    // error ride out the gap instead of surfacing it to the user.
    const maxAttempts = 4;
    const retryDelayMs = 1500;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new Error("stopped");
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const res = await fetch(`${this.serverUrl}/api/admin/extensions/${encodeURIComponent(this.installId)}/control`, {
          method: "POST",
          headers: this._headers(),
          body: JSON.stringify({ message, timeoutMs }),
          signal: controller.signal
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          const isTransient = /that extension is not connected/i.test(data?.error || "");
          if (isTransient && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, retryDelayMs));
            continue;
          }
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data.value;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  async catchJob() {
    const reply = await this.fromPanel({ type: "CATCH_JOB" });
    if (!reply?.ok) throw new Error(reply?.error || "could not catch the job");
    return reply.job;
  }

  dispose() {
    clearInterval(this._timer);
  }
}

module.exports = { ServerExtLink };
