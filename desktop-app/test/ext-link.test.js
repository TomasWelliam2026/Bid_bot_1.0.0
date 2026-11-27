// A real ext-server plus ExtLink, no mocking — same style as ext-server.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createExtServer } = require("../src/ext-server");
const { ExtLink } = require("../src/ext-link");

async function startServer(t, initialSettings = {}, { graceMs = 20 } = {}) {
  let settings = { ...initialSettings };
  const server = createExtServer({
    port: 0,
    getSettings: () => settings,
    saveSettings: (patch) => {
      settings = { ...settings, ...patch };
    },
    graceMs
  });
  t.after(() => server.close());
  await server.whenReady();
  return { server, port: server.address().port };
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

function onceOpen(ws) {
  return new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
}

test("a profile picked before its extension connects stops showing the old error once it does", async (t) => {
  const { server, port } = await startServer(t, { extKey: "the-key" });
  const link = new ExtLink({ extServer: server, installId: "p1", label: "US_Jiangyun" });

  // Picked (connect() called) before the browser/extension has opened — the
  // real-world case this bug came from.
  await assert.rejects(link.connect(), /not connected yet/);
  assert.equal(link.status().error, "that profile's extension is not connected yet — open its browser profile first");

  const statusEvents = [];
  link.on("status", () => statusEvents.push(link.status()));

  // The extension now connects for real, with no further pick/connect() call
  // from main.js prompting it (status pushes for ext profiles are event
  // driven, not polled) — the fix is that ExtLink itself notices and clears
  // the stale error rather than leaving the bar stuck on it forever.
  const ws = client(t, port);
  await onceOpen(ws);
  ws.send(JSON.stringify({ type: "hello", installId: "p1", name: "US_Jiangyun", token: "the-key" }));
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(statusEvents.length >= 1, "ExtLink should have re-emitted status once the extension connected");
  const latest = statusEvents.at(-1);
  assert.equal(latest.state, "connected");
  assert.equal(latest.error, null);
});
