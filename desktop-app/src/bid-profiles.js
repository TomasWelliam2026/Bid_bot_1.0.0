// Which bid profile applies, what prompt/master resume/style it carries, and
// whether a key or a ChatGPT session should be used — that's still decided
// here, in the app. Talking to OpenAI (or the user's own ChatGPT tab) and
// sending the result to the collector is background.js's job: it has the
// description text and the browser, and the user asked for the extension to
// own that leg directly rather than proxy it through the app.
//
// This module is called from main.js's `extServer.on("message", ...)`
// handler for inbound `{type:"appRequest", payload:{type:"RESOLVE_WRITER", ...}}`
// frames — the reverse direction of the app→extension `fromPanel` channel,
// used when the extension needs something only the app should decide.

const COLLECTOR_BASE = "http://localhost:4500";
const USERS_ENDPOINT = `${COLLECTOR_BASE}/api/users`;
const FETCH_TIMEOUT_MS = 10000;

function describeFetchError(err, url) {
  return err?.name === "TimeoutError" || err?.name === "AbortError"
    ? `no response in ${FETCH_TIMEOUT_MS / 1000}s`
    : `${err?.message || err} — is ${url} running?`;
}

// The same dashboard records background.js used to fetch itself.
async function listProfiles() {
  try {
    const res = await fetch(USERS_ENDPOINT, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
    const data = await res.json();
    const profiles = (data?.users || []).filter((u) => String(u?.name || "").trim());
    return { ok: true, profiles };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, USERS_ENDPOINT) };
  }
}

// The prompt a profile is written with until it is given its own — copied
// from background.js's DEFAULT_PROMPT (kept identical; nothing appended to it
// at send time, so the output format has to be carried here).
const DEFAULT_PROMPT = [
  "You are an expert resume writer. Given the job description and the master",
  "resume below, write a tailored resume and a cover letter for the job.",
  "Use only experience found in the master resume — never invent employers,",
  "titles, dates or achievements.",
  "",
  "Return ONLY this JSON object, no prose and no code fence, in exactly this form:",
  "",
  "{",
  '  "name": "Full name",',
  '  "title": "Headline title",',
  '  "contact": {',
  '    "email": "email",',
  '    "phone": "phone",',
  '    "linkedin": "https://linkedin.com/in/…",',
  '    "location": "City, ST ZIP"',
  "  },",
  '  "resume": {',
  '    "summary": "one paragraph",',
  '    "skills": ["Label: a, b, c"],',
  '    "experience": [',
  "      {",
  '        "company": "Company",',
  '        "position": "Job title",',
  '        "location": "Location",',
  '        "duration": "Start - End",',
  '        "content": ["bullet", "bullet"]',
  "      }",
  "    ],",
  '    "education": [',
  '      { "degree": "Degree in field of study", "school": "School", "year": "Year" }',
  "    ]",
  "  },",
  '  "cover_letter": "the cover letter for this job, plain text",',
  '  "ATS_score": "how well this resume matches the job description, as a score out of 100"',
  "}",
  "",
  "experience holds one object per role, most recent first, 3 to 7 roles.",
  "education holds one object per degree. Add \"certifications\": [\"Certification name\"]",
  "inside \"resume\" only when the master resume lists any.",
  "Use double-quoted strings and keys. Plain text only — no HTML, no markdown."
].join("\n");

const DEFAULT_RESUME_STYLE = "DE-1";

const SETTINGS_DEFAULTS = {
  apiKey: "",
  model: "gpt-4o-mini",
  aiMethod: "api",
  chatgptSession: "chat",
  chatgptModel: ""
};

// This browser profile's own apiKey/model/aiMethod/chatgptSession/
// chatgptModel — still kept where it always was (that profile's own
// chrome.storage.local["profile"], the same key background.js read), read
// through the engine's existing generic storage proxy rather than migrated
// into a second store. What moved is the decision-making around it, not
// where the bytes live.
async function readSettings(eng) {
  const { profile } = await eng.api.chrome.storage.local.get("profile");
  return { ...SETTINGS_DEFAULTS, ...(profile || {}) };
}

// A profile's own prompt/master-resume/style, plus the browser profile's
// ChatGPT settings — the same flat shape writerFor() used to build, built
// here instead.
function writerFor(settings, profile) {
  const own = profile.resume || {};
  return {
    name: profile.name,
    profileId: profile.id,
    apiKey: settings.apiKey,
    model: settings.model,
    aiMethod: settings.aiMethod === "auto" ? "auto" : "api",
    chatgptSession: settings.chatgptSession === "work" ? "work" : "chat",
    chatgptModel: settings.chatgptModel,
    prompt: String(own.prompt || "").trim() ? own.prompt : DEFAULT_PROMPT,
    masterResume: own.masterResume || "",
    masterResumeMode: own.masterResumeMode === "none" ? "none" : "use",
    resumeStyle: own.style || DEFAULT_RESUME_STYLE
  };
}

// Answers an extension's `{type:"RESOLVE_WRITER", profileId}` appRequest:
// resolve the bid profile from the collector and hand back everything
// background.js needs to build the prompt and call ChatGPT itself — the
// profile, prompt, master resume, style and ChatGPT settings. No network
// call to OpenAI (or the ChatGPT tab) happens here any more; that leg is the
// extension's own, since it already has the description text and the
// browser.
async function resolveWriter(eng, { profileId }) {
  const list = await listProfiles();
  if (!list.ok) return { ok: false, error: `could not load the bid profiles — ${list.error}` };
  const profile = list.profiles.find((p) => String(p.id) === String(profileId));
  if (!profile) return { ok: false, error: "that bid profile is no longer on the dashboard" };

  const settings = await readSettings(eng);
  const writer = writerFor(settings, profile);
  if (writer.aiMethod !== "auto" && !writer.apiKey) {
    return { ok: false, error: "no API key set — add it under ChatGPT Settings (the GPT button)" };
  }
  return { ok: true, writer };
}

// The Preflight readiness checklist's "Collector"/"Profiles"/"ChatGPT" lines
// — computed here now, with no round trip to the extension at all: the app
// already has the collector client, the browser-profile → bid-profile link
// (settings.profileLinks), and (via readSettings) the ChatGPT settings.
async function checklistFor(eng, linkedProfileId) {
  const checks = [];
  const add = (id, label, state, detail) => checks.push({ id, label, state, detail });

  const list = await listProfiles();
  if (!list.ok) {
    add("collector", "Collector (localhost:4500)", "fail", `not reachable — ${list.error}`);
  } else {
    add("collector", "Collector (localhost:4500)", "ok", `${list.profiles.length} dashboard profile${list.profiles.length === 1 ? "" : "s"}`);
  }

  if (!linkedProfileId) {
    add("profiles", "Profiles", "fail", "no bid profile linked to this browser profile — link one under Browser Profile");
  } else if (!list.ok) {
    add("profiles", "Profiles", "warn", "not checked — the collector did not answer");
  } else {
    const profile = list.profiles.find((p) => String(p.id) === String(linkedProfileId));
    if (profile) add("profiles", "Profiles", "ok", `linked to this browser profile: ${profile.name}`);
    else add("profiles", "Profiles", "fail", "the bid profile linked to this browser profile is no longer on the dashboard — link another under Browser Profile");
  }

  const settings = await readSettings(eng);
  add(
    "chatgpt",
    "ChatGPT",
    settings.aiMethod === "auto" ? "ok" : settings.apiKey ? "ok" : "fail",
    settings.aiMethod === "auto"
      ? `using your own ChatGPT session (${settings.chatgptSession === "work" ? "Work" : "Chat"})`
      : settings.apiKey
        ? `API key set · ${settings.model}`
        : "no API key — add it under ChatGPT Settings (the GPT button); without it no resume is written"
  );

  return checks;
}

module.exports = {
  listProfiles,
  readSettings,
  writerFor,
  resolveWriter,
  checklistFor
};
