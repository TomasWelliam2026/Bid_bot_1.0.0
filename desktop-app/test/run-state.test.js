// What a Browser Profile row says, from what is known about its profile.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { describeRun, noteStatus, summarize, elapsed } = require("../src/run-state");

const NOW = new Date(2026, 11, 31, 13, 0, 0).getTime();
const MIN = 60000;
const job = (over = {}) => ({ id: "j1", title: "Data Engineer", company: "Acme", stage: "waiting", at: NOW - MIN, ...over });
const asked = (status, at = NOW) => noteStatus(null, { now: at, ...status }, at, true);
const view = (over) => describeRun({ records: [], bidProfileId: 5, now: NOW, ...over });
const record = (over = {}) => ({ id: 1, user_id: 5, company: "Acme", job_title: "Data Engineer", status: "saved", created_at: new Date(NOW - 30000).toISOString(), ...over });

test("a job in hand shows its step and since when", () => {
  const v = view({ run: asked({ active: job() }) });
  assert.equal(v.tone, "working");
  assert.equal(v.step, 1);
  assert.equal(v.since, NOW - MIN);
  assert.deepEqual(v.actions, []);
});

test("a job already filed is done, whatever the extension last said", () => {
  const run = noteStatus(null, { active: job({ stage: "saving", at: NOW - 25 * 60 * MIN }) }, NOW, false);
  const v = view({ run, records: [record({ created_at: new Date(NOW - 25 * 60 * MIN + 500).toISOString() })] });
  assert.equal(v.tone, "done");
  assert.match(v.label, /^Saved Dec 30 12:00$/);
});

test("only this job's own record counts", () => {
  const run = asked({ active: job() });
  for (const other of [{ user_id: 6 }, { company: "Other" }, { job_title: "Else" }, { status: "failed" }, { created_at: new Date(NOW - 60 * MIN).toISOString() }]) {
    assert.equal(view({ run, records: [record(other)] }).tone, "working", JSON.stringify(other));
  }
});

test("a run gone quiet stops claiming to know", () => {
  const v = view({ run: asked({ active: job() }, NOW - 3 * MIN), online: false });
  assert.equal(v.tone, "attention");
  assert.match(v.label, /^No update for 3 min — this browser is not connected$/);
});

test("Retry and Skip are offered only once a step is taking too long", () => {
  assert.deepEqual(view({ run: asked({ active: job({ at: NOW - 7 * MIN }) }) }).actions, []);
  assert.deepEqual(view({ run: asked({ active: job({ at: NOW - 9 * MIN }) }) }).actions, ["retry", "skip"]);
  assert.deepEqual(view({ run: asked({ active: job({ at: NOW - 9 * MIN, id: undefined }) }) }).actions, []);
});

test("a human check needs the user at once", () => {
  const v = view({ run: asked({ active: job({ stage: "verify", at: NOW - 1000 }) }) });
  assert.equal(v.tone, "attention");
  assert.deepEqual(v.actions, ["skip"]);
});

test("how the last job came out, once nothing is in hand", () => {
  const last = { id: "j1", title: "Data Engineer", at: NOW - MIN };
  assert.equal(view({ run: asked({ active: null, last: { ...last, ok: true } }) }).label, "Saved 12:59");
  const failed = view({ run: asked({ active: null, last: { ...last, ok: false, error: "HTTP 500", canRetry: true } }) });
  assert.match(failed.label, /^Failed 12:59: HTTP 500$/);
  assert.deepEqual(failed.actions, ["retry", "skip"]);
  assert.equal(failed.id, "j1");
});

test("an idle profile shows what it saved today, or nothing", () => {
  assert.equal(view({}).label, "");
  assert.equal(view({ records: [record(), record({ created_at: new Date(NOW - 24 * 60 * MIN).toISOString() })] }).label, "1 saved today");
});

test("a line about the feed is shown while it is news, and not after", () => {
  const line = { text: "reading the feed…", at: NOW - 1000 };
  assert.equal(view({ line }).tone, "working");
  assert.equal(view({ line: { ...line, at: NOW - 3 * MIN } }).label, "");
  assert.equal(view({ line: { ...line, tone: "idle" } }).tone, "idle");
});

test("an old message replayed never replaces a newer answer", () => {
  const known = asked({ active: null });
  assert.equal(noteStatus(known, { active: job({ at: NOW - 9 * MIN }) }, NOW, false), known);
  assert.equal(noteStatus(known, { active: job(), now: NOW + 1 }, NOW + 1, false).status.active.id, "j1");
});

test("a browser whose clock is wrong still counts from the right moment", () => {
  const theirs = NOW - 60 * MIN;
  const run = noteStatus(null, { now: theirs, active: job({ at: theirs - 5000 }) }, NOW, true);
  assert.equal(view({ run }).since, NOW - 5000);
});

test("the summary leaves out what there is none of", () => {
  const t = (tone) => ({ tone });
  assert.equal(summarize([t("working"), t("working"), t("attention"), t("idle"), t("done")]), "2 working · 1 needs you · 2 idle");
  assert.equal(summarize([t("idle")]), "1 idle");
  assert.equal(elapsed(65000), "1:05");
});
