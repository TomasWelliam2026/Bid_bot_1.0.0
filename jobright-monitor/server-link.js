// Connects this installed copy of the extension to the Bid Bot *backend*
// (backend/src/ext-link-server.js, mounted at /ext on the Express server) --
// the only transport this extension talks to anything over now that the
// desktop app's own local socket (bridge.js) is gone. GENERATE_CONTENT goes
// out over this socket, and the backend's own CHATGPT_TAB_RUN ("use my own
// chat tab" method) comes back down it, dispatched straight into
// background.js's own handle() (see the circular-import note on handle()'s
// own definition for why that's safe).
//
// Auth: a connector token the bot app pushes to the backend (see
// backend/src/server.js's /api/admin/ext-token) that must be copied into
// every extension install's SERVER_LINK_SET_IDENTITY call, alongside a
// per-install id the backend's roster tracks.
//
// Imported by background.js; this in turn imports background.js back for
// handle() (see above) -- the only two-way dependency in this file.

import { handle } from "./background.js";

const RECONNECT_MS = 2000;

let ws = null;
let installId = null;
let profileName = null;
let token = null;
let serverUrl = null;
let status = "not set up"; // "not set up" | "connecting" | "connected" | "wrong key"
const realSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);

function uuid() {
  return crypto.randomUUID();
}

function setStatus(next) {
  status = next;
  realSendMessage({ type: "SERVER_LINK_STATUS", status }).catch(() => {
    /* no panel open to hear it -- it asks SERVER_LINK_GET_STATUS itself on open */
  });
}

async function loadIdentity() {
  const { serverLinkInstallId, serverLinkProfileName, serverLinkToken, serverLinkUrl } = await chrome.storage.local.get([
    "serverLinkInstallId",
    "serverLinkProfileName",
    "serverLinkToken",
    "serverLinkUrl"
  ]);
  installId = serverLinkInstallId || uuid();
  profileName = serverLinkProfileName || null;
  token = serverLinkToken || null;
  serverUrl = serverLinkUrl || null;
  if (!serverLinkInstallId) await chrome.storage.local.set({ serverLinkInstallId: installId });
}

/** Set once, from the bot app's Server settings panel (or, until that panel
 *  exists, pasted directly into this profile's own side panel/devtools) --
 *  `url` is the backend's own origin, e.g. https://bidbot.example.com or
 *  http://127.0.0.1:4500; this module appends /ext and swaps the scheme to
 *  ws(s):// itself, the same way bridge.js's wsEndpoint() does. */
async function setIdentity({ name, token: nextToken, url }) {
  profileName = name || profileName;
  token = nextToken || token;
  serverUrl = url || serverUrl;
  await chrome.storage.local.set({
    ...(name ? { serverLinkProfileName: name } : {}),
    ...(nextToken ? { serverLinkToken: nextToken } : {}),
    ...(url ? { serverLinkUrl: url } : {})
  });
  reconnectNow();
}

function wsEndpoint() {
  const raw = String(serverUrl || "").trim().replace(/\/+$/, "");
  const withScheme = /^wss?:\/\//i.test(raw)
    ? raw
    : raw.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://").replace(/^(?!wss?:\/\/)/, "ws://");
  return `${withScheme}/ext`;
}

function sendHello() {
  if (!ws) return;
  ws.send(JSON.stringify({ type: "hello", installId, name: profileName || "Unnamed profile", token: token || undefined }));
}

// Since Chrome 116, sending or receiving a WebSocket message resets an MV3
// service worker's own 30s idle timer -- an open socket by itself no longer
// does (that only changed in 116; still worth the ping below regardless of
// Chrome version, same as Chrome's own tutorial on this). A plain send every
// 20s, comfortably under that 30s window, is the documented fix, and a much
// tighter guarantee than the chrome.alarms floor above (1 minute, and only a
// wake *after* the worker already died) -- this aims to stop it dying at
// all. The backend's own extLink 'message' handler already ignores any
// payload it doesn't recognize, so this needs nothing added there.
const PING_MS = 20000;
let pingTimer = null;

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
  if (ws || !token || !serverUrl) return;
  setStatus("connecting");
  const sock = new WebSocket(wsEndpoint());
  ws = sock;
  sock.onopen = () => {
    if (sock !== ws) return;
    sendHello();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (sock === ws && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "ping" }));
    }, PING_MS);
  };
  sock.onclose = (ev) => {
    if (sock !== ws) return;
    clearInterval(pingTimer);
    pingTimer = null;
    ws = null;
    if (ev.code === 4003) {
      setStatus("wrong key");
      return;
    }
    if (ev.code === 4002) {
      installId = uuid();
      chrome.storage.local.set({ serverLinkInstallId: installId }).then(() => {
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
    handleInbound(msg).catch((err) => console.error("[server-link]", err));
  };
}

async function handleInbound(msg) {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "welcome") {
    setStatus("connected");
    return;
  }

  // The backend asking this extension to drive a real ChatGPT tab -- the
  // one step GENERATE_CONTENT's "auto" method genuinely needs a browser
  // for. Same dispatch background.js's CHATGPT_TAB_RUN case already answers
  // for bridge.js's own extRequest.
  if (msg.type === "extRequest") {
    const value = await handle(msg.payload);
    ws?.send(JSON.stringify({ type: "extReply", reqId: msg.reqId, value }));
    return;
  }

  if (msg.type === "appReply") {
    const pending = appRequests.get(msg.reqId);
    if (!pending) return;
    pending.resolve(msg.value);
    return;
  }
}

// --- background.js asking the backend for finished generated content ------

let appReqCounter = 0;
const appRequests = new Map(); // reqId -> { resolve }

// Generous for the same reason bridge.js's APP_REQUEST_TIMEOUT_MS is: a real
// ChatGPT call (direct or via a chat tab) can legitimately take minutes.
const APP_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function sendAppRequest(payload, { signal } = {}) {
  return new Promise((resolve) => {
    const reqId = `s${Date.now().toString(36)}${++appReqCounter}`;
    const settle = (value) => {
      if (!appRequests.has(reqId)) return;
      appRequests.delete(reqId);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => settle({ ok: false, error: "the server did not answer in time" }), APP_REQUEST_TIMEOUT_MS);
    appRequests.set(reqId, { resolve: settle });
    const onAbort = () => settle({ ok: false, stopped: true });
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      settle({ ok: false, error: "not connected to the Bid Bot server" });
      return;
    }
    ws.send(JSON.stringify({ type: "appRequest", reqId, payload }));
  });
}

// background.js's own broadcast() (chrome.runtime.sendMessage) only ever
// reached a real browser's own side panel running in the same extension
// process -- a bot app driving this profile through the server relay
// (desktop-app/src/server-ext-link.js) has no such channel and never saw a
// GEN_PROGRESS/FEED_STATUS/MANUAL_RESULT push, only this control endpoint's
// own request/reply. Sending it here too, over the same socket as
// everything else, lets the backend buffer it (server.js's
// queueExtBroadcast) for that bot app to pick up on its next poll.
function sendServerBroadcast(message) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "broadcast", payload: message }));
  }
}

loadIdentity().then(() => {
  if (token && serverUrl) connect();
});

// Same MV3 keep-alive need as bridge.js's -- a second recurring alarm would
// just double the wakeups for the same worker, so this reuses bridge.js's
// own "bidbot-keepalive" alarm by also reconnecting on it.
try {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "bidbot-keepalive" && token && serverUrl && !ws) connect();
  });
} catch (err) {
  console.warn("[server-link] chrome.alarms unavailable -- reload the extension to enable the keep-alive", err);
}

// Mirrors bridge.js's BRIDGE_SET_IDENTITY/BRIDGE_GET_STATUS -- a future
// Server settings panel in the bot app (or, for now, the side panel) can
// call these to point this profile at the backend and watch the result.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SERVER_LINK_SET_IDENTITY") {
    setIdentity(msg).then(() => sendResponse({ ok: true, installId }));
    return true;
  }
  if (msg?.type === "SERVER_LINK_GET_STATUS") {
    sendResponse({ status, profileName, installId, serverUrl });
    return false;
  }
  return false;
});

export { sendAppRequest, sendServerBroadcast };
