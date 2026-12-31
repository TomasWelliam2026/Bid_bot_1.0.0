// The extension's own side of a profile's row, run for real: background.js and
// server-link.js as they are, with Chrome, the server and its socket stood in
// for. A manual Generate used to leave its last stage ("saving", or "waiting"
// after a failure) reported as still going until the worker restarted.

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const EXT = path.resolve(__dirname, "..", "..", "jobright-monitor");
const PROFILE = { id: 5, name: "BR (Paulo)", sheet: {}, resume: {} };
const answer = JSON.stringify({ SUMMARY: "s", SKILLS: "k", EXPERIENCE: [], cover_letter: "c" });

let handle;
let generate = () => new Promise(() => {}); // what the server's GENERATE_CONTENT does
let saves = [];
let saveStatus = 201;
let feedJobs = [];
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function until(check, what) {
  for (let i = 0; i < 250; i++) {
    const got = await check();
    if (got) return got;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}
const state = async () => (await handle({ type: "GET_RUN_STATE" })).status;

before(async () => {
  const store = { serverLinkToken: "t", serverLinkUrl: "http://server.test", serverLinkInstallId: "i", linkedBidProfile: 5 };
  const event = () => ({ addListener() {}, removeListener() {} });
  const get = async (keys) => {
    if (keys == null) return { ...store };
    if (typeof keys === "string") return keys in store ? { [keys]: store[keys] } : {};
    if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]));
    return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in store ? store[k] : d]));
  };
  const area = { get, set: async (o) => void Object.assign(store, o), remove: async (k) => [k].flat().forEach((x) => delete store[x]), setAccessLevel: async () => {} };
  const known = {
    storage: { local: area, session: area, onChanged: event() },
    runtime: { sendMessage: async () => {}, getPlatformInfo: async () => ({}), getURL: (p) => pathToFileURL(path.join(EXT, p)).href, onMessage: event(), onConnect: event(), onInstalled: event(), onStartup: event() },
    alarms: { create() {}, onAlarm: event() },
    tabs: { query: async () => [], onRemoved: event(), onUpdated: event(), onActivated: event() }
  };
  // Anything else asked of Chrome at load is an event or a call to ignore.
  const loose = new Proxy({}, { get: (_t, k) => (String(k).startsWith("on") ? event() : async () => {}) });
  globalThis.chrome = new Proxy(known, { get: (t, k) => t[k] || loose });

  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    close() {}
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type !== "appRequest") return;
      generate(msg.payload).then((value) => this.onmessage({ data: JSON.stringify({ type: "appReply", reqId: msg.reqId, value }) }));
    }
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith("file:")) return new Response(fs.readFileSync(new URL(u)));
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (u.endsWith("/get-item")) return json({ code: 401, msg: "not exist" });
    if (u.endsWith("/save-data")) {
      saves.push(JSON.parse(opts.body));
      return saveStatus === 201 ? json({ ok: true }, 201) : json({ ok: false, error: "disk full" }, saveStatus);
    }
    if (u.startsWith("https://himalayas.app/")) {
      const first = !new URL(u).searchParams.get("page") || new URL(u).searchParams.get("page") === "1";
      const jobs = (first ? feedJobs : []).map((title) => ({
        title, companyName: "Acme", guid: `https://himalayas.app/companies/a/jobs/${title}`, applicationLink: `https://himalayas.app/companies/a/jobs/${title}`,
        pubDate: String(Math.floor(Date.now() / 1000) - 3600), description: "<p>Do things.</p>"
      }));
      return json({ totalCount: jobs.length, jobs });
    }
    if (u.includes("/api/users")) return json({ users: [PROFILE] });
    return realFetch(url, opts);
  };

  // Node only reads these as modules from a folder that says they are.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bidbot-ext-"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  for (const f of ["background.js", "server-link.js"]) fs.copyFileSync(path.join(EXT, f), path.join(dir, f));
  ({ handle } = await import(pathToFileURL(path.join(dir, "background.js")).href));
  await tick(50);
});

const manual = (title) => handle({ type: "GENERATE_MANUAL", requestId: title, job: { company: "Acme", title, url: "https://a.test", description: "Do things." } });

test("a manual Generate is reported while it runs, and over once saved", async () => {
  let release;
  generate = () => new Promise((r) => (release = () => r({ ok: true, text: answer, model: "m" })));
  const done = manual("One");
  const during = await until(async () => (await state()).active, "the job to start");
  assert.equal(during.stage, "waiting");
  assert.equal(during.title, "One");
  assert.ok(during.id);
  release();
  const reply = await done;
  assert.equal(reply.results?.[0]?.save?.ok, true, JSON.stringify(reply).slice(0, 400));
  const after = await state();
  assert.equal(after.active, null);
  assert.equal(after.last.ok, true);
  assert.equal(after.last.title, "One");
});

test("one that fails is over too, says why, and Retry runs it again", async () => {
  generate = async () => ({ ok: false, error: "ChatGPT is signed out" });
  await manual("Two");
  const failed = await state();
  assert.equal(failed.active, null);
  assert.equal(failed.last.ok, false);
  assert.match(failed.last.error, /signed out/);

  generate = async () => ({ ok: true, text: answer, model: "m" });
  saves = [];
  assert.equal((await handle({ type: "RETRY_JOB", id: failed.last.id })).ok, true);
  await until(async () => (await state()).last?.ok, "the retry to be saved");
  assert.deepEqual(saves.map((s) => s.job_title), ["Two"]);
});

test("a save the server refuses is a failure", async () => {
  saveStatus = 500;
  await manual("Refused");
  saveStatus = 201;
  const s = await state();
  assert.equal(s.active, null);
  assert.match(s.last.error, /disk full/);
  assert.equal((await handle({ type: "SKIP_JOB", id: s.last.id })).ok, true);
  assert.equal((await state()).last, null, "dismissed");
});

test("Skip ends a stuck one, and nothing is saved", async () => {
  generate = () => new Promise(() => {});
  saves = [];
  const done = manual("Three");
  const { id } = await until(async () => (await state()).active, "the job to start");
  assert.equal((await handle({ type: "SKIP_JOB", id: "older" })).ok, false, "another job's click does nothing");
  assert.equal((await handle({ type: "SKIP_JOB", id })).ok, true);
  assert.equal((await done).stopped, true);
  assert.equal((await state()).active, null);
  assert.equal(saves.length, 0);
});

test("Retry on a stuck one starts it over, once", async () => {
  let calls = 0;
  generate = () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true, text: answer, model: "m" }));
  saves = [];
  const done = manual("Four");
  const { id } = await until(async () => (await state()).active, "the job to start");
  await handle({ type: "RETRY_JOB", id });
  await done;
  await until(async () => (await state()).last?.title === "Four", "the second try to be saved");
  await tick(100);
  assert.equal(calls, 2);
  assert.equal(saves.length, 1);
});

test("Force Stop still ends one, with no retry", async () => {
  generate = () => new Promise(() => {});
  const done = manual("Five");
  await until(async () => (await state()).active, "the job to start");
  await handle({ type: "FORCE_STOP" });
  assert.equal((await done).stopped, true);
  assert.equal((await state()).active, null);
});

test("on the feed: Skip moves on to the next job, Retry goes again, and the end is the end", async () => {
  feedJobs = ["Stuck", "Flaky", "Fine"];
  saves = [];
  let calls = 0;
  const good = { ok: true, text: answer, model: "m" };
  // Stuck hangs until skipped; Flaky hangs until retried, then works.
  generate = () => (++calls <= 2 ? new Promise(() => {}) : Promise.resolve(good));
  const reply = await handle({
    type: "START",
    options: { source: "himalayas", search: { role: "data engineer" }, autoScroll: true, visitJobs: true, saveJobs: true }
  });
  assert.equal(reply.ok, true, reply.error);
  const on = (title) => until(async () => { const { active } = await state(); return active?.title === title && active.stage === "waiting" && active; }, title);
  await handle({ type: "SKIP_JOB", id: (await on("Stuck")).id });
  await handle({ type: "RETRY_JOB", id: (await on("Flaky")).id });
  await until(async () => saves.length === 2 && !(await state()).draining, "the queue to finish");
  assert.deepEqual(saves.map((x) => x.job_title), ["Flaky", "Fine"]);
  const end = await state();
  assert.equal(end.active, null);
  assert.equal(end.pending, 0);
  assert.equal(end.last.title, "Fine");
});

test("on the feed: a failed job can be tried again, and Stop keeps the one in hand", async () => {
  feedJobs = ["Broken"];
  saves = [];
  generate = async () => ({ ok: false, error: "no answer" });
  const start = () => handle({ type: "START", options: { source: "himalayas", search: { role: "data engineer" }, autoScroll: true, visitJobs: true, saveJobs: true } });
  await start();
  const { id } = await until(async () => { const { last } = await state(); return last?.title === "Broken" && last; }, "it to fail");
  generate = () => new Promise(() => {});
  assert.equal((await handle({ type: "RETRY_JOB", id })).ok, true);
  await until(async () => (await state()).active, "the retry to start");
  await handle({ type: "STOP" });
  await until(async () => !(await state()).draining, "the stop");
  const s = await state();
  assert.equal(s.active, null);
  assert.equal(s.pending, 1, "kept for the next Start");
});
