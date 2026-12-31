// What one browser profile's row says it is doing, worked out from everything
// known about it rather than from the last message that happened to arrive.
//
// Three sources, most trusted first:
//   1. the extension's own answer to GET_RUN_STATE, asked every few seconds
//   2. the dashboard's records — a job filed there is done, whatever the
//      extension last said about it
//   3. the DETAIL_STATUS messages it sends as it goes, which can be late, lost
//      or replayed
//
// No DOM and no Electron in here, so it can be tested as it is.

const STEPS = ["Read", "Write", "Save"];

// background.js's stages: which step each is, what to call it, and how long it
// can take before it is worth a look. A ChatGPT answer really can take minutes.
const STAGES = {
  opening: { step: 0, label: "Opening the job", slowMs: 2 * 60000 },
  pane: { step: 0, label: "Reading the job", slowMs: 2 * 60000 },
  reading: { step: 0, label: "Reading the job", slowMs: 2 * 60000 },
  verify: { step: 0, label: "Waiting for you to pass the site's human check", slowMs: 0 },
  waiting: { step: 1, label: "ChatGPT is writing", slowMs: 8 * 60000 },
  building: { step: 1, label: "Building the resume", slowMs: 60000 },
  saving: { step: 2, label: "Saving", slowMs: 60000 }
};

// How long a run can go unheard of before its row stops claiming to know.
const STALE_MS = 2 * 60000;
// A line about the feed ("reading the feed…") is only news for so long.
const LINE_MS = 2 * 60000;
// The extension's clock and the server's need not agree exactly.
const CLOCK_SLACK_MS = 5 * 60000;

const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function ago(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

function clock(at, now) {
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

// Folds one status into what is known. `asked` is true for the answer to
// GET_RUN_STATE, false for a message overheard — which may be an old one
// replayed after a restart, so it never replaces anything newer.
function noteStatus(run, status, now, asked) {
  if (!status) return run || {};
  const had = run || {};
  if (asked) {
    return { ...had, status, skew: status.now ? now - status.now : 0, heardAt: now };
  }
  const sentAt = status.now || status.active?.at || 0;
  const hadAt = had.status?.now || had.status?.active?.at || 0;
  if (sentAt && sentAt < hadAt) return had;
  const skew = had.skew || 0;
  return { ...had, status, skew, heardAt: sentAt ? Math.min(now, sentAt + skew) : now };
}

// The record a job was filed as, if it was: same title, same bid profile, and
// no older than the step it is meant to be on.
function recordOf(active, skew, records, bidProfileId) {
  const from = active.at + skew - CLOCK_SLACK_MS;
  return (records || []).find(
    (r) =>
      r.status !== "failed" &&
      r.user_id === bidProfileId &&
      same(r.job_title, active.title) &&
      (!active.company || same(r.company, active.company)) &&
      Date.parse(r.created_at) >= from
  );
}

function savedToday(records, bidProfileId, now) {
  const today = new Date(now).toDateString();
  return (records || []).filter((r) => r.status === "saved" && r.user_id === bidProfileId && new Date(r.created_at).toDateString() === today).length;
}

// The row, as { tone, label, title, step, since, id, actions }.
//   tone: "working" | "attention" | "done" | "idle"
function describeRun({ run, line, online = true, records, bidProfileId, now }) {
  const { status, skew = 0, heardAt = 0 } = run || {};
  const active = status?.active;

  if (active) {
    const record = recordOf(active, skew, records, bidProfileId);
    if (record) return { tone: "done", label: `Saved ${clock(Date.parse(record.created_at), now)}`, title: active.title, actions: [] };

    const stage = STAGES[active.stage] || { step: 0, label: active.stage, slowMs: 5 * 60000 };
    const quiet = now - heardAt;
    if (quiet > STALE_MS) {
      return {
        tone: "attention",
        label: `No update for ${ago(quiet)}${online ? "" : " — this browser is not connected"}`,
        title: active.title,
        actions: []
      };
    }
    const since = active.at + skew;
    const slow = now - since > stage.slowMs;
    const canAct = !!active.id;
    return {
      tone: slow ? "attention" : "working",
      label: slow && active.stage !== "verify" ? `${stage.label} — longer than usual` : stage.label,
      title: active.title,
      step: stage.step,
      since,
      id: active.id,
      actions: slow && canAct ? (active.stage === "verify" ? ["skip"] : ["retry", "skip"]) : []
    };
  }

  if (status?.draining) return { tone: "working", label: "Between jobs", title: `${status.pending} to go`, actions: [] };

  const fresh = line?.text && now - line.at < LINE_MS ? { tone: line.tone || "working", label: line.text, title: "", actions: [] } : null;
  if (fresh && fresh.tone !== "idle") return fresh;

  const last = status?.last;
  if (last) {
    const at = clock(last.at + skew, now);
    if (!last.ok) {
      return { tone: "attention", label: `Failed ${at}: ${last.error}`, title: last.title, id: last.id, actions: last.canRetry ? ["retry", "skip"] : ["skip"] };
    }
    return { tone: "done", label: last.duplicate ? `Already saved before (checked ${at})` : `Saved ${at}`, title: last.title, actions: [] };
  }

  if (fresh) return fresh;
  const count = savedToday(records, bidProfileId, now);
  return { tone: "idle", label: count ? `${count} saved today` : "", title: "", actions: [] };
}

// "2 working · 1 needs you · 4 idle", leaving out what there is none of.
function summarize(views) {
  const count = (...tones) => views.filter((v) => tones.includes(v.tone)).length;
  const working = count("working");
  const needs = count("attention");
  const idle = count("done", "idle");
  return [working && `${working} working`, needs && `${needs} need${needs === 1 ? "s" : ""} you`, idle && `${idle} idle`].filter(Boolean).join(" · ");
}

module.exports = { STEPS, describeRun, noteStatus, summarize, elapsed };
