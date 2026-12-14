// A WebSocket endpoint this server exposes so an installed copy of the
// jobright-monitor extension -- running for real in someone's browser,
// anywhere on the internet, not just this machine -- can connect in and
// announce itself. Ported from Bid_bot_1.0.0's desktop-app/src/ext-server.js
// (see .claude/skills/extension-bridge-protocol); the only material
// difference is that the connector token here is a server-side setting
// (store.getSetting('ext_connector_token')) rather than something shown once
// in a local app window, since there is no local app window on a VPS.
//
// One extension instance = one `installId` = one roster entry, for as long
// as its WebSocket is open. Every hello must present the current connector
// token; a hello with the wrong or missing token is refused, so a random
// caller on the internet can't show up claiming to be a paired extension.
//
// Uses the `ws` package (unlike the sibling project's hand-rolled framing,
// which avoided a dependency for a local-only demo) -- this server already
// depends on `express`, and running on the open internet makes a
// battle-tested implementation of the handshake/framing worth the
// dependency.

import { WebSocketServer } from 'ws';
import { EventEmitter } from 'node:events';

/**
 * @param {import('node:http').Server} httpServer - the same server `app.listen` returned;
 *   the WS upgrade is handled on it directly so one process serves both the
 *   REST API and the extension sockets on one port.
 * @param {() => string} getToken - current connector token.
 * @param {number} graceMs - how long a dropped installId is held before
 *   being removed from the roster, to ride out an MV3 service-worker
 *   restart without flashing the profile's status off and back on.
 */
export function createExtLinkServer(httpServer, { getToken, log = () => {}, graceMs = 6000 } = {}) {
  const emitter = new EventEmitter();
  const roster = new Map(); // installId -> { socket, name, connectedAt }
  const pendingRemoval = new Map(); // installId -> timeout handle

  const wss = new WebSocketServer({ server: httpServer, path: '/ext' });

  function pushRoster() {
    emitter.emit('roster', rosterEntries());
  }

  function rosterEntries() {
    return [...roster.entries()].map(([installId, r]) => ({ installId, name: r.name, connectedAt: r.connectedAt }));
  }

  wss.on('connection', (ws) => {
    let installId = null;
    let helloed = false;

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (!helloed) {
        if (msg.type !== 'hello' || typeof msg.installId !== 'string' || !msg.installId) {
          ws.close(1008, 'expected a hello first');
          return;
        }
        if (msg.token !== getToken()) {
          ws.close(4003, 'wrong connector key');
          return;
        }
        // Same collision guard as the sibling project: refuse a second
        // socket claiming an installId that is already live (a profile
        // folder copy duplicated its stored installId) rather than
        // silently evicting the first one, which could then send commands
        // into the wrong browser.
        const existing = roster.get(msg.installId);
        if (existing && existing.socket.readyState === existing.socket.OPEN) {
          ws.close(4002, 'that installId already has an open connection');
          return;
        }
        const pending = pendingRemoval.get(msg.installId);
        if (pending) {
          clearTimeout(pending);
          pendingRemoval.delete(msg.installId);
        }
        installId = msg.installId;
        helloed = true;
        roster.set(installId, { socket: ws, name: String(msg.name || installId).slice(0, 80), connectedAt: Date.now() });
        log(`[ext] ${installId} connected as "${roster.get(installId).name}"`);
        ws.send(JSON.stringify({ type: 'welcome' }));
        pushRoster();
        emitter.emit('connected', installId);
        return;
      }

      if (!installId) return;
      emitter.emit('message', installId, msg);
    });

    ws.on('close', () => {
      if (!installId) return;
      const timer = setTimeout(() => {
        pendingRemoval.delete(installId);
        roster.delete(installId);
        log(`[ext] ${installId} disconnected`);
        pushRoster();
        emitter.emit('disconnected', installId);
      }, graceMs);
      pendingRemoval.set(installId, timer);
    });

    ws.on('error', () => {
      /* "close" still fires; nothing extra to do here */
    });
  });

  function isConnected(installId) {
    const entry = roster.get(installId);
    return Boolean(entry && entry.socket.readyState === entry.socket.OPEN);
  }

  // isConnected() alone made every caller (makeExtRequest in server.js, in
  // particular) fail the instant a socket dropped -- the graceMs window
  // above exists precisely because that's usually just the extension's own
  // MV3 service worker being killed and restarting, not a real outage, but
  // nothing previously gave the reconnect a chance to land before giving up.
  // This waits out that same grace window (default: graceMs) before
  // resolving false, settling early the moment the real answer is known
  // (a fresh "connected" for this installId, or its roster entry actually
  // being removed).
  function whenConnected(installId, timeoutMs = graceMs) {
    if (isConnected(installId)) return Promise.resolve(true);
    if (!pendingRemoval.has(installId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        emitter.off('connected', onConnected);
        emitter.off('disconnected', onDisconnected);
        resolve(value);
      };
      const onConnected = (id) => {
        if (id === installId) finish(true);
      };
      const onDisconnected = (id) => {
        if (id === installId) finish(false);
      };
      const timer = setTimeout(() => finish(isConnected(installId)), timeoutMs);
      emitter.on('connected', onConnected);
      emitter.on('disconnected', onDisconnected);
    });
  }

  return {
    on: (...args) => emitter.on(...args),
    rosterEntries,
    isConnected,
    whenConnected,
    send: (installId, obj) => {
      const entry = roster.get(installId);
      if (entry && entry.socket.readyState === entry.socket.OPEN) entry.socket.send(JSON.stringify(obj));
    },
    close: () => wss.close(),
  };
}
