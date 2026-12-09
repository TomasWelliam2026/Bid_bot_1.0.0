---
name: extension-server-protocol
description: How the Teams Call Answerer extension talks to the call-bridge server in real time - the four WebSocket channels (/station, /call, /teams-sound, /room-mic), their framing, and the reconnect/resend protocol. Use whenever asked how the extension and server communicate, when adding a new real-time channel, or when debugging a dropped/stuck connection.
---

# Extension <-> server real-time protocol

**Method: plain WebSockets**, not WebRTC or HTTP polling. WebRTC exists only *inside* the Teams tab
(Teams' own call), which `page-audio.js` taps into; everything between the extension and this project's
own server is a `WebSocket`, opened once and kept open for as long as the thing it serves.

Every channel is a single socket carrying both directions, no request/response cycle:
- **Text frames** -> JSON control messages (`hello`, `mute`, `ringing`, `stop`, ...).
- **Binary frames** -> raw PCM audio, signed 16-bit little-endian, mono, 16 kHz, 20 ms (640-byte) frames,
  sent directly as binary WebSocket frames (not base64-in-JSON) — except the `/call` channel's
  extension->server `audio` messages, which *are* base64-wrapped JSON (see `bridge.js`'s header comment).

## The four channels

| Path | Opened by | Purpose | Lives as long as |
|---|---|---|---|
| `/station` | `background.js` via `Bridge.createStation()` (`bridge.js`) | Control only, no audio: `ringing`/`ring-ended`, `answer-result`, `teams-sound-state`, `room-mic-state`, `room-passthrough` | The extension itself (`chrome.alarms` every minute calls `station.ensure()` to reconnect) |
| `/call` | `content.js`'s port into `bridge.js`, once a call is answered | Per-call voice: operator's audio in (binary PCM), camera signaling (`video-offer`/`video-ice`), mute/hold/stop | One bridged call |
| `/teams-sound` | `offscreen.js` | Relays whatever the Teams tab plays (caller, rings, notifications) to the server, one-way | The tab-sound capture (toggled in the side panel) |
| `/room-mic` | `offscreen.js` (room-passthrough feature) | Relays a second, independent mic capture, same framing as `/teams-sound` | Room-passthrough mode being on |

All four reuse `bridge.js`'s `endpoint(url, path)` helper to normalize the server URL (`wss://host/call`,
`wss://host`, `wss://host/`, `https://host` all resolve the same way) and the same base64/JSON/binary
framing conventions — only the path and payload shape differ.

## Reliability is application-level, not WebSocket-level

A WebSocket gives no delivery guarantee across a drop, so `bridge.js` layers numbering + resend on top:
- Every audio frame is numbered by its position in the call.
- On reconnect, `hello` tells the server how many of the operator's frames already arrived here (`have`);
  the server sends the rest.
- The server's `ready` tells the extension how many caller frames it received (`got`); content.js resends
  the gap from its own buffered copy (`resend`).
- `RECONNECT_FOR_MS` (60s in `bridge.js`) is how long the extension keeps retrying after a drop mid-call —
  matches how long the server holds the call open waiting.
- `STUCK_BUFFERED` (~1MB / ~30s of unsent audio) is the dead-connection heuristic: past that, treat the
  socket as dead and reconnect rather than keep buffering into a black hole.

## When adding a new real-time channel

Follow the existing pattern: a new WebSocket path on the server, matching `endpoint()` handling in
`bridge.js`, and — if it carries audio — the same PCM format (16-bit LE mono 16kHz 20ms frames) so it can
reuse the server's existing framing/relay code instead of inventing a new one. See how `/room-mic` was
added alongside `/teams-sound` for a recent example of this pattern.
