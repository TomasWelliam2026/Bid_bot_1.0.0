// Connects this installed copy of the extension to the Bid Bot desktop app
// over a plain WebSocket, so the app can drive this profile for real — tabs,
// scripting, the whole job pipeline below — without ever going through
// chrome-devtools-mcp/CDP, and so without Chrome's own "Allow remote
// debugging?" prompt (that dialog is specifically for an external process
// attaching over the remote-debugging protocol; a normal installed
// extension's permissions are already granted once, at install time, in its
// own manifest — tabs/scripting/storage/sidePanel here).
//
// Auth is one shared key, generated once by the app and shown in its bar —
// the same key for every profile's copy of this extension, pasted in once
// via the side panel's first-run banner (see bridge-setup.js). There is no
// per-install pairing step beyond that.
//
// Imported first thing by background.js (`import "./bridge.js"`), before
// background.js registers its own chrome.runtime.onMessage listener or calls
// broadcast() for the first time — this wraps both so the same traffic that
// already flows to/from the side panel (when it's open, in-browser) also
// flows over the socket to the desktop app, which is just another consumer
// of it. background.js itself needs no other changes.

const WS_URL = "ws://127.0.0.1:38417";
const RECONNECT_MS = 2000;

let ws = null;
let installId = null;
let profileName = null;
let connectorKey = null;
let status = "not set up"; // "not set up" | "connecting" | "connected" | "wrong key"
const localListeners = new Set(); // chrome.runtime.onMessage listeners background.js registered

function uuid() {
  return crypto.randomUUID();
}

// Told to whichever side panel page is open (see the Connector section in
// sidepanel.html/.js) so it can show live status next to the name/key
// fields — realSendMessage (defined below), a plain local chrome.runtime
// broadcast, not the app-facing socket; the wrapped sendMessage further
// down would also relay this over the socket for no reason.
function setStatus(next) {
  status = next;
  realSendMessage({ type: "BRIDGE_STATUS", status }).catch(() => {
    /* no panel open to hear it — it asks BRIDGE_GET_STATUS itself on open */
  });
}

async function loadIdentity() {
  const { bridgeInstallId, bridgeProfileName, bridgeKey } = await chrome.storage.local.get([
    "bridgeInstallId",
    "bridgeProfileName",
    "bridgeKey"
  ]);
  installId = bridgeInstallId || uuid();
  profileName = bridgeProfileName || null;
  connectorKey = bridgeKey || null;
  if (!bridgeInstallId) await chrome.storage.local.set({ bridgeInstallId: installId });
}

// Called once, by the side panel's first-run "name this profile" prompt (see
// bridge-setup.js) — sets the name shown in the app's bar, and the app's
// connector key, so this profile's hello is accepted.
async function setIdentity({ name, key }) {
  profileName = name;
  connectorKey = key || connectorKey;
  await chrome.storage.local.set({ bridgeProfileName: name, ...(key ? { bridgeKey: key } : {}) });
  reconnectNow();
}

function sendHello() {
  if (!ws) return; // superseded before its own "open" handler ran — see connect()
  ws.send(JSON.stringify({ type: "hello", installId, name: profileName || "Unnamed profile", token: connectorKey || undefined }));
}

function reconnectNow() {
  if (ws) {
    try {
      ws.close();
    } catch {
      /* already closing */
    }
    ws = null;
  }
  connect();
}

function connect() {
  if (ws || !connectorKey) return;
  setStatus("connecting");
  // `sock` (not the module-level `ws`) is what every handler below checks
  // itself against — closing a CONNECTING socket is meant to cancel it
  // outright, but a reconnectNow() call (setIdentity, or two reconnects
  // racing) can still land in a window where this socket's own "open" (or
  // "close") fires after `ws` already points at a newer one; reading the
  // outer `ws` directly in a handler would then act on the wrong socket, or
  // find it null.
  const sock = new WebSocket(WS_URL);
  ws = sock;
  sock.onopen = () => {
    if (sock === ws) sendHello();
  };
  sock.onclose = (ev) => {
    if (sock !== ws) return;
    ws = null;
    // 4003: the app rejected this key — don't hammer it with retries until
    // the user fixes it (a fresh setIdentity() call restarts this).
    if (ev.code === 4003) {
      setStatus("wrong key");
      return;
    }
    // 4002: another profile already holds this installId — almost always
    // because this profile's storage was copied from another one's (e.g.
    // Chrome "Duplicate profile"), so both carry the same bridgeInstallId.
    // Mint a fresh one and remember it, so this profile stops colliding
    // with the other one forever after, not just this once.
    if (ev.code === 4002) {
      installId = uuid();
      chrome.storage.local.set({ bridgeInstallId: installId }).then(() => {
        setStatus("connecting");
        setTimeout(connect, RECONNECT_MS);
      });
      return;
    }
    setStatus("connecting");
    setTimeout(connect, RECONNECT_MS);
  };
  sock.onerror = () => {
    try {
      sock.close();
    } catch {
      /* already closing */
    }
  };
  sock.onmessage = (ev) => {
    if (sock !== ws) return;
    let msg = null;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleInbound(msg).catch((err) => console.error("[bridge]", err));
  };
}

async function handleInbound(msg) {
  if (!msg || typeof msg !== "object") return;

  // A panel-originated message — the same shape chrome.runtime.sendMessage
  // from the side panel would have produced, answered the same way
  // (dispatchMessage in the desktop app's chrome-api.js does the in-process
  // version of this same thing).
  if (msg.type === "panelMessage") {
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL("sidepanel.html") };
    let answered = false;
    for (const fn of [...localListeners]) {
      const sendResponse = (value) => {
        if (answered) return;
        answered = true;
        ws?.send(JSON.stringify({ type: "panelReply", reqId: msg.reqId, value }));
      };
      try {
        const keepsOpen = fn(msg.message, sender, sendResponse);
        if (keepsOpen === true) return; // that listener will answer asynchronously
      } catch (err) {
        console.error("[bridge onMessage]", err);
      }
    }
    if (!answered) ws?.send(JSON.stringify({ type: "panelReply", reqId: msg.reqId, value: undefined }));
    return;
  }

  // chrome.storage.local, proxied for the desktop app — its own panel code
  // (sidepanel.js shown in the Electron window) reads/writes this profile's
  // real storage, the same storage this background.js itself uses.
  if (msg.type === "storageGet" || msg.type === "storageSet" || msg.type === "storageRemove") {
    let value;
    try {
      if (msg.type === "storageGet") value = await chrome.storage.local.get(msg.keys);
      else if (msg.type === "storageSet") await chrome.storage.local.set(msg.items);
      else await chrome.storage.local.remove(msg.keys);
    } catch (err) {
      ws?.send(JSON.stringify({ type: "storageReply", reqId: msg.reqId, error: err?.message || String(err) }));
      return;
    }
    ws?.send(JSON.stringify({ type: "storageReply", reqId: msg.reqId, value }));
    return;
  }

  if (msg.type === "welcome") {
    setStatus("connected");
    return;
  }

  // The answer to a sendAppRequest() call below. `settle` (below) already
  // checks appRequests.has(reqId) and deletes it itself before resolving —
  // deleting it here first made that check always fail, so the promise
  // this answers was never actually resolved (quietly, no error either —
  // it just sat there until sendAppRequest's own APP_REQUEST_TIMEOUT_MS
  // finally gave up).
  if (msg.type === "appReply") {
    const pending = appRequests.get(msg.reqId);
    if (!pending) return;
    pending.resolve(msg.value);
    return;
  }
}

// --- background.js asking the app for something (profile data, a ChatGPT
// answer, …) — the reverse of panelMessage above, same reqId/round-trip
// shape. background.js has no business logic of its own for any of this: it
// sends what it needs done and gets back a finished answer. ---------------

let appReqCounter = 0;
const appRequests = new Map(); // reqId -> { resolve }

// generous — a resume generation can mean a real ChatGPT call, which is
// itself allowed minutes — but still bounded: without this, any bug on the
// app's side that drops a request (never replies) would hang whatever asked
// for it forever instead of failing with a clear error.
const APP_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function sendAppRequest(payload, { signal } = {}) {
  return new Promise((resolve) => {
    const reqId = `a${Date.now().toString(36)}${++appReqCounter}`;
    const settle = (value) => {
      if (!appRequests.has(reqId)) return;
      appRequests.delete(reqId);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => settle({ ok: false, error: "the app did not answer in time" }), APP_REQUEST_TIMEOUT_MS);
    appRequests.set(reqId, { resolve: settle });
    const onAbort = () => settle({ ok: false, stopped: true });
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      settle({ ok: false, error: "not connected to the Bid Bot app" });
      return;
    }
    ws.send(JSON.stringify({ type: "appRequest", reqId, payload }));
  });
}

// --- wrap background.js's own onMessage/sendMessage, transparently --------

const realAddListener = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
chrome.runtime.onMessage.addListener = (fn) => {
  localListeners.add(fn);
  return realAddListener(fn);
};

const realSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
chrome.runtime.sendMessage = (message) => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "broadcast", message }));
  }
  return realSendMessage(message);
};

loadIdentity().then(() => {
  if (connectorKey) connect();
});

// --- keep this paired, even while nothing else is asking anything of it ---
//
// A Manifest V3 service worker Chrome considers idle (nothing it's waiting
// on) is torn down after roughly 30 seconds — along with everything this
// module is holding in memory, the open WebSocket included. Chrome does not
// reopen it on its own; only a fresh event (a message, an alarm, opening the
// side panel) does, and nothing here fires one by itself while the user is
// working in a *different* paired profile — so, left alone, this profile's
// connection would quietly drop out of the app's list within half a minute
// of its own panel being closed, looking exactly like it "disappeared" while
// something else was going on.
//
// chrome.alarms is one of the few things that reliably wakes a worker back
// up even after Chrome has fully unloaded it (unlike a plain setTimeout,
// which dies with the worker) — a recurring alarm here re-enters this
// module on each fire and reconnects if the socket isn't open, so a dropped
// pairing heals itself within a minute rather than staying gone until
// something else happens to wake it.
// chrome.alarms is undefined until the user reloads the extension after this
// permission was added to the manifest (or in an environment that doesn't
// grant it at all) — never let that throw and take the rest of this module
// (so background.js's own listeners below) down with it.
try {
  chrome.alarms.create("bidbot-keepalive", { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "bidbot-keepalive" && connectorKey) connect();
  });
} catch (err) {
  console.warn("[bridge] chrome.alarms unavailable — reload the extension to enable the keep-alive", err);
}

// A long-lived port from this profile's own side panel (see
// bridge-setup.js) keeps the worker alive continuously for as long as that
// page stays open — tighter than the once-a-minute alarm above, for the
// profile someone is actually looking at right now.
try {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "bidbot-keepalive") return;
    if (connectorKey && !ws) connect();
  });
} catch (err) {
  console.warn("[bridge] chrome.runtime.onConnect unavailable", err);
}

// sidepanel.js's Connector section (always present, not just first-run —
// see sidepanel.html/.js) calls these through chrome.runtime so the user
// can view and update this profile's name/connector key at any time
// without digging into chrome.storage by hand. Registered before
// background.js's own listener (this module is imported first), and
// answers only these message types, so neither races background.js's own
// async reply for them.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "BRIDGE_SET_IDENTITY") {
    setIdentity(msg).then(() => sendResponse({ ok: true, installId }));
    return true;
  }
  if (msg?.type === "BRIDGE_GET_STATUS") {
    sendResponse({ status, profileName, installId });
    return false;
  }
  return false;
});

export { sendAppRequest };
