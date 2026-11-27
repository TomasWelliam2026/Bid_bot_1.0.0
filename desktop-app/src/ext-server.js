// A tiny WebSocket server the app listens on so an installed copy of the
// jobright-monitor extension — running for real in a browser profile, with
// its own manifest-granted permissions — can connect in and announce itself,
// instead of the app reaching into the browser over CDP (which is what asks
// Chrome's "Allow remote debugging?" every time). No `ws` package: this hand-
// rolls the handshake and text-frame framing (RFC 6455) since that's all an
// extension's background service worker ever sends/receives here — no
// fragmentation, no binary frames.
//
// One extension instance = one `installId` (a UUID it generates once and
// keeps in its own chrome.storage.local) = one roster entry, for as long as
// its profile's browser is open. Every hello must present the app's single
// shared connector key (shown once in the app's own window, the same key
// for every profile/install — there is no per-install pairing); a hello with
// the wrong or missing key is refused, so a different local process can't
// show up claiming to be a profile, or feed the app fake traffic over this
// socket, without that key.

const http = require("node:http");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function acceptKeyFor(key) {
  return crypto.createHash("sha1").update(key + WS_MAGIC).digest("base64");
}

// Encodes one text frame (server -> client is never masked).
function encodeText(str) {
  const payload = Buffer.from(str, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeClose(code = 1000, reason = "") {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  const header = Buffer.from([0x88, payload.length]);
  return Buffer.concat([header, payload]);
}

function encodePong(payload = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
}

// A single connected profile. Frames in arrive via feed(); complete text
// frames are handed to onMessage (parsed JSON, or null if it wasn't JSON —
// the caller decides whether that's fatal).
class ExtSocket extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock;
    this.alive = true;
    this.buf = Buffer.alloc(0);
    sock.on("data", (chunk) => this._feed(chunk));
    sock.on("close", () => this._die());
    sock.on("error", () => this._die());
  }

  _die() {
    if (!this.alive) return;
    this.alive = false;
    this.emit("close");
  }

  send(obj) {
    if (!this.alive) return;
    try {
      this.sock.write(encodeText(JSON.stringify(obj)));
    } catch {
      this._die();
    }
  }

  close(code, reason) {
    if (!this.alive) return;
    try {
      this.sock.end(encodeClose(code, reason));
    } catch {
      /* already gone */
    }
    this._die();
  }

  _feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const frame = this._tryParseOne();
      if (!frame) return;
    }
  }

  // Parses and consumes exactly one frame off the front of this.buf, if a
  // whole one is there yet. Masked client frames only (a conforming browser
  // always masks); an unmasked frame is treated as a protocol error.
  _tryParseOne() {
    const buf = this.buf;
    if (buf.length < 2) return false;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return false;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return false;
      len = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }
    if (!masked) {
      this.close(1002, "expected a masked frame");
      return false;
    }
    if (buf.length < offset + 4) return false;
    const maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
    if (buf.length < offset + len) return false;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ maskKey[i % 4];
    this.buf = buf.subarray(offset + len);

    if (opcode === 0x8) {
      // The client initiated the close handshake — echo a close frame back
      // and actually end the TCP socket, or it stays open from this side
      // forever (and so does the http.Server, which won't finish closing
      // while any socket of its is still open).
      try {
        this.sock.end(encodeClose(1000));
      } catch {
        /* already gone */
      }
      this._die();
      return true;
    }
    if (opcode === 0x9) {
      try {
        this.sock.write(encodePong(payload));
      } catch {
        /* ignore */
      }
      return true;
    }
    if (opcode === 0x1) {
      let parsed = null;
      try {
        parsed = JSON.parse(payload.toString("utf8"));
      } catch {
        parsed = null;
      }
      this.emit("message", parsed);
    }
    // opcode 0xA (pong) and anything else: nothing to do.
    return true;
  }
}

// `getSettings()`/`saveSettings` reach the same settings.json bag main.js
// already reads/writes (activeProfiles, profileLinks, …) — the connector key
// lives there too, under `extKey`, so it survives a restart and is the same
// value every time the app shows it. A live getter, not the object itself:
// main.js's saveSettings replaces its `settings` variable wholesale on every
// call, so holding onto one snapshot here would stop seeing later patches,
// including this file's own.
function createExtServer({ port, getSettings, saveSettings, log = () => {}, graceMs = 6000 }) {
  const emitter = new EventEmitter();
  const roster = new Map(); // installId -> { socket, name, connectedAt }
  // A Manifest V3 extension's service worker can be torn down by Chrome and
  // come straight back (a plain open WebSocket doesn't count as "activity"
  // to Chrome, so this happens even mid-use) — from here that looks just
  // like any other close. Give a profile a few seconds to reconnect under
  // the same installId before actually dropping it from the roster, so a
  // routine worker restart doesn't flash its circle off and back on.
  // (graceMs is overridable so tests don't have to wait out the real delay.)
  const pendingRemoval = new Map(); // installId -> timeout handle

  // Generated once, the first time anything asks for it, and kept forever
  // after (never rotated) — every connector extension, in every profile,
  // uses this same value.
  function ensureKey() {
    let key = getSettings().extKey;
    if (!key) {
      key = crypto.randomBytes(18).toString("base64url");
      saveSettings({ extKey: key });
    }
    return key;
  }

  function pushRoster() {
    emitter.emit("roster", [...roster.entries()].map(([installId, r]) => ({ installId, name: r.name, connectedAt: r.connectedAt })));
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, sock) => {
    const key = req.headers["sec-websocket-key"];
    if (req.headers.upgrade?.toLowerCase() !== "websocket" || !key) {
      sock.destroy();
      return;
    }
    const accept = acceptKeyFor(key);
    sock.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const extSock = new ExtSocket(sock);
    let installId = null;
    let helloed = false;

    extSock.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (!helloed) {
        if (msg.type !== "hello" || typeof msg.installId !== "string" || !msg.installId) {
          extSock.close(1008, "expected a hello first");
          return;
        }
        if (msg.token !== ensureKey()) {
          extSock.close(4003, "wrong connector key");
          return;
        }
        // Two different browser profiles can end up with the same installId
        // (one was made by copying another's profile folder, which copies
        // its stored installId too) — without this check, the second hello
        // would silently evict the first from the roster (same Map key),
        // and both profiles would then share one engine, so commands could
        // land in the wrong browser. Refuse it instead: the client
        // regenerates a fresh installId and reconnects (see bridge.js's
        // handling of this close code), which is unique and so never
        // collides again.
        // Only refuse it when that earlier socket is actually still alive —
        // one still inside its grace window (below) has already died, so a
        // reconnect under the same installId here is the normal case, not a
        // collision.
        if (roster.has(msg.installId) && roster.get(msg.installId).socket.alive) {
          extSock.close(4002, "that installId already has an open connection");
          return;
        }
        const pending = pendingRemoval.get(msg.installId);
        if (pending) {
          clearTimeout(pending);
          pendingRemoval.delete(msg.installId);
        }
        installId = msg.installId;
        helloed = true;
        roster.set(installId, { socket: extSock, name: String(msg.name || installId).slice(0, 80), connectedAt: Date.now() });
        log(`[ext] ${installId} connected as "${roster.get(installId).name}"`);
        extSock.send({ type: "welcome" });
        pushRoster();
        emitter.emit("connected", installId);
        return;
      }
      if (!installId) return;
      emitter.emit("message", installId, msg);
    });

    extSock.on("close", () => {
      if (!installId) return;
      const timer = setTimeout(() => {
        pendingRemoval.delete(installId);
        roster.delete(installId);
        log(`[ext] ${installId} disconnected`);
        pushRoster();
        emitter.emit("disconnected", installId);
      }, graceMs);
      pendingRemoval.set(installId, timer);
    });
  });

  const ready = new Promise((resolve) => server.once("listening", resolve));
  server.listen(port, "127.0.0.1");

  return {
    whenReady: () => ready,
    on: (...args) => emitter.on(...args),
    rosterEntries: () => [...roster.entries()].map(([installId, r]) => ({ installId, name: r.name, connectedAt: r.connectedAt })),
    isConnected: (installId) => roster.has(installId),
    send: (installId, obj) => roster.get(installId)?.socket.send(obj),
    // The app's one connector key — generated the first time it's asked for,
    // then persisted and returned unchanged on every later call.
    getKey: () => ensureKey(),
    // The actually-bound port — `port: 0` (an ephemeral port, used by tests)
    // only resolves to a real number once `listen` has taken effect.
    address: () => server.address(),
    close: () => server.close()
  };
}

module.exports = { createExtServer };
