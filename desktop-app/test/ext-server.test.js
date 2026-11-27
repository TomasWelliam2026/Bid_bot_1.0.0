// ext-server.js stands in for the connector extension talking to the app
// over a WebSocket — a real local server, real WebSocket clients (Node's own
// global WebSocket), no mocking, same style as octo-profiles.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createExtServer } = require("../src/ext-server");

async function startServer(t, initialSettings = {}, { graceMs = 20 } = {}) {
  let settings = { ...initialSettings };
  const server = createExtServer({
    port: 0,
    getSettings: () => settings,
    saveSettings: (patch) => {
      settings = { ...settings, ...patch };
    },
    graceMs // short by default so tests don't wait out the real reconnect grace window
  });
  t.after(() => server.close());
  await server.whenReady();
  return { server, port: server.address().port, getSettings: () => settings };
}

function client(t, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  });
  return ws;
}

function onceMessage(ws) {
  return new Promise((resolve) => ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data)), { once: true }));
}
function onceClose(ws) {
  return new Promise((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code), { once: true }));
}
function onceOpen(ws) {
  return new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
}

test("getKey() generates a key once and persists it", async (t) => {
  const { server, getSettings } = await startServer(t);
  const key = server.getKey();
  assert.ok(key);
  assert.equal(getSettings().extKey, key);
  assert.equal(server.getKey(), key); // same value again, not regenerated
});

test("a hello with the right key is accepted and added to the roster", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" });
  const roster = [];
  server.on("roster", (r) => roster.push(r));

  const ws = client(t, port);
  await onceOpen(ws);
  ws.send(JSON.stringify({ type: "hello", installId: "p1", name: "Paulo", token: "the-key" }));
  const welcome = await onceMessage(ws);
  assert.equal(welcome.type, "welcome");

  assert.equal(server.isConnected("p1"), true);
  assert.deepEqual(server.rosterEntries().map((r) => ({ installId: r.installId, name: r.name })), [{ installId: "p1", name: "Paulo" }]);
  assert.ok(roster.length >= 1);

  ws.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(server.isConnected("p1"), false);
});

test("a hello with the wrong key is refused", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" });
  const ws = client(t, port);
  await onceOpen(ws);
  ws.send(JSON.stringify({ type: "hello", installId: "p2", name: "Eric lee", token: "wrong" }));
  const code = await onceClose(ws);
  assert.equal(code, 4003);
  assert.deepEqual(server.rosterEntries(), []);
});

test("a hello with no key at all is refused the same way", async (t) => {
  const { server, port } = await startServer(t); // extKey not set yet
  const ws = client(t, port);
  await onceOpen(ws);
  ws.send(JSON.stringify({ type: "hello", installId: "p3", name: "US_Jiangyun" }));
  const code = await onceClose(ws);
  assert.equal(code, 4003);
});

test("messages from a connected profile relay through, tagged with its installId", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" });
  const ws = client(t, port);
  await onceOpen(ws);
  ws.send(JSON.stringify({ type: "hello", installId: "m1", name: "US_Jiangyun", token: "the-key" }));
  await onceMessage(ws); // welcome

  const seen = [];
  server.on("message", (installId, msg) => seen.push({ installId, msg }));
  ws.send(JSON.stringify({ type: "broadcast", message: { type: "FEED_STATUS", status: { streaming: true } } }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].installId, "m1");
  assert.equal(seen[0].msg.type, "broadcast");

  server.send("m1", { type: "panelMessage", reqId: "r1", message: { type: "STOP" } });
  const got = await onceMessage(ws);
  assert.deepEqual(got, { type: "panelMessage", reqId: "r1", message: { type: "STOP" } });
});

test("a second hello with an installId already connected is refused, not silently swapped in", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" });

  const first = client(t, port);
  await onceOpen(first);
  first.send(JSON.stringify({ type: "hello", installId: "dup", name: "ProfileOne", token: "the-key" }));
  await onceMessage(first); // welcome
  assert.deepEqual(server.rosterEntries().map((r) => r.name), ["ProfileOne"]);

  const second = client(t, port);
  await onceOpen(second);
  second.send(JSON.stringify({ type: "hello", installId: "dup", name: "ProfileTwo", token: "the-key" }));
  const code = await onceClose(second);
  assert.equal(code, 4002);

  // The first connection is untouched — still in the roster under its own name.
  assert.equal(server.isConnected("dup"), true);
  assert.deepEqual(server.rosterEntries().map((r) => r.name), ["ProfileOne"]);
});

test("a quick reconnect under the same installId never drops out of the roster (no flicker)", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" }, { graceMs: 200 });
  const roster = [];
  server.on("roster", (r) => roster.push(r));

  const first = client(t, port);
  await onceOpen(first);
  first.send(JSON.stringify({ type: "hello", installId: "flap", name: "FlapProfile", token: "the-key" }));
  await onceMessage(first); // welcome
  assert.equal(server.isConnected("flap"), true);

  first.close(); // simulate the extension's service worker being torn down
  await new Promise((r) => setTimeout(r, 50)); // well inside the 200ms grace window

  // isConnected still reports true throughout the grace window — the roster
  // never actually lost this installId, so nothing was pushed for its "loss".
  assert.equal(server.isConnected("flap"), true);

  const second = client(t, port);
  await onceOpen(second);
  second.send(JSON.stringify({ type: "hello", installId: "flap", name: "FlapProfile", token: "the-key" }));
  await onceMessage(second); // welcome — accepted, not refused as a duplicate
  assert.equal(server.isConnected("flap"), true);

  await new Promise((r) => setTimeout(r, 250)); // past the original grace window
  assert.equal(server.isConnected("flap"), true); // the stale timer was cancelled, not just outrun
  assert.ok(!roster.some((r) => r.length === 0)); // never emptied out mid-reconnect
});
