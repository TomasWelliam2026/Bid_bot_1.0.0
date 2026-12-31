// Service worker: opens the feed tab, guarantees a live content script in it,
// and persists everything the panel streams so the panel can be reopened
// without losing the list.

// The desktop app's own local socket (bridge.js) is gone — every browser
// profile talks to the backend server only now (see server-link.js).
// GENERATE_MANUAL and PREFLIGHT_CHECKLIST used to be relayed to the desktop
// app over that socket, which did the duplicate check / resume build / save
// (and, for preflight, the collector/profile/ChatGPT checks) itself. Both now
// run right here instead, the same way the feed's own generate-and-save
// already does (generateResume/checkExisting/saveJob below) — there is no
// socket left to relay them over, and nothing about that orchestration ever
// needed the app specifically, now that GENERATE_CONTENT's own key/prompt
// resolution lives on the backend (see server-link.js, sendServerRequest).
// A second, independent socket straight to the backend server (see
// server-link.js) — GENERATE_CONTENT and the ChatGPT API key live only
// there.
import { sendAppRequest as sendServerRequest, sendServerBroadcast } from "./server-link.js";

// MV3 kills an idle service worker ~30s after its last event — an open
// WebSocket by itself does not count as activity, so server-link.js's
// connection would silently die (and, with Chrome in no hurry to relaunch
// the worker, stay dead) the moment nothing else was happening. This repeating
// alarm is the fix: Chrome wakes the worker to fire it even after it was
// killed, and server-link.js's own onAlarm listener (named "bidbot-keepalive",
// to match) reconnects right there if the socket isn't open. Previously this
// alarm was created by bridge.js, which owned the connection to the desktop
// app's own local socket — now that bridge.js is gone, nothing created it at
// all, so server-link.js's listener for it never fired and the connection
// simply never came back once the worker went idle. chrome.alarms enforces a
// 1-minute floor on a repeating alarm, so the gap is never more than ~1
// minute of actually being unreachable.
chrome.alarms.create("bidbot-keepalive", { periodInMinutes: 1 });

// bridge-setup.js opens a port of this same name from the side panel, meant
// to hold the worker alive continuously for as long as the panel is open
// (tighter than the alarm's 1-minute floor above). A Port with nobody
// accepting it on this end is dropped by Chrome almost immediately, so
// without this listener that port did nothing — the panel being open never
// actually prevented the idle kill. No message ever flows over it; its mere
// connected state is the whole point.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "bidbot-keepalive") return;
});

// Force Stop needs to cancel a Manual Generate run in flight — a slow
// collector, a stuck ChatGPT tab — which plain Stop can't reach (Stop only
// ever touched the feed tab and the visit queue). Every cancellable call
// goes through trackedSignal() so abortInFlightRequests() below can reach
// all of them at once.
const inFlightRequests = new Set();

function trackedSignal() {
  const controller = new AbortController();
  inFlightRequests.add(controller);
  return { signal: controller.signal, done: () => inFlightRequests.delete(controller) };
}

function abortInFlightRequests() {
  for (const controller of inFlightRequests) controller.abort();
  inFlightRequests.clear();
}

const ORIGINS = ["https://jobright.ai", "https://www.jobright.ai"];
const TARGET = `${ORIGINS[0]}/jobs/recommend`;
const RECOMMEND_PATTERNS = ORIGINS.map((o) => `${o}/jobs/recommend*`);

// The job boards Auto can fetch from, picked in the panel. Each has the page
// a run opens, the tabs that count as that page, and the content script that
// reads it — both scripts answer the same messages, so everything after the
// feed tab is shared.
// `nextPage` boards are read one search page at a time, the pager's Next
// clicked once a page is done (see "the next page" below). A `scrollBatches`
// board is one long list: once a full list is done it is cleared and the
// feed scrolled on for more (see "the next batch").
const SOURCES = {
  jobright: { name: "Jobright", url: TARGET, patterns: RECOMMEND_PATTERNS, script: "content.js", scrollBatches: true },
  dice: {
    name: "Dice",
    searched: true,
    patterns: ["https://www.dice.com/jobs*"],
    script: "content-dice.js",
    searchUrl: (search) => diceSearchUrl(search),
    nextPage: true
  },
  glassdoor: {
    name: "Glassdoor",
    searched: true,
    // glassdoor.com can land a search on a country-TLD site instead
    // (confirmed: Romania's own real search resolves on glassdoor.ca, not
    // glassdoor.com) -- without that domain here too, the page loads but
    // this board's own content script never runs on it, so the search looks
    // like it did nothing.
    patterns: ["https://www.glassdoor.com/Job/*", "https://www.glassdoor.ca/Job/*"],
    script: "content-glassdoor.js",
    searchUrl: (search) => glassdoorSearchUrl(search),
    // Two-pane layout: clicking a card fills the right-hand pane in place, so
    // the job is read there — no tab of its own.
    readsInPane: true,
    // A search shows one list, finished before any "Show more jobs" is pressed.
    nextPage: true
  },
  ziprecruiter: {
    name: "ZipRecruiter",
    searched: true,
    patterns: ["https://www.ziprecruiter.com/jobs-search*"],
    script: "content-ziprecruiter.js",
    searchUrl: (search) => zipRecruiterSearchUrl(search),
    // Two-pane layout: clicking a card updates the right-hand pane in place
    // rather than navigating, so the job is read there — no tab of its own.
    readsInPane: true,
    // Each page's cards are finished before [aria-label="Next page"] is
    // clicked for the next one — see nextPageWhenDone.
    nextPage: true
  },
  // Himalayas' public jobs API: no tab, no page and no browser. Each job comes
  // whole, description included — see readApiPage.
  himalayas: {
    name: "Himalayas",
    searched: true,
    patterns: [],
    searchUrl: (search, page) => himalayasSearchUrl(search, page),
    api: true,
    nextPage: true,
    maxPages: 5 // 20 jobs a page; a term can match thousands
  },
  // No fixed page: the search opened is the one the panel's search form asks
  // for, on that country's Indeed site — see indeedSearchUrl.
  indeed: {
    name: "Indeed",
    searched: true,
    patterns: ["https://*.indeed.com/jobs*"],
    script: "content-indeed.js",
    searchUrl: (search) => indeedSearchUrl(search),
    nextPage: true,
    // Each job is read on the search page, by clicking its card; no tab is
    // ever opened for one — see readInPane.
    readsInPane: true
  },
  // GrabJobs' Romania board. Read like Dice: a search page in a tab, the
  // pager's Next once a page is done, each job's description read on its own
  // page, in a tab of its own — see grabJobsSearchUrl.
  grabjobs: {
    name: "GrabJobs",
    searched: true,
    patterns: ["https://grabjobs.co/romania/jobs*"],
    script: "content-grabjobs.js",
    searchUrl: (search) => grabJobsSearchUrl(search),
    nextPage: true
  },
  // CodeMind Jobs: an account-gated board with no search of its own in the
  // address — every search lives in the page's own client state, never the
  // URL, so searchUrl always answers the same fixed page; content-codemind.js
  // drives the real search form itself, from the search carried in each
  // START_STREAM's own message (see inPageSearch and startOptionsFor).
  // Two-pane, like Indeed/Glassdoor/ZipRecruiter: a card is clicked and its
  // job read beside the list, no tab of its own.
  codemind: {
    name: "CodeMind Jobs",
    searched: true,
    patterns: ["https://jobs.codemind.site/*"],
    script: "content-codemind.js",
    searchUrl: () => "https://jobs.codemind.site/",
    inPageSearch: true,
    readsInPane: true,
    nextPage: true
  },
  // LinkedIn: two-pane, like Indeed/Glassdoor/ZipRecruiter — a card is
  // clicked and its job read beside the list, no tab of its own. Its own
  // real catch is unlike every other board here, though: a card's link never
  // resolves as the job's page, and even the job's own linkedin.com address
  // is never where the job actually lives — content-linkedin.js decodes the
  // real employer-site URL straight out of the "Apply on company website"
  // link's own href; see its header comment.
  linkedin: {
    name: "LinkedIn",
    searched: true,
    patterns: ["https://www.linkedin.com/jobs/search-results/*"],
    script: "content-linkedin.js",
    searchUrl: (search) => linkedinSearchUrl(search),
    readsInPane: true,
    nextPage: true
  }
};

// No list tab to work in: it has closed. An API board never has one.
const feedGone = () => feedTabId === null && !SOURCES[runSource]?.api;

// Every board's list page — Stop and Clear reach whichever one is open.
const FEED_PATTERNS = Object.values(SOURCES).flatMap((s) => s.patterns);

// A job carries the board it came from; Jobright's cards predate the field.
const sourceOf = (job) => SOURCES[job?.source] || SOURCES.jobright;

// The job's own real address, for the two boards whose cards carry no link
// that resolves as one (see content-ziprecruiter.js and content-linkedin.js):
// known only once the job has actually been read.
//   - LinkedIn: never its own linkedin.com address even once read — the real
//     destination content-linkedin.js decodes out of the "Apply on company
//     website" link (detail.applyUrl); detail.url (LinkedIn's own address,
//     for an Easy Apply posting with nothing to decode) is the fallback.
//   - ZipRecruiter: detail.url, the address the browser is left on once the
//     card's description comes up — see readInPane there.
// Every other board's own card link (job.href) is used as-is.
function catchUrlOf(job, detail) {
  if (job.source === "linkedin") return detail?.applyUrl || detail?.url || job.href || "";
  if (job.source === "ziprecruiter") return detail?.url || job.href || "";
  return job.href || detail?.url || "";
}

const feedTabIds = async () =>
  (await chrome.tabs.query({ url: FEED_PATTERNS })).map((t) => t.id).filter((id) => typeof id === "number");
// A run collects at most this many, so the store holds the most recent run.
// Keep in step with MAX_ITEMS in content.js and sidepanel.js.
const MAX_STORED = 30;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// The toolbar button opens the panel directly — there is no popup.
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(enableActionOpensPanel);
chrome.runtime.onStartup.addListener(enableActionOpensPanel);

async function enableActionOpensPanel() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    // Chrome older than the side panel API; nothing to fall back to.
  }
}

// ---------------------------------------------------------------------------
// Storage
//
// JOB_FOUND messages arrive in bursts, and each one is a read-modify-write of
// the same key. Run them through one promise chain so a burst cannot
// interleave two reads and lose jobs.
// ---------------------------------------------------------------------------

let writeQueue = Promise.resolve();
const serialize = (fn) => (writeQueue = writeQueue.then(fn, fn));

async function addJob(job) {
  return serialize(async () => {
    const { jobs = [] } = await chrome.storage.local.get("jobs");
    if (jobs.some((j) => j.key === job.key)) return jobs.length;

    jobs.push(job);
    const trimmed = jobs.slice(-MAX_STORED);
    await chrome.storage.local.set({ jobs: trimmed });
    await setBadge(trimmed.length);
    return trimmed.length;
  });
}

// Merges a detail reading onto an already-stored job. Goes through the same
// queue as addJob so a detail write cannot land between another write's read
// and set.
async function updateJob(key, patch) {
  return serialize(async () => {
    const { jobs = [] } = await chrome.storage.local.get("jobs");
    const i = jobs.findIndex((j) => j.key === key);
    if (i === -1) return;
    jobs[i] = { ...jobs[i], ...patch };
    await chrome.storage.local.set({ jobs });
  });
}

// ---------------------------------------------------------------------------
// Resume styles
//
// Each style is a whole template file. They are interchangeable: every one
// carries the same holes the builder fills — the header (h1.name, .title,
// .contact), #summary, #skills, and a <div class="job"> the builder copies once
// per role — and differs only in how the page looks. Adding a style is a file plus a line here plus an <option> in
// sidepanel.html; no other code changes. Which one a resume uses is each
// profile's own choice — see writerFor.
// ---------------------------------------------------------------------------

const RESUME_STYLES = {
  "DE-1": "resume_temples/resume-template-DE-1.html",
  "SF-1": "resume_temples/resume-template-sf1.html",
  "SF-2": "resume_temples/resume-template-sf2.html",
  "DE-2": "resume_temples/resume-template-de2.html"
};

const DEFAULT_RESUME_STYLE = "DE-1";

// Styles added from the panel are shared by every profile: a name and the
// template's HTML, typed or pasted into any profile's editor — not a file —
// and offered to every profile alike, the same as the built-in
// RESUME_STYLES. An extension cannot write into its own install directory at
// runtime, so the HTML is kept in chrome.storage.local instead, by style
// name: { [name]: { html } }. `profileId` is accepted (and ignored) so every
// caller — one style editor per profile — can keep passing it.
async function getProfileStyles(_profileId) {
  const { customStyles = {} } = await chrome.storage.local.get("customStyles");
  return customStyles;
}

async function setProfileStyles(_profileId, styles) {
  await chrome.storage.local.set({ customStyles: styles });
}

const listCustomStyles = (styles) => Object.keys(styles).map((name) => ({ name }));

// Styles used to belong to the profile they were added under, kept per
// profile id in "profileStyles". They are shared by every profile now, so
// each profile's own list is folded into the one shared "customStyles" list
// — a profile's own name wins over one added earlier under another profile
// — and the per-profile list is then emptied, so this happens once.
async function migrateLegacyStyles(profiles) {
  const { profileStyles } = await chrome.storage.local.get("profileStyles");
  if (!profileStyles || !Object.keys(profileStyles).length) return;
  const { customStyles = {} } = await chrome.storage.local.get("customStyles");
  for (const p of profiles) Object.assign(customStyles, profileStyles[p.id] || {});
  await chrome.storage.local.set({ customStyles, profileStyles: {} });
}

// The holes buildResumeHtml cannot do without, matched the same way — a
// template missing one would build a resume with that part silently left out.
// The header is not required: a style without it keeps its own.
function missingHoles(html) {
  const missing = [];
  if (!/<p[^>]*id="summary"[^>]*>[\s\S]*?<\/p>/.test(html)) missing.push('<p id="summary">');
  if (!/<div[^>]*id="skills"[^>]*>[\s\S]*?<\/div>/.test(html)) missing.push('<div id="skills">');
  // A fresh RegExp: JOB_BLOCK_RE is global, and .test on it would carry
  // lastIndex over from one call to the next.
  if (!new RegExp(JOB_BLOCK_RE.source).test(html)) {
    missing.push('<div class="job"> holding a <ul data-exp="0">');
  }
  return missing;
}

// A name already added by any profile replaces that style — the editor's
// Update — and the replacement is then shared by every profile too.
async function addCustomStyle(profileId, name, html) {
  name = String(name || "").trim().slice(0, 40);
  if (!name) throw new Error("the style needs a name");
  if (Object.hasOwn(RESUME_STYLES, name)) {
    throw new Error(`"${name}" is a built-in style — pick another name`);
  }
  const missing = missingHoles(String(html || ""));
  if (missing.length) throw new Error(`the HTML has no ${missing.join(", ")}`);

  const styles = await getProfileStyles(profileId);
  const replaced = Object.hasOwn(styles, name);
  styles[name] = { html: String(html) };
  await setProfileStyles(profileId, styles);
  return { name, replaced, styles: listCustomStyles(styles) };
}

// A style's template as text, built-in or one added by any profile — what
// the profile's editor starts from when a listed style is copied into it.
async function getStyleHtml(profileId, name) {
  return { name, builtin: Object.hasOwn(RESUME_STYLES, name), html: await loadTemplate(name, profileId) };
}

async function removeCustomStyle(profileId, name) {
  const styles = await getProfileStyles(profileId);
  delete styles[name];
  await setProfileStyles(profileId, styles);

  // Every profile picking it, not just this one — the style is shared by
  // all of them — goes back to the default rather than quietly falling back
  // on every job. Best effort: with the collector unreachable, loadTemplate's
  // own fallback still covers it.
  const list = await listProfiles();
  if (list.ok) {
    for (const profile of list.profiles) {
      if (profile?.resume?.style === name) await updateProfile(profile.id, { resumeStyle: "" });
    }
  }
  return { styles: listCustomStyles(styles) };
}

// ---------------------------------------------------------------------------
// Settings — the OpenAI key and model set under ChatGPT Settings, and the
// country and role picked under Profile.
//
// The prompt, master resume and resume style are not here: each profile has
// its own, kept on its dashboard tab — see Profiles below.
//
// The key lives in chrome.storage.local, which is not encrypted: anyone with
// access to this Chrome profile's directory can read it. That is the same
// exposure as any extension holding a key, but it is worth knowing, and it is
// why the key is never sent anywhere except api.openai.com.
// ---------------------------------------------------------------------------

const SETTINGS_DEFAULTS = {
  apiKey: "",
  model: "gpt-4o-mini",

  // "api" asks OpenAI's Chat Completions endpoint with apiKey/model, as
  // always. "auto" instead drives ChatGPT itself in a browser tab, picking
  // chatgptModel from ChatGPT's own model picker — see "ChatGPT, driven as a
  // tab" below.
  aiMethod: "api",
  // Chat and Work are two different ways to start a new ChatGPT session,
  // each with its own set of models (chatgptModel) to pick from.
  chatgptSession: "chat",
  chatgptModel: "",

  // Which profiles a caught job gets resumes for: every dashboard tab with
  // this Country (C) and this Role. Both are needed — blank picks none.
  country: "",
  role: ""
};

// The prompt a profile is written with until it is given its own. Nothing is
// appended to the prompt at send time, so it has to carry the output format
// itself — otherwise a fresh profile produces answers the builder cannot read.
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

// Stored under "profile", the name this object had when it held a single
// profile's prompt and master resume. A store written then still carries
// those, which migrateLegacySettings hands to the tab they belonged to.
async function getSettings() {
  const { profile } = await chrome.storage.local.get("profile");
  return { ...SETTINGS_DEFAULTS, ...(profile || {}) };
}

async function setSettings(patch) {
  const settings = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ profile: settings });
  return settings;
}

// ---------------------------------------------------------------------------
// Theme — light by default; dark is an explicit choice the panel saves here,
// not a system-preference follow.
// ---------------------------------------------------------------------------

const DEFAULT_THEME = "light";

async function getTheme() {
  const { theme } = await chrome.storage.local.get("theme");
  return theme === "dark" ? "dark" : DEFAULT_THEME;
}

async function setTheme(theme) {
  const next = theme === "dark" ? "dark" : "light";
  await chrome.storage.local.set({ theme: next });
  return next;
}

async function clearJobs() {
  return serialize(async () => {
    await chrome.storage.local.set({ jobs: [] });
    await setBadge(0);
  });
}

async function setBadge(count) {
  await chrome.action.setBadgeText({ text: count ? String(count) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
}

// ---------------------------------------------------------------------------
// Tab handling
// ---------------------------------------------------------------------------

// Arms the listeners *before* reading tab.status, so a tab that finishes
// loading between the two cannot leave us waiting for an event that already
// fired.
function waitForComplete(tabId, timeoutMs = 30000, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };

    // Stop has to interrupt the wait, not merely be noticed after it: a page
    // that never finishes loading would otherwise hold the queue for the full
    // timeout after the user asked it to stop.
    const onAbort = () => finish(new Error(STOPPED));
    if (signal?.aborted) return finish(new Error(STOPPED));
    signal?.addEventListener("abort", onAbort, { once: true });

    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(new Error("the feed tab was closed while loading"));
    };
    const timer = setTimeout(() => finish(new Error("the feed tab timed out loading")), timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === "complete") finish();
      },
      () => finish(new Error("the feed tab no longer exists"))
    );
  });
}

// Reuses an already-open recommend tab; the site is behind a login, so reusing
// it keeps the session warm and avoids tab churn.
//
// The tab is focused rather than opened in the background on purpose: the list
// is virtualized, and a backgrounded tab throttles timers and may not mount
// offscreen rows at all, which would stall the harvest.
// `url` is the search to open where it is not the board's fixed one (Indeed's).
async function openFeedTab(source = SOURCES.jobright, url = source.url) {
  const tabs = await chrome.tabs.query({ url: source.patterns });
  const existing = tabs.find((t) => typeof t.id === "number");

  if (existing) {
    // A Dice, Glassdoor, Indeed or ZipRecruiter tab on some other search is sent to the one asked for.
    const onTarget = source === SOURCES.jobright || existing.url === url;
    await chrome.tabs.update(existing.id, onTarget ? { active: true } : { active: true, url });
    await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    // A same-URL reuse (onTarget) never navigates, so the document — and
    // whatever content script was injected into it at its last real page
    // load — stays exactly as it was. An extension reload does not change
    // that: the running script's own `window.__…Loaded` guard keeps a fresh
    // re-injection from doing anything, so a tab left open across an
    // extension update would silently keep running the old script forever,
    // with no error (it looks fine from inside — just outdated). A reload
    // forces a real navigation, so the current on-disk script always runs;
    // cookies/login survive a reload, so the "keep the session warm" intent
    // above is unaffected.
    if (onTarget) await chrome.tabs.reload(existing.id);
    if (!onTarget || existing.status !== "complete") await waitForComplete(existing.id);
    feedTabId = existing.id;
    return existing.id;
  }

  const tab = await chrome.tabs.create({ url, active: true });
  await waitForComplete(tab.id);
  feedTabId = tab.id;
  return tab.id;
}

// ---------------------------------------------------------------------------
// Reaching the content script
//
// "Could not establish connection. Receiving end does not exist." means no
// content script is listening in that tab. Causes, all of them live here:
//
//   1. The extension was reloaded or updated while the tab was already open —
//      the old script is dead and a new one was never injected.
//   2. The page was reached by SPA navigation. jobright.ai is Next.js, so
//      arriving at /jobs/recommend from another route is a pushState, not a
//      document load, and never triggers injection.
//   3. The document reached "complete" but the script had not registered its
//      listener yet — "complete" and run_at:document_idle are different
//      instants.
//   4. The tab is on www.jobright.ai, outside the match patterns.
//
// (2) and (4) are handled in the manifest, which matches the whole site on
// both hosts. (1) and (3) are handled here: ping first, inject when nothing
// answers, retry while the page settles.
// ---------------------------------------------------------------------------

async function ping(tabId) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return reply?.ok === true;
  } catch {
    return false; // no receiving end (yet)
  }
}

async function ensureContentScript(tabId, { attempts = 5, gapMs = 300, signal, script = "content.js" } = {}) {
  if (await ping(tabId)) return;

  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) throw new Error(STOPPED);
    try {
      // Both content scripts no-op on re-injection, so injecting a tab that
      // already has one costs nothing and cannot double up the stream.
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        files: [script]
      });
    } catch (err) {
      lastError = err; // navigated mid-inject, or not an injectable page
    }

    if (await ping(tabId)) return;
    await sleep(gapMs * (i + 1));
  }

  throw new Error(
    "the job board tab is not responding" +
      (lastError ? ` (injection failed: ${lastError.message})` : "") +
      " — try reloading it"
  );
}

async function tell(tabId, message, script) {
  await ensureContentScript(tabId, { script });
  return chrome.tabs.sendMessage(tabId, message);
}

// ---------------------------------------------------------------------------
// Waiting for a person: the human check
//
// Indeed sits behind Cloudflare, which sometimes shows a check — "Just a
// moment...", "Additional Verification Required", "Verify you are human" — in
// place of the page asked for. Only a person can pass it. A content script
// that finds one says so (`blocked` on its replies), and the run pauses
// there: the tab is brought to the front, the panel says what is needed, and
// the tab is looked at every few seconds. Once the page behind the check is
// showing, the run carries on from where it paused — the search page is
// streamed, the job page is read. Stop ends the wait, as it ends everything.
// ---------------------------------------------------------------------------

const VERIFY_POLL_MS = 2000;

// The check being waited on, for the panel: { tabId, page: "search" | "job",
// title, since }, or null.
let verifyPause = null;

function setVerifyPause(pause) {
  verifyPause = pause;
  broadcast({ type: "VERIFY_STATUS", pause });
}

async function focusTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (tab) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}

// Whether the tab still shows the check. Passing it usually loads a new
// document, so a tab mid-load, or one whose fresh script has not answered
// yet, is neither — null — and is simply asked again next time.
async function stillBlocked(tabId, script) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status !== "complete") return null;
    await ensureContentScript(tabId, { script, attempts: 2 });
    const reply = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return reply?.ok ? reply.blocked === true : null;
  } catch {
    return null;
  }
}

async function waitForHumanCheck(tabId, script, signal, page, title = null) {
  setVerifyPause({ tabId, page, title, since: Date.now() });
  holdAwake();
  await focusTab(tabId);
  try {
    while (!signal?.aborted) {
      await sleep(VERIFY_POLL_MS);
      if (signal?.aborted) break;
      if (!(await chrome.tabs.get(tabId).catch(() => null))) {
        throw new Error("the tab was closed before the human check was passed");
      }
      if ((await stillBlocked(tabId, script)) === false) return;
    }
    throw new Error(STOPPED);
  } finally {
    setVerifyPause(null);
    releaseAwake();
  }
}

// A list tab that could not be carried on with — closed during a check, say —
// told to the panel in the status line, where the feed's own news goes.
function reportFeedError(err) {
  broadcast({ type: "FEED_STATUS", status: { streaming: false, error: err?.message || String(err) } });
}

// START_STREAM on a board's list tab, waiting out any human check in front of
// it first.
async function streamFeed(tabId, source, options, signal) {
  let reply = await tell(tabId, { type: "START_STREAM", options }, source.script);
  while (reply?.blocked) {
    await waitForHumanCheck(tabId, source.script, signal, "search");
    reply = await tell(tabId, { type: "START_STREAM", options }, source.script);
  }
  tellFeed({ type: "ACCEPTED", count: acceptedCount });
  return reply;
}

// ---------------------------------------------------------------------------
// The detail pass
//
// Each caught card's URL is opened in its own tab, switched to, read, and
// closed. Focusing the tab also makes the read more reliable: a backgrounded
// tab can defer rendering, so a detail page that is never shown may not paint
// the block we are waiting for.
//
// The cost is that the browser visibly walks through jobs while the queue
// drains. Set FOCUS_DETAIL_TABS to false to go back to reading them out of
// sight.
//
// One at a time, with a gap between visits. This is someone's site being
// opened once per job, and a burst of parallel tabs would be both rude and
// slower in practice.
// ---------------------------------------------------------------------------

const FOCUS_DETAIL_TABS = true;

// Marker for "the user pressed Stop", so an interrupted job is reported as
// stopped rather than as a failure the user has to worry about.
const STOPPED = "stopped by user";
const wasStopped = (err) => (err?.message || String(err)) === STOPPED;

const DETAIL_GAP_MS = 700;
const DETAIL_LOAD_TIMEOUT = 25000;

// The POST happens here rather than in the content script on purpose. A
// content script's fetch runs against the page's own origin, so posting to
// localhost from jobright.ai would be a cross-origin request needing CORS
// headers on your server. The service worker fetches as the extension, and a
// host permission covers it with no CORS involvement.
//
// Note the manifest grants "http://localhost/*", not ".../localhost:4500/*" —
// Chrome match patterns cannot carry a port, and the portless form covers
// every port on that host.
//
// The backend's own URL -- the same "Backend URL" field server-link.js's
// socket connects to (chrome.storage.local's serverLinkUrl, set from the
// side panel's Connector bar), so these plain REST calls follow wherever
// that's pointed (the collector's own machine, or a tunnel URL, once
// deployed) instead of a value hand-edited into this file. Defaults to the
// collector's own machine until a Backend URL is set.
let apiBase = "http://localhost:4500";
chrome.storage.local.get("serverLinkUrl").then(({ serverLinkUrl }) => {
  if (serverLinkUrl) apiBase = serverLinkUrl.replace(/\/+$/, "");
});
// Optional: the CDP-sandbox engine's chrome.* shim (desktop-app/src/chrome-api.js,
// used by this app's non-extension profiles) does not implement
// storage.onChanged -- there, apiBase just stays at whatever the one-time
// get() above read. A real installed extension always has it.
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && "serverLinkUrl" in changes) {
    apiBase = (changes.serverLinkUrl.newValue || "http://localhost:4500").replace(/\/+$/, "");
  }
});
// Set once the collector has its own API_KEY -- every request below is
// refused with 401 otherwise.
const API_KEY = "ebd0ddee62067222c8fd0b8159248c11b5cef60624e25acd";
const COLLECTOR_HEADERS = API_KEY ? { "x-api-key": API_KEY } : {};
const checkEndpoint = () => `${apiBase}/get-item`;
const saveEndpoint = () => `${apiBase}/save-data`;
const usersEndpoint = () => `${apiBase}/api/users`;
const SAVE_TIMEOUT_MS = 10000;

const queue = [];
const queued = new Set(); // keys ever enqueued, so a re-scan cannot double-visit
let draining = false;
// Search first, build after: the jobs caught wait in `queue` while the board
// is searched, and only once the search for this batch is over — the list is
// full, or the board has nothing more — are their resumes built, one after
// the other (see buildNow). Then the list is cleared and the next search
// begins.
let building = false;
let visitEnabled = true;
let saveEnabled = true;
let visitedCount = 0;
let savedCount = 0;
let skippedCount = 0; // already in the collector, so never sent
let generatedCount = 0;
let feedTabId = null; // the recommendations tab, used as the detail tabs' opener

// One controller per run. Stop aborts it, which unblocks every await in the
// queue at once — the page load being waited on, the scrape reply, and the
// POST — instead of letting the current job run to completion first.
let runAbort = null;
const runSignal = () => runAbort?.signal;

function beginRun() {
  runAbort?.abort();
  runAbort = new AbortController();
}

function abortRun() {
  runAbort?.abort();
  runAbort = null;
}

// Keeping the worker alive
//
// Chrome stops an idle extension service worker after 30s, and a pending
// fetch() does not count as activity. Generation routinely takes longer than
// that, so without this the worker was killed mid-answer: the job stayed in
// the list, the resume never arrived, no error was ever reported, and the
// in-memory queue went with it. Any extension API call resets the idle timer,
// so a cheap one is made on an interval for as long as something long-running
// holds the worker. Counted, so the queue and a manual Generate can overlap.
const KEEPALIVE_MS = 20000;
let keepAliveHolds = 0;
let keepAliveTimer = null;

function holdAwake() {
  if (keepAliveHolds++ > 0) return;
  keepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo().catch(() => {});
    } catch {
      // Not available (e.g. a test harness) — nothing to keep alive there.
    }
  }, KEEPALIVE_MS);
}

function releaseAwake() {
  if (--keepAliveHolds > 0) return;
  keepAliveHolds = 0;
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

// ---------------------------------------------------------------------------
// Stage one: the duplicate filter
//
// Every card the feed finds is a candidate. The collector is asked about it
// before anything else happens, and only a job it does not already have is
// stored, shown in the list, and passed to the work queue below. A job the
// collector has is dropped outright — never stored, never listed, never
// opened.
//
// This is its own queue rather than a step inside drain(), because the two run
// at completely different speeds. A /get-item call is a localhost round trip;
// a visit is a page load plus a generation. Tying the list to the slow queue
// would fill it one row every half-minute instead of as fast as the feed finds
// cards.
// ---------------------------------------------------------------------------

const checkQueue = [];
const checked = new Set(); // candidates ever filtered, so a re-scan cannot re-ask
let checking = false;
let acceptedCount = 0;

function enqueueCheck(job) {
  if (!job?.key || checked.has(job.key)) return;
  checked.add(job.key);
  checkQueue.push(job);
  drainChecks();
}

async function drainChecks() {
  if (checking) return;
  checking = true;

  try {
    while (checkQueue.length) {
      const signal = runSignal();
      if (signal?.aborted) break;

      // The list is full. Every board goes on in batches: the candidates
      // still waiting are held for the next batch, which checks them first —
      // they are marked seen already, so dropping them would lose them for
      // good.
      if (acceptedCount >= MAX_STORED) break; // searched enough: built below

      const job = checkQueue.shift();

      // Asked once per profile picked in Settings: a job is new while any of
      // them does not have it yet. Only meaningful while saving is on: with it
      // off the collector holds nothing, so every candidate is new. Profiles
      // that cannot be read are no reason to drop a job — it goes ahead, and
      // the queue reports the same failure on its row.
      const selection = captureMode ? { ok: true, profiles: [] } : await selectedProfiles();
      const check = captureMode
        ? { ok: true, pending: null, existing: [] }
        : !selection.ok
        ? { ok: false, pending: null, existing: [], error: selection.error }
        : saveEnabled
          ? await checkExisting(job, signal, selection.profiles)
          : { ok: true, pending: selection.profiles, existing: [] };

      if (check.stopped) {
        checked.delete(job.key);
        checkQueue.unshift(job);
        break;
      }

      if (check.pending && !check.pending.length) {
        skippedCount++;
        queueStatus();
        continue; // every profile has it: not stored, not shown, not opened
      }

      acceptedCount++;
      await addJob(job);
      broadcast({ type: "JOB_ADDED", job });

      // Which profiles it is built for rides along to the queue, with the ones
      // that already have it and a check that failed, so the panel can say so.
      enqueue({
        ...job,
        ...(check.pending && { profileIds: check.pending.map((p) => p.id) }),
        ...(check.existing.length && { existingOn: check.existing }),
        ...(check.error && { checkError: check.error })
      });
      tellFeed({ type: "ACCEPTED", count: acceptedCount });
    }
  } finally {
    checking = false;
    if (acceptedCount >= MAX_STORED) buildNow();
    queueStatus();
    // A page whose cards were all already in the collector queues nothing,
    // so drain() never runs for it — this is where that page is finished.
    nextPageWhenDone();
    nextBatchWhenDone();
    nextTermWhenDone();
  }
}

// ---------------------------------------------------------------------------
// Dice and Indeed: the next page, once this one is done
//
// On a nextPage board a run works one search page at a time. When every card found on the
// page has been through the filter and every job it let through has had its
// resume built and sent, the page's "Next" is clicked and the new page is
// read like the first. It ends at the last page (no Next, or a disabled one),
// at MAX_STORED new jobs, at MAX_PAGES, or on Stop.
//
// Called whenever either queue empties; it does nothing unless both are empty
// at once, so a lull between two checks does not turn the page early.
// ---------------------------------------------------------------------------

const MAX_PAGES = 100;
// Cards can still be arriving from the page when the queues first empty; this
// gives them a moment to land before the page is called finished.
const PAGE_SETTLE_MS = 1500;
const PAGE_CHANGE_TIMEOUT = 20000;

let runSource = null; // the board the current run was started on
let pagesTurned = 0;
let paging = false;

const pipelineIdle = () => !checking && !checkQueue.length && !draining && !queue.length;
// The search has nothing in hand: every card found so far has been checked,
// and no build is on. The jobs caught may still be waiting for theirs.
const searchIdle = () => !checking && !checkQueue.length && !draining && !building;

// The search for this batch is over: the jobs it caught are built now, one
// after the other. More caught meanwhile (the last checks) join the build.
function buildNow() {
  if (building || !visitEnabled || !queue.length) return;
  building = true;
  broadcast({ type: "BUILD_STARTED", count: queue.length });
  drain();
}

async function nextPageWhenDone() {
  // A run paused on a human check moves on once it is passed, not before.
  // Not while the tab is being sent to the next term's search: the page it
  // is leaving is not the one to judge.
  if (!SOURCES[runSource]?.nextPage || paging || switchingTerm || verifyPause || !searchIdle()) return;
  paging = true;

  let turned = false;
  try {
    await sleep(PAGE_SETTLE_MS);
    const signal = runSignal();
    // Stopped, still busy after all, or full: not this time. A job still in
    // flight calls back here when it finishes; a full list is built and then
    // the batch step's to clear (nextBatchWhenDone).
    if (!signal || signal.aborted || !visitEnabled || switchingTerm || !searchIdle()) return;
    if (feedGone() || acceptedCount >= MAX_STORED) return;
    // A board that reads each job beside its list (Indeed, ZipRecruiter) can
    // only read it while its page is showing: that page's jobs are built
    // before the next page is searched.
    // Every card the page has found must have reached the worker first: a
    // card's JOB_FOUND can trail the page's own replies (the desktop app
    // relays them by polling). Cards still arriving are checked, and their
    // checks call back here.
    await pageCardsArrived(signal);
    if (signal.aborted || !searchIdle()) return;
    if (SOURCES[runSource].readsInPane && queue.length) return buildNow();
    if (SOURCES[runSource].api) {
      if (!apiMore) return endTerm();
      await readApiPage(SOURCES[runSource], signal);
    } else {
      if (pagesTurned >= MAX_PAGES) return endTerm();

      const reply = await chrome.tabs
        .sendMessage(feedTabId, { type: "NEXT_PAGE" })
        .catch(() => null);
      if (!reply?.clicked) return endTerm(); // the last page, or the tab is gone

      pagesTurned++;
      await waitForPageChange(feedTabId, reply.url, signal);
      if (signal.aborted) return;

      // Either a new document (the script is re-injected and starts fresh) or
      // the same one re-rendered (its dedupe keeps what was already seen) — or
      // a human check, waited out first.
      await streamFeed(feedTabId, SOURCES[runSource], {}, signal);
    }
    turned = true;
  } catch (err) {
    if (!wasStopped(err)) {
      console.warn("[jobright] could not open the next page:", err?.message || err);
      reportFeedError(err);
    }
  } finally {
    paging = false;
  }

  // Looked at again once the new page has had time to queue its cards: a page
  // whose cards were all seen before sends no JOB_FOUND, so nothing else would
  // move the run on from it. A page with work in it is simply still busy then,
  // and its own queues call back here when they empty.
  if (turned) nextPageWhenDone();
}

// Waits, up to PAGE_ARRIVAL_MS, until every card the list page says it has
// found has been handed to the duplicate check.
const PAGE_ARRIVAL_MS = 10000;
async function pageCardsArrived(signal) {
  if (feedTabId === null) return true; // an API board: its jobs arrive here at once
  const deadline = Date.now() + PAGE_ARRIVAL_MS;
  while (Date.now() < deadline && !signal?.aborted) {
    const ping = await chrome.tabs.sendMessage(feedTabId, { type: "PING" }).catch(() => null);
    if (!Array.isArray(ping?.keys) || ping.keys.every((key) => checked.has(key))) return true;
    await sleep(300);
  }
  return false;
}

// This term's search has no more to give: what it caught is built, and the
// next term is looked at after — nextTermWhenDone waits a moment first.
function endTerm() {
  if (termOver === "reported") return; // the run's last term, already over
  termOver = true;
  if (queue.length) buildNow();
  else nextTermWhenDone();
}

// Resolves once the click has taken the tab somewhere and the page is loaded:
// the URL has moved on (Dice puts ?page= in it, Indeed &start=) and the tab
// reports complete.
// A Next that re-renders in place without touching the URL simply runs out
// the clock, and the page is read as it is by then.
async function waitForPageChange(tabId, fromUrl, signal) {
  const deadline = Date.now() + PAGE_CHANGE_TIMEOUT;
  while (Date.now() < deadline && !signal?.aborted) {
    await sleep(300);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("the job board tab was closed");
    if (tab.url !== fromUrl && tab.status === "complete") break;
  }
  // The job list is rendered after the document loads.
  await sleep(PAGE_SETTLE_MS);
}

// ---------------------------------------------------------------------------
// Jobright: the next batch, once this one is done
//
// Jobright's feed is one long list scrolled for more, with no pages. A run
// takes MAX_STORED new jobs at a time. Once the list is full and every one
// of them has had its resume built and sent, the list is cleared — in
// storage, the badge and the panel — and the feed tab scrolls on from where
// it stopped for the next MAX_STORED. What has been seen stays seen, so no
// job comes round twice; candidates that arrived after the list filled are
// checked first. It ends when the feed runs out (a batch that never fills),
// or on Stop. The jobs themselves are in the collector by then; only the
// panel's list is cleared.
//
// Called whenever either queue empties, like nextPageWhenDone.
// ---------------------------------------------------------------------------

let batchesDone = 0;
let batching = false;

// The batch's own work is done: nothing being checked or worked on. Unlike
// pipelineIdle, candidates held over for the next batch do not count.
const batchDone = () => !checking && !draining && !queue.length;

// What the feed tab last said about its scrolling: whether it is scrolling
// now, why its last pass ended, and how many cards it had seen by then.
// Kept from its FEED_STATUS messages.
let feedScroll = { harvesting: false, endReason: null, total: 0 };
// Scroll-ons in a row that turned up no card the feed had not seen.
let dryScrolls = 0;
let lastScrollTotal = -1;
const MAX_DRY_SCROLLS = 2;

function resetFeedScroll() {
  feedScroll = { harvesting: false, endReason: null, total: 0 };
  dryScrolls = 0;
  lastScrollTotal = -1;
}

function noteFeedStatus(status, tabId) {
  if (tabId !== feedTabId || !status) return;
  feedScroll = {
    harvesting: !!status.harvesting,
    endReason: status.harvestComplete ? status.endReason || feedScroll.endReason : feedScroll.endReason,
    total: typeof status.total === "number" ? status.total : feedScroll.total
  };
  // A pass that ends while everything caught is already done is the moment
  // to look again; one that ends with work still going is looked at when the
  // work is done.
  if (status.harvestComplete) nextBatchWhenDone();
  // Jobright's feed has run out: the search is over, and what it caught is built.
  if (status.harvestComplete && status.endReason === "bottom") buildNow();
  const source = SOURCES[runSource];
  // A list read to its end, unless it stopped at a full list, which the batch
  // step goes on from.
  if (status.harvestComplete && !status.atLimit && source && !source.nextPage && !source.scrollBatches && !termOver) {
    endTerm();
  }
}

// What a board does for more once its full list has been cleared.
const NEXT_STEP = { scroll: "scrolling for more", page: "on to the next page", more: "loading more" };

async function nextBatchWhenDone() {
  const source = SOURCES[runSource];
  if (!source || batching) return;
  // Not full yet: Jobright's search scrolls on for more before anything is built.
  if (acceptedCount < MAX_STORED) return source.scrollBatches && searchIdle() ? scrollMoreWhenDone() : undefined;
  if (!batchDone()) return;
  batching = true;
  try {
    // A job still arriving, or a queue about to pick one up, is not done.
    await sleep(PAGE_SETTLE_MS);
    const signal = runSignal();
    if (!signal || signal.aborted || !visitEnabled || acceptedCount < MAX_STORED || !batchDone()) return;
    if (feedGone()) return;

    batchesDone++;
    acceptedCount = 0;
    await clearJobs();
    const next = source.scrollBatches ? "scroll" : source.nextPage ? "page" : "more";
    broadcast({
      type: "BATCH_CLEARED", batch: batchesDone, done: MAX_STORED, size: MAX_STORED,
      board: source.name, next: NEXT_STEP[next]
    });

    // The held-over candidates first, then more from the board: Jobright
    // scrolls on, a paged board turns its page once this one's cards are all
    // through (nextPageWhenDone, called as the checks finish).
    tellFeed({ type: "ACCEPTED", count: 0 });
    drainChecks();
    if (next === "scroll") await tell(feedTabId, { type: "NEXT_BATCH" }, source.script);
    else if (next === "more") await streamFeed(feedTabId, source, runOptions, signal);
  } catch (err) {
    console.warn("[jobright] could not start the next batch:", err?.message || err);
    reportFeedError(err);
  } finally {
    batching = false;
  }
}

// The list is not full, but every job caught so far has been checked and has
// had its resume built and sent — and the feed's last scroll pass stopped
// short of the list's end (its scroll budget, or the bound on cards seen
// per pass). Those jobs are finished, so the list is cleared of them — in
// storage, the badge and the panel, as a full batch is — and the feed
// scrolls on from where it stopped to catch more. A pass that caught nothing
// has nothing to clear and just scrolls on. This goes on until the feed
// genuinely ends (the last list is kept then, to be looked at), or
// MAX_DRY_SCROLLS passes in a row turn up nothing new.
async function scrollMoreWhenDone() {
  const reason = feedScroll.endReason;
  // "bottom" is looked past too: a feed that loads more at its end can seem
  // to have ended. MAX_DRY_SCROLLS passes in a row with nothing new end it.
  if (feedScroll.harvesting || !reason || reason === "stopped") return;
  if (checkQueue.length || feedTabId === null) return;
  batching = true;
  try {
    await sleep(PAGE_SETTLE_MS);
    const signal = runSignal();
    if (!signal || signal.aborted || !searchIdle() || feedScroll.harvesting) return;
    if (acceptedCount >= MAX_STORED) return; // filled meanwhile: the batch step's turn

    dryScrolls = feedScroll.total === lastScrollTotal ? dryScrolls + 1 : 0;
    lastScrollTotal = feedScroll.total;
    if (dryScrolls >= MAX_DRY_SCROLLS) {
      broadcast({ type: "FEED_DONE", reason: "no more new cards below" });
      buildNow(); // the search is over: what it caught is built
      return;
    }

    feedScroll = { ...feedScroll, harvesting: true, endReason: null };
    let reply;
    // Jobs caught and still waiting to be built: the search goes on, and the
    // list keeps them. Jobs built already: the list is cleared of them first.
    if (acceptedCount > 0 && !queue.length) {
      const done = acceptedCount;
      batchesDone++;
      acceptedCount = 0;
      await clearJobs();
      broadcast({ type: "BATCH_CLEARED", batch: batchesDone, done, size: MAX_STORED });
      tellFeed({ type: "ACCEPTED", count: 0 });
      // NEXT_BATCH: the feed's own count starts again too, and it scrolls on.
      reply = await tell(feedTabId, { type: "NEXT_BATCH" }, SOURCES[runSource].script);
    } else {
      broadcast({ type: "SCROLLING_MORE", accepted: 0, size: MAX_STORED });
      reply = await tell(feedTabId, { type: "SCROLL_MORE" }, SOURCES[runSource].script);
    }
    if (!reply?.ok && !reply?.harvesting) feedScroll = { ...feedScroll, harvesting: false, endReason: "stopped" };
  } catch (err) {
    console.warn("[jobright] could not scroll on for more:", err?.message || err);
  } finally {
    batching = false;
  }
}
// ---------------------------------------------------------------------------
// Indeed: the search a run opens
//
// Indeed is read like Dice — a search page in a tab, content-indeed.js on it,
// the pager's Next once a page is done — with each job's description read by
// clicking its card on that page. The search is not fixed, though: the
// panel's search form says what to look for, and Start opens that search on
// the picked country's Indeed site.
// ---------------------------------------------------------------------------

// Each country's own Indeed site, by the ISO code the panel's Country sends —
// keep in step with #searchCountry in sidepanel.html.
const INDEED_COUNTRIES = {
  US: "www", GB: "uk", CA: "ca", AU: "au", IN: "in", DE: "de", FR: "fr", IE: "ie", NL: "nl",
  ES: "es", IT: "it", PL: "pl", SE: "se", CH: "ch", BE: "be", AT: "at", PT: "pt", SG: "sg",
  JP: "jp", PH: "ph", AE: "ae", ZA: "za", NZ: "nz", BR: "br", MX: "mx"
};

// The panel's Job type values are Indeed's own (jt(fulltime) and so on).
const INDEED_JOB_TYPES = new Set(["fulltime", "parttime", "contract", "internship"]);
// Indeed's attribute key for remote jobs.
const INDEED_REMOTE = "DSQF7";

// What the panel asked to search for, with anything unusable dropped. Shared
// by every searched board (Dice/Glassdoor/ZipRecruiter/Himalayas/Indeed), not
// just Indeed, despite the name -- country used to be clamped against
// INDEED_COUNTRIES here regardless of which board was actually running, so
// picking Romania (an INDEED_COUNTRIES entry Indeed itself doesn't have) for
// a Glassdoor search was silently rewritten to "US" before glassdoorSearchUrl
// ever saw it: "set to Romania in the bot app, but the filter wasn't
// applied." Each board's own searchUrl already validates/falls back on its
// own supported list (indeedSearchUrl's below included) -- this only needs
// to keep the value a short, safe token.
function indeedSearchOf(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  return {
    role: String(s.role || "").trim().slice(0, 200),
    country: String(s.country || "US").trim().slice(0, 10).toUpperCase() || "US",
    location: String(s.location || "").trim().slice(0, 200),
    jobType: INDEED_JOB_TYPES.has(s.jobType) ? s.jobType : "",
    postedDays: Math.max(0, Math.min(30, Math.floor(Number(s.postedDays) || 0))),
    remote: !!s.remote
  };
}

// The search as Indeed's own filters write it, newest first:
//   /jobs?q=data+engineer&l=Austin%2C+TX&fromage=7&sc=0kf%3Aattr%28DSQF7%29jt%28fulltime%29%3B&sort=date
// q and l are what Indeed's own two search boxes send — "What" (the role) and
// "Where" (a city, state, zip code or "remote"; blank for the whole country) —
// so this is the same search as typing into them and pressing Find jobs. fromage
// the days since posting, and sc the remote and job-type filters together.
function indeedSearchUrl(search) {
  const sub = INDEED_COUNTRIES[search.country] || INDEED_COUNTRIES.US;
  const url = new URL(`https://${sub}.indeed.com/jobs`);
  url.searchParams.set("q", search.role);
  if (search.location) url.searchParams.set("l", search.location);
  if (search.postedDays) url.searchParams.set("fromage", String(search.postedDays));
  const filters = (search.remote ? `attr(${INDEED_REMOTE})` : "") + (search.jobType ? `jt(${search.jobType})` : "");
  if (filters) url.searchParams.set("sc", `0kf:${filters};`);
  url.searchParams.set("sort", "date");
  return url.href;
}

// LinkedIn's own display names for the countries every other board's
// searchUrl already covers — just the text its own location box accepts.
const LINKEDIN_COUNTRIES = {
  US: "United States", GB: "United Kingdom", CA: "Canada", AU: "Australia", IN: "India",
  DE: "Germany", FR: "France", IE: "Ireland", NL: "Netherlands", ES: "Spain", IT: "Italy",
  PL: "Poland", SE: "Sweden", CH: "Switzerland", BE: "Belgium", AT: "Austria", PT: "Portugal",
  SG: "Singapore", JP: "Japan", PH: "Philippines", AE: "United Arab Emirates", ZA: "South Africa",
  NZ: "New Zealand", BR: "Brazil", MX: "Mexico", RO: "Romania"
};

// LinkedIn's own search address, as its keyword box and location box write
// it. Confirmed live, same gap found on Glassdoor: a plain, unquoted keyword
// matches far too loosely, so the role is quoted the way LinkedIn's own box
// writes a quoted term. Also confirmed live: with Remote checked and a whole
// country (not a city) as the location, LinkedIn folds "remote" into the
// keyword text itself rather than its separate Workplace type / f_WT facet —
// checking that filter on a Romania search left the box reading
// `"data engineer" remote` and the URL carrying no f_WT param at all, so that
// facet is not used here either.
function linkedinSearchUrl(search) {
  const url = new URL("https://www.linkedin.com/jobs/search-results/");
  const role = `"${search.role}"`;
  url.searchParams.set("keywords", search.remote ? `${role} remote` : role);
  url.searchParams.set("location", search.location || LINKEDIN_COUNTRIES[search.country] || LINKEDIN_COUNTRIES.US);
  if (search.postedDays) url.searchParams.set("f_TPR", `r${search.postedDays * 86400}`);
  return url.href;
}

// ---------------------------------------------------------------------------
// Search terms, on every board that can be searched
//
// What is searched for is the user's, set in the panel's Search Settings: the
// bot has no search of its own, so these boards need at least one term.
// Several, separated by ";" or new lines, are searched in turn, one after the
// other, on the same tab (see nextTermWhenDone).
// ---------------------------------------------------------------------------

const MAX_TERMS = 20;

function searchTerms(search) {
  const seen = new Set();
  return String(search?.role || "")
    .split(/[;\n]+/)
    .map((t) => t.trim().slice(0, 200))
    .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, MAX_TERMS);
}

// Dice's own search page, as its search box and filters write it.
const DICE_JOB_TYPES = { fulltime: "FULLTIME", parttime: "PARTTIME", contract: "CONTRACTS" };
const DICE_POSTED = { 1: "ONE", 3: "THREE", 7: "SEVEN" };
function diceSearchUrl(search) {
  const url = new URL("https://www.dice.com/jobs");
  url.searchParams.set("q", search.role);
  url.searchParams.set("countryCode", "US");
  url.searchParams.set("location", search.location || "United States");
  if (DICE_JOB_TYPES[search.jobType]) url.searchParams.set("filters.employmentType", DICE_JOB_TYPES[search.jobType]);
  const posted = DICE_POSTED[search.postedDays] || (search.postedDays ? "SEVEN" : "");
  if (posted) url.searchParams.set("filters.postedDate", posted);
  if (search.remote) url.searchParams.set("filters.workplaceTypes", "Remote");
  return url.href;
}

// ZipRecruiter's search page, as its search box and refine filters write it.
const ZIP_JOB_TYPES = { fulltime: "full_time", parttime: "part_time", contract: "contract", internship: "internship" };
function zipRecruiterSearchUrl(search) {
  const url = new URL("https://www.ziprecruiter.com/jobs-search");
  url.searchParams.set("search", search.role);
  url.searchParams.set("location", search.location || "United States");
  if (search.postedDays) url.searchParams.set("days", String(search.postedDays));
  if (ZIP_JOB_TYPES[search.jobType]) url.searchParams.set("refine_by_employment", `employment_type:${ZIP_JOB_TYPES[search.jobType]}`);
  if (search.remote) url.searchParams.set("refine_by_location_type", "only_remote");
  return url.href;
}

// Glassdoor's own search address, picked by the panel's Country — keep in
// step with #searchCountry in sidepanel.html. Its jobs.htm form forwards here
// too, but loses the filters on the way. The numbers are where the location
// and the keyword sit in the path. A city would need Glassdoor's own location
// id for it, which this doesn't have, so the panel's Where still isn't used —
// only Country narrows it, to that whole country's postings.
const GLASSDOOR_COUNTRIES = {
  US: "united-states", GB: "united-kingdom", CA: "canada", AU: "australia", IN: "india",
  DE: "germany", FR: "france", IE: "ireland", NL: "netherlands", ES: "spain", IT: "italy",
  PL: "poland", SE: "sweden", CH: "switzerland", BE: "belgium", AT: "austria", PT: "portugal",
  SG: "singapore", JP: "japan", PH: "philippines", AE: "united-arab-emirates", ZA: "south-africa",
  NZ: "new-zealand", BR: "brazil", MX: "mexico"
};
// Glassdoor resolves these not by a plain path slug (the IL segment above)
// but by a numeric location id, carried both inline (_IN{id}) and as its own
// locId/locT query params -- confirmed against a real glassdoor.ca search
// for Romania (locId=203, locT=N; "N" is Glassdoor's own type code for a
// nation/country-level location, as opposed to a city or state). Without an
// entry here, search.country silently fell back to GLASSDOOR_COUNTRIES.US
// below -- a Romania search ran as a US search with nothing to say so.
const GLASSDOOR_COUNTRY_IDS = {
  RO: { slug: "romania", locId: 203, locT: "N" }
};
const glassdoorSlug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function glassdoorSearchUrl(search) {
  const byId = GLASSDOOR_COUNTRY_IDS[search.country];
  let url;
  if (byId) {
    // Confirmed live against glassdoor.com, twice over:
    //  1. remoteWorkType=1 returns 0 results no matter the role for a byId
    //     (locId/locT) country search -- it silently doesn't combine with
    //     IN{locId}-style location search the way it does with a plain
    //     location slug.
    //  2. Folding "remote" into the keyword as one plain phrase ("remote
    //     data engineer") avoids that zero, but matches far too loosely --
    //     257 results for Romania, many not data-engineer roles at all
    //     (Data Scientist, Java Backend Engineer...). Glassdoor's own
    //     quoted, comma-separated multi-term syntax -- what the location
    //     bar itself writes as "remote", "data engineer" -- is what
    //     actually narrows it down (27 results, all genuinely matching):
    //     each term quoted and slugified on its own, joined by %2C- (a
    //     literal ,- between the closing and opening quote marks).
    const terms = (search.remote ? ["remote", search.role] : [search.role]).map(glassdoorSlug).filter(Boolean);
    const keyword = terms.length > 1 ? terms.map((t) => `%22${t}%22`).join("%2C-") : terms[0];
    // Decoded character length of that keyword segment -- the KO range
    // Glassdoor's own URL expects is in characters, not percent-encoding.
    const keywordLen =
      terms.length > 1 ? terms.reduce((n, t) => n + t.length + 2, 0) + (terms.length - 1) * 2 : terms[0].length;
    const start = byId.slug.length + 1;
    url = new URL(
      `https://www.glassdoor.com/Job/${byId.slug}-${keyword}-jobs-SRCH_IL.0,${byId.slug.length}_IN${byId.locId}_KO${start},${start + keywordLen}.htm`
    );
    url.searchParams.set("locId", String(byId.locId));
    url.searchParams.set("locT", byId.locT);
  } else {
    const keyword = glassdoorSlug(search.role);
    const location = GLASSDOOR_COUNTRIES[search.country] || GLASSDOOR_COUNTRIES.US;
    const start = location.length + 1;
    url = new URL(
      `https://www.glassdoor.com/Job/${location}-${keyword}-jobs-SRCH_IL.0,${location.length}_KO${start},${start + keyword.length}.htm`
    );
  }
  if (search.postedDays) url.searchParams.set("fromAge", String(search.postedDays));
  if (search.remote && !byId) url.searchParams.set("remoteWorkType", "1");
  return url.href;
}

// GrabJobs' own search address, as its search box and Remote filter write it:
//   /romania/jobs?q=data+engineer&a=Bucuresti&tag=remote_job--
// q and a are the board's own two search boxes, "What" and "Where" — a plain
// city name, no geocoding needed (confirmed against the live site). GrabJobs
// has no country picker in the panel: every search stays on its Romania
// board, the one this was built for. Its Job Type and Posted filters are
// applied client-side, with no matching URL params, so they are not sent —
// the panel's Job Type and Posted pickers have no effect on this board.
function grabJobsSearchUrl(search) {
  const url = new URL("https://grabjobs.co/romania/jobs");
  url.searchParams.set("q", search.role);
  if (search.location) url.searchParams.set("a", search.location);
  if (search.remote) url.searchParams.set("tag", "remote_job--");
  return url.href;
}

// Himalayas' search, as its API documents it. Every job there is remote, so
// Remote says nothing, and it searches by country rather than by place. It
// has no Posted filter: readApiPage goes by each job's own date.
const HIMALAYAS_API = "https://himalayas.app/jobs/api/search";
const HIMALAYAS_JOB_TYPES = { fulltime: "Full Time", parttime: "Part Time", contract: "Contractor", internship: "Intern" };
function himalayasSearchUrl(search, page = 1) {
  const url = new URL(HIMALAYAS_API);
  url.searchParams.set("q", search.role);
  url.searchParams.set("country", search.country || "US");
  if (HIMALAYAS_JOB_TYPES[search.jobType]) url.searchParams.set("employment_type", HIMALAYAS_JOB_TYPES[search.jobType]);
  if (page > 1) url.searchParams.set("page", String(page));
  return url.href;
}

// One page of the API. Going over the public rate limit answers 429: waited
// out a few times, then said on the panel like any other failure.
const API_RETRIES = 3;
const API_RETRY_MS = 30000;
async function fetchApi(url, signal) {
  for (let tries = 0; ; tries++) {
    const res = await fetch(url, { signal });
    if (res.ok) return res.json();
    if (res.status !== 429 || tries >= API_RETRIES) throw new Error(`the job search answered ${res.status}`);
    const wait = (Number(res.headers.get("retry-after")) || API_RETRY_MS / 1000) * 1000;
    broadcast({ type: "FEED_STATUS", status: { ...apiStatus(), rateLimited: true } });
    await stoppable(sleep(wait), signal);
  }
}

// An API board's progress, in the shape a list page reports its own.
let apiSeen = 0;
let apiMore = false; // the current term has more pages to read
const apiStatus = () => ({
  streaming: true, total: apiSeen, accepted: acceptedCount, limit: MAX_STORED,
  atLimit: acceptedCount >= MAX_STORED, url: "", onRecommendPage: true, signedOut: false
});

// A card, as a list page would send it, carrying the description with it: a
// job on an API board is never opened (see visitJob).
const himalayasCard = (job, index) => ({
  index,
  source: "himalayas",
  title: String(job.title || "").trim(),
  company: job.companyName || null,
  href: job.applicationLink || job.guid,
  key: job.guid || job.applicationLink,
  descriptionHtml: job.description || "",
  foundAt: new Date().toISOString()
});

// Reads the current term's next page and hands its jobs to the duplicate
// check. Pages with nothing recent enough are read past. Sets apiMore.
async function readApiPage(source, signal) {
  const term = runTerms[termIndex];
  const oldest = runSearch.postedDays ? Date.now() - runSearch.postedDays * 86400000 : 0;
  for (;;) {
    const page = pagesTurned + 1;
    const { jobs = [] } = await fetchApi(source.searchUrl({ ...runSearch, role: term }, page), signal);
    if (signal.aborted) return;
    pagesTurned = page;
    apiMore = jobs.length > 0 && page < source.maxPages;
    const cards = jobs
      .filter((job) => Number(job.pubDate) * 1000 >= oldest)
      .map((job) => himalayasCard(job, ++apiSeen))
      .filter((job) => job.title && job.href);
    cards.forEach(enqueueCheck);
    broadcast({ type: "FEED_STATUS", status: { ...apiStatus(), lastPage: !apiMore } });
    if (cards.length || !apiMore) return;
  }
}

// The page a run opens for one term; Jobright has no search, only its feed.
function searchPageUrl(source, search, term) {
  if (term && source.searchUrl) return source.searchUrl({ ...search, role: term });
  return source.url;
}

// The options START_STREAM is sent, scoped to one term, for a board whose
// search lives in the message rather than in the page's own address — an
// `inPageSearch` board (CodeMind: see its content script). Every other board
// reads its term from the URL `searchPageUrl` already built, so the message
// itself is passed through unchanged for them.
function startOptionsFor(source, search, term, base) {
  if (!source.inPageSearch || !search) return base;
  return { ...base, search: { ...search, role: term } };
}

// The run's search terms, in order, and which one it is on.
let runSearch = null;
let runTerms = [];
let termIndex = 0;
// The current term's results are all in: its last page is done (a paged
// board), or its list has been read to the end. "reported" once
// the panel has been told the last term is finished.
let termOver = false;
let switchingTerm = false;

function resetTerms(search = null, terms = []) {
  runSearch = search;
  runTerms = terms;
  termIndex = 0;
  termOver = false;
}

// Once a term's results are finished, every job caught for it checked and
// read, the same tab goes on to the next term's search, from an empty list.
// The last term's list is kept, to be looked at.
async function nextTermWhenDone() {
  if (!termOver || termOver === "reported" || switchingTerm || verifyPause || !pipelineIdle()) return;
  if (termIndex + 1 >= runTerms.length) {
    if (runTerms.length > 1) {
      termOver = "reported";
      broadcast({ type: "TERMS_DONE", total: runTerms.length });
    }
    return;
  }
  switchingTerm = true;
  try {
    await sleep(PAGE_SETTLE_MS);
    const signal = runSignal();
    if (!signal || signal.aborted || !visitEnabled || !pipelineIdle() || feedGone()) return;
    const source = SOURCES[runSource];
    const tab = source.api ? null : await chrome.tabs.get(feedTabId).catch(() => null);
    if (!tab && !source.api) return;

    termIndex++;
    termOver = false;
    acceptedCount = 0;
    pagesTurned = 0;
    await clearJobs();
    const term = runTerms[termIndex];
    broadcast({ type: "TERM_STARTED", term, index: termIndex, total: runTerms.length });

    if (source.api) {
      await readApiPage(source, signal);
    } else if (source.inPageSearch) {
      // No page of its own to navigate to for the next term: the same
      // document is told to search again, in place — see startOptionsFor.
      await streamFeed(feedTabId, source, startOptionsFor(source, runSearch, term, runOptions), signal);
    } else {
      await chrome.tabs.update(feedTabId, { url: searchPageUrl(source, runSearch, term) });
      await waitForPageChange(feedTabId, tab.url, signal);
      if (signal.aborted) return;
      await streamFeed(feedTabId, source, runOptions, signal);
    }
  } catch (err) {
    if (!wasStopped(err)) {
      console.warn("[jobright] could not search for the next term:", err?.message || err);
      reportFeedError(err);
    }
  } finally {
    switchingTerm = false;
  }
  // A first page whose cards were all seen before queues nothing.
  nextPageWhenDone();
  nextTermWhenDone();
}

// ---------------------------------------------------------------------------
// Capture only
//
// A run with options.capture set reads each job's information and keeps it,
// and nothing else: no collector check, no ChatGPT, no resume, no save.
// Every card found is caught; each is opened (or read in the pane) for its
// description; and { term, board, company, title, url, location, description }
// goes into the "captures" list, which outlives Clear and the list clears
// between batches and terms, and is exported from the panel as CSV or JSON.
// ---------------------------------------------------------------------------

let captureMode = false;
let runOptions = {};
const MAX_CAPTURES = 5000;

const HTML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// The description as plain text: each block and break on a line of its own,
// list items as bullets, every other tag gone.
function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(/<\/(p|div|li|ul|ol|h[1-6]|section|tr|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      const name = e.toLowerCase();
      if (Object.hasOwn(HTML_ENTITIES, name)) return HTML_ENTITIES[name];
      if (name[0] !== "#") return m;
      const code = name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n") // one block, one line
    .trim();
}

async function addCapture(job, detail) {
  const record = {
    term: runTerms[termIndex] || "",
    board: SOURCES[job.source]?.name || SOURCES[runSource]?.name || job.source || "",
    company: job.company || detail?.company || "",
    title: job.title || detail?.title || "",
    // ZipRecruiter's and LinkedIn's own card links never resolve as the
    // job's real page — see catchUrlOf, the same choice saveJob makes.
    url: catchUrlOf(job, detail),
    location: job.location || detail?.location || "",
    description: htmlToText(detail?.descriptionHtml) || detail?.descriptionText || "",
    note: detail?.ok
      ? detail.isLinkedIn ? "posted on LinkedIn — description not read" : ""
      : detail?.error || "not read",
    capturedAt: new Date().toISOString()
  };
  return serialize(async () => {
    const { captures = [] } = await chrome.storage.local.get("captures");
    if (record.url && captures.some((c) => c.url === record.url)) return captures.length;
    captures.push(record);
    const kept = captures.slice(-MAX_CAPTURES);
    await chrome.storage.local.set({ captures: kept });
    broadcast({ type: "CAPTURE_ADDED", count: kept.length, record });
    return kept.length;
  });
}

// Tells the feed tab how many candidates have survived the filter, so it knows
// whether it still needs to scroll for more.
async function tellFeed(message) {
  if (feedTabId === null) return;
  await chrome.tabs.sendMessage(feedTabId, message).catch(() => {});
}

function enqueue(job) {
  if (!visitEnabled || !job?.href || queued.has(job.key)) return;
  queued.add(job.key);
  queue.push(job);
  if (building) drain(); // otherwise it waits for the search to finish
}

function broadcast(message) {
  // Only the panel listens; it is closed most of the time, and "no receiving
  // end" is the expected outcome, not an error.
  chrome.runtime.sendMessage(message).catch(() => {});
  // A bot app driving this profile through the server relay has no local
  // chrome.runtime to hear the line above -- this is its only path to the
  // same broadcast (see server-link.js's sendServerBroadcast and
  // server.js's queueExtBroadcast). A no-op when not connected to the
  // server at all.
  sendServerBroadcast(message);
}

// The job the queue is working on and which step it is at, so the panel can
// say "waiting for ChatGPT" on that job's own row. Kept here rather than only
// sent once, because every status carries it: a panel opened mid-generation
// still learns what the current job is doing. `at` is when the step began, so
// the panel can count the seconds a slow answer has been taking, and `profile`
// is whose resume the step is for, once there is one.
//   opening → reading → (per profile) waiting (for ChatGPT) → building → saving
//
// The feed's queue and a manual Generate can overlap, so each job holds its
// own entry: whichever moved last is the one shown, and finishing one never
// wipes (or leaves behind) the other's.
let active = null;
const stages = new Map(); // job -> its `active`
const jobRuns = new Map(); // job -> { id, controller, wish } for Skip/Retry
let jobRunCounter = 0;

// How the last finished job came out, and what it would take to run it again.
let lastOutcome = null; // { id, title, company, profile, ok, error, at, canRetry }
let retryLast = null; // () => reply

function setStage(job, stage, profile = null) {
  stages.delete(job);
  stages.set(job, { id: jobRuns.get(job)?.id, key: job.key, title: job.title, company: job.company, stage, profile, at: Date.now() });
  active = stages.get(job);
  queueStatus();
}

// Says nothing itself: the caller has an outcome to report with it.
function clearStage(job) {
  stages.delete(job);
  active = [...stages.values()].at(-1) || null;
}

// One job's own way of being cut short, alongside the run's Stop. `wish` is
// "skip" or "retry" once the user has asked for one.
function beginJob(job, signal) {
  const controller = new AbortController();
  const run = { id: `j${Date.now().toString(36)}${++jobRunCounter}`, controller, wish: null };
  jobRuns.set(job, run);
  run.signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  return run;
}

// The one thing worth saying about a job once it is over.
function noteOutcome(job, run, { results = [], error = null, duplicate = false }, retry) {
  const failed = results.find((r) => !r.save?.ok);
  const why = error || (failed && (failed.resume?.error || failed.save?.error || "it was not saved"));
  if (!why && !results.length && !duplicate) return; // read only, or a LinkedIn job: nothing to tell
  lastOutcome = {
    id: run.id,
    title: job.title,
    company: job.company,
    profile: (failed || results.at(-1))?.profileName || null,
    ok: !why,
    duplicate,
    error: why || null,
    at: Date.now(),
    canRetry: !!why
  };
  retryLast = why ? retry : null;
}

function runStatus(extra = {}) {
  return {
    draining,
    pending: queue.length,
    visited: visitedCount,
    saved: savedCount,
    skipped: skippedCount,
    accepted: acceptedCount,
    checking: checkQueue.length,
    generated: generatedCount,
    active,
    last: lastOutcome,
    now: Date.now(), // `at` is this machine's clock, which may not be the reader's
    ...extra
  };
}

function queueStatus(extra = {}) {
  broadcast({ type: "DETAIL_STATUS", status: runStatus(extra) });
}

// Skip / Retry on a profile's row in the app. `id` is the job the row was
// showing, so a click that lands late never hits the job after it.
function actOnJob(id, wish) {
  for (const run of jobRuns.values()) {
    if (run.id !== id) continue;
    run.wish = wish;
    lastOutcome = null; // an older job's: not what this click leaves behind
    retryLast = null;
    run.controller.abort();
    return { ok: true };
  }
  if (!lastOutcome || lastOutcome.id !== id) return { ok: false, error: "that job is already over" };
  if (wish === "retry") {
    const reply = retryLast ? retryLast() : { ok: false, error: "that job cannot be tried again" };
    if (!reply.ok) return reply;
  }
  lastOutcome = null;
  retryLast = null;
  queueStatus();
  return { ok: true };
}

// A failed feed job, put back at the front. The profiles it was saved for
// already are kept, so only the ones that failed are written again.
function requeueJob(job) {
  if (!visitEnabled) return { ok: false, error: "the run is stopped — press Start, then try again" };
  job.partialResults = (job.partialResults || []).filter((r) => r.save?.ok);
  queue.unshift(job);
  building = true;
  drain();
  return { ok: true };
}

async function drain() {
  if (draining) return;
  draining = true;
  holdAwake();
  queueStatus();

  try {
    while (queue.length && visitEnabled) {
      const stopSignal = runSignal();
      if (stopSignal?.aborted) break;

      const job = queue.shift();
      const run = beginJob(job, stopSignal);
      const signal = run.signal; // Stop, or this job's own Skip/Retry
      setStage(job, "opening");

      // Everything here has already cleared the duplicate filter, so this
      // stage is only the slow work: open, read, generate, save.
      let detail;
      try {
        detail = await visitJob(job, signal, (stage) => setStage(job, stage));
      } catch (err) {
        detail = wasStopped(err)
          ? { ok: false, stopped: true }
          : { ok: false, error: err?.message || String(err) };
      }

      // Only non-LinkedIn jobs are saved — a LinkedIn origin ends the pass at
      // the closed tab, with nothing read and nothing sent. The page is read
      // once; each profile then gets its own resume from that one reading.
      if (saveEnabled && detail.ok && !detail.isLinkedIn) {
        const results = [...(job.partialResults || [])];
        const selection = await selectedProfiles();
        if (!selection.ok) {
          detail.profilesError = selection.error;
        } else {
          // The profiles the duplicate check found without this job — or,
          // for a job checked before the profiles could be read, every one
          // picked — less any already done before a Stop.
          const done = new Set(results.map((r) => r.profileId));
          const todo = selection.profiles.filter(
            (p) => (!job.profileIds || job.profileIds.includes(p.id)) && !done.has(p.id)
          );
          for (const profile of todo) {
            const result = await buildFor(job, detail, profile, signal);
            if (result.stopped) {
              detail.stopped = true;
              break;
            }
            results.push(result);
          }
        }
        detail.results = results;
        if (job.existingOn) detail.existingOn = job.existingOn;
        // The duplicate check that let this job through did not answer
        // cleanly — worth surfacing, but not worth withholding the job over.
        if (job.checkError) detail.checkError = job.checkError;
        // Kept for a Stop below, so a later Start carries on with the
        // profiles still to do rather than writing the others' again.
        job.partialResults = results;
      }

      // A job interrupted mid-read, mid-answer or mid-POST is not a result.
      // Leave the record clean and put it back at the front so a later Start
      // picks it up where it left off, rather than storing half of one.
      // It stays in `queued` — it is still spoken for, just back at the front.
      jobRuns.delete(job);
      if (detail.stopped && run.wish === "skip" && !stopSignal?.aborted) {
        detail = { ...detail, stopped: false, ok: false, error: "skipped" };
      } else if (detail.stopped) {
        clearStage(job);
        queue.unshift(job);
        if (run.wish === "retry" && !stopSignal?.aborted) continue;
        break;
      }

      if (captureMode) {
        await addCapture(job, detail);
        detail.captured = true;
      }

      visitedCount++;
      clearStage(job); // its row now shows the outcome instead
      if (run.wish !== "skip") {
        noteOutcome(job, run, { results: detail.results, error: detail.profilesError || (detail.ok ? null : detail.error) }, () => requeueJob(job));
      }
      queueStatus();
      await updateJob(job.key, { detail });
      broadcast({ type: "JOB_DETAIL", key: job.key, detail });

      // Politeness toward jobright.ai for having opened a page. Duplicates
      // never reach this queue, so every job here did open one.
      if (queue.length && !stopSignal?.aborted && !sourceOf(job).api) await sleep(DETAIL_GAP_MS);
    }
  } finally {
    draining = false;
    // Only the queue's own: a manual Generate may still be going.
    for (const job of [...stages.keys()]) if (!job.manual) clearStage(job);
    for (const job of [...jobRuns.keys()]) if (!job.manual) jobRuns.delete(job);
    if (!queue.length) building = false; // built: the next search can begin
    releaseAwake();
    queueStatus({ drained: true });
    nextPageWhenDone();
    nextBatchWhenDone();
    nextTermWhenDone();
  }
}

// One profile's resume for a job that has been read: written from that
// profile's own prompt, master resume and style, and — only once it has built
// — filed under that profile's own tab. Nothing is sent unless the resume
// actually built: a profile that fails here is deliberately left unsaved
// rather than stored half-done, which also means /get-item still reports it
// missing on that tab, so the next run picks it up and tries again.
// `{ stopped: true }` when Stop cut it short, with nothing counted.
// Two overlapping buildFor() calls for the same profile both drive the same
// ChatGPT tab/composer at once -- confirmed live: Manual Generate clicked
// again (believing the first click never got anywhere, e.g. while the
// broadcast desync below made it look permanently stuck when it was not)
// fired a second, fully independent askChatGptTab() against the same tab
// while the first was still mid-poll. Both read and write the one page-level
// `window.__bidbotChatgpt` CHATGPT_POLL_FN relies on, and both click the same
// composer/send button -- one of the four overlapping attempts from a single
// real session came back "the send button never became ready", and others
// never resolved at all, racing each other instead of failing cleanly. A
// profile already being built for is refused outright instead of raced
// against, so a second click gets an immediate, honest answer rather than
// silently corrupting the first attempt's state.
const busyProfiles = new Set();

async function buildFor(job, detail, profile, signal) {
  if (busyProfiles.has(profile.id)) {
    return {
      profileId: profile.id,
      profileName: profile.name,
      resume: { ok: false, error: "already generating a resume for this profile — wait for that to finish (or Force Stop it) before trying again" },
      save: null
    };
  }
  busyProfiles.add(profile.id);
  try {
    const onStage = (stage) => setStage(job, stage, profile.name);
    const resume = await generateResume(profile, detail, signal, onStage);
    if (resume.stopped) return { stopped: true };

    const result = { profileId: profile.id, profileName: profile.name, resume, save: null };
    if (resume.ok) {
      onStage("saving");
      result.save = await saveJob(job, detail, resume, signal, profile.name);
      if (result.save.stopped) return { stopped: true };
      generatedCount++;
      if (result.save.ok) savedCount++;
    }
    return result;
  } finally {
    busyProfiles.delete(profile.id);
  }
}

// POSTs one job to the local collector. Never throws: a save failure is a
// reportable outcome shown against that job in the panel, not something that
// should stop the queue.
// Both endpoints are reached the same way, so the request itself lives here.
// Two things should make it give up: a dead localhost port that would hang it
// open and stall the queue, and the user pressing Stop.
async function postJson(url, body, signal) {
  const timeout = AbortSignal.timeout(SAVE_TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...COLLECTOR_HEADERS },
    body: JSON.stringify(body),
    signal: abort
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null; // not JSON; the status still tells us what happened
  }
  return { res, data };
}

function describeFetchError(err, url) {
  return err?.name === "TimeoutError" || err?.name === "AbortError"
    ? `no response in ${SAVE_TIMEOUT_MS / 1000}s`
    : `${err?.message || err} — is ${url} running?`;
}

// Asks the collector whether each profile's tab already holds this job, by
// company and title. The same job on another profile's tab is that profile's
// application, so this one still goes ahead for the rest. Answers with the
// profiles still to build for (`pending`) and the names of those that have it
// (`existing`).
//
// Only the exact answer { code: 200, msg: "already exist" } counts a profile
// out. Anything else — a different code, a different message, a non-200, or
// no reply at all — is treated as "not a duplicate", so the check failing open
// can never silently cost a profile a job.
async function checkExisting(job, signal, profiles) {
  const pending = [];
  const existing = [];
  const errors = [];
  for (const profile of profiles) {
    try {
      const { res, data } = await postJson(
        checkEndpoint(),
        // The same `user` saveJob sends, so the check looks on the tab the
        // save would land on.
        { company: job.company, job_title: job.title, user: profile.name },
        signal
      );
      if (res.ok && data?.code === 200 && data?.msg === "already exist") existing.push(profile.name);
      else pending.push(profile);
    } catch (err) {
      if (signal?.aborted) return { ok: false, stopped: true, pending: [], existing: [] };
      pending.push(profile);
      errors.push(`${profile.name}: ${describeFetchError(err, checkEndpoint())}`);
    }
  }
  return { ok: !errors.length, pending, existing, error: errors.join("; ") || undefined };
}

// ---------------------------------------------------------------------------
// Profiles
//
// A profile is one of the dashboard's tabs: a person applying in a country
// for a role, under their own Profile (D) name — with their own prompt,
// master resume and resume style kept on the tab as well, edited from this
// extension's Profile screen. Settings picks a country and a role, and every
// profile with both gets its own resume for each job caught: written from its
// own master resume with its own prompt, laid out in its own style, and filed
// under its own tab.
// ---------------------------------------------------------------------------

const matchKey = (s) => String(s ?? "").trim().toLowerCase();

// Every tab on the dashboard, in its order, as the collector describes it:
// { id, name, sheet: { applicant, country, role },
//   resume: { prompt, masterResume, masterResumeMode, style } }.
async function listProfiles() {
  try {
    const res = await fetch(usersEndpoint(), { headers: COLLECTOR_HEADERS, signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
    const data = await res.json();
    const profiles = (data?.users || []).filter((u) => String(u?.name || "").trim());
    await migrateLegacyStyles(profiles);
    return { ok: true, profiles };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, usersEndpoint()) };
  }
}

// Saves a profile's own prompt, master resume or resume style to its tab.
async function updateProfile(id, patch) {
  const url = `${usersEndpoint()}/${encodeURIComponent(id)}`;
  try {
    const res = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...COLLECTOR_HEADERS },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.user) return { ok: false, error: data?.error || `HTTP ${res.status} ${res.statusText}` };
    return { ok: true, profile: data.user };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, url) };
  }
}

// The bid profile linked to the browser profile being worked in, if any. The
// desktop app keeps it in storage as the browser profile changes (Browser
// Profile button); the extension never sets it. { id } alone is a link whose
// bid profile is no longer on the dashboard.
async function linkedProfile(profiles) {
  const { linkedBidProfile: id = null } = await chrome.storage.local.get("linkedBidProfile");
  if (id === null) return null;
  return { id, profile: profiles.find((p) => String(p.id) === String(id)) || null };
}

const LINK_GONE = "the bid profile linked to this browser profile is no longer on the dashboard — link another under Browser Profile";

// The profiles a job is built for, read fresh each time, so one edited
// mid-run is written with what was saved last. A linked bid profile is the
// only one; otherwise Settings' country and role pick them.
async function selectedProfiles() {
  const settings = await getSettings();
  const list = await listProfiles();
  if (!list.ok) return { ok: false, error: `could not load the profiles — ${list.error}` };
  const linked = await linkedProfile(list.profiles);
  if (linked) return linked.profile ? { ok: true, settings, profiles: [linked.profile] } : { ok: false, error: LINK_GONE };
  // Not linked at all — this used to fall back to whatever Country/Role was
  // set in the (profile-agnostic) User Settings tab and run with whatever
  // dashboard profile(s) happened to match, which meant a browser profile
  // explicitly left "— Not linked —" in Browser Profile would still build
  // and send bids, just against the wrong profile(s). Fail clearly instead.
  return { ok: false, error: "no bid profile linked to this browser profile — link one under Browser Profile" };
}

// The prompt, master resume and resume style used to be one set for the
// whole extension, filed under the one tab Country name picked. The first
// time the profiles can be read, that set goes to that tab — unless the tab
// has its own already — and the tab's country and role become the ones
// picked, so a run carries on building for it as before. Until the collector
// answers, it is simply tried again next time.
async function migrateLegacySettings() {
  const settings = await getSettings();
  if (settings.migratedToProfiles) return;

  const legacyTab = String(settings.countryName || "").trim();
  if (legacyTab) {
    const list = await listProfiles();
    if (!list.ok) return;
    const tab = list.profiles.find((p) => matchKey(p.name) === matchKey(legacyTab));
    if (tab) {
      const own = tab.resume || {};
      const hasOwn = [own.prompt, own.masterResume, own.style].some((v) => String(v || "").trim());
      const patch = {};
      if (!hasOwn) {
        if (settings.prompt && settings.prompt !== DEFAULT_PROMPT) patch.prompt = settings.prompt;
        if (settings.masterResume) patch.masterResume = settings.masterResume;
        if (settings.masterResumeMode === "none") patch.masterResumeMode = "none";
        if (settings.resumeStyle && settings.resumeStyle !== DEFAULT_RESUME_STYLE) patch.resumeStyle = settings.resumeStyle;
      }
      if (Object.keys(patch).length && !(await updateProfile(tab.id, patch)).ok) return;
      if (!settings.country && !settings.role) {
        await setSettings({ country: tab.sheet?.country || "", role: tab.sheet?.role || "" });
      }
    }
  }
  await setSettings({ migratedToProfiles: true });
}

// ---------------------------------------------------------------------------
// Building the resume document
//
// The resume template — one file per style in RESUME_STYLES, or an added one,
// picked per profile — carries only the layout. Every word comes from the answer:
// the header from CONTACT, the summary, the skills lines, one job block per
// EXPERIENCE entry drawn from the template's first job block as the pattern,
// one edu-item per EDUCATION entry and one cert-item per CERTIFICATIONS entry
// the same way. 3 to 7 roles is the expected range; any count builds. With no
// certifications, the template's cert-section is removed.
//
// The template renders itself in a browser from a `resume` global. What is
// built here is the same output with the data already baked in and every
// <script> removed, so the stored document is static: no JavaScript, nothing
// to load, prints and converts to PDF anywhere. Editing the template edits the
// resume — no code change needed.
// ---------------------------------------------------------------------------

// One entry per style that has actually been used, so switching styles mid-run
// does not re-read a file that was already read.
const templateCache = new Map();

// An unknown style — a value stored by an older build, or one whose file was
// removed — falls back to the default rather than failing the job. Losing the
// chosen layout is a much smaller loss than losing the resume. That fallback
// used to be silent, which is exactly how a profile pointed at a style name
// that was never actually saved (added but not "Add new"-d, or picked but the
// profile never Saved) could preview correctly — a preview given its HTML
// directly skips this lookup entirely — while every real build quietly came
// out in the default style instead, with nothing in the job's own warnings
// to say so. `onFallback`, when given, is told so the caller can surface it.
//
// An added style — one of `profileId`'s own — is read from storage every time
// rather than cached, so replacing it takes effect on the very next job.
async function loadTemplate(style, profileId, onFallback = () => {}) {
  if (style && !Object.hasOwn(RESUME_STYLES, style)) {
    const custom = (await getProfileStyles(profileId))[style];
    if (custom?.html) return custom.html;
  }

  const key = Object.hasOwn(RESUME_STYLES, style) ? style : DEFAULT_RESUME_STYLE;
  if (style && key !== style) {
    onFallback(`resume style "${style}" was not found — built with the default style (${DEFAULT_RESUME_STYLE}) instead`);
  }
  if (templateCache.has(key)) return templateCache.get(key);

  const file = RESUME_STYLES[key];
  // A file missing from the extension folder rejects with "Failed to fetch"
  // rather than answering 404 — typically the templates were moved and the
  // extension is still running the code from before.
  const unreadable = `could not read ${file} — check it exists, then reload the extension in chrome://extensions`;
  let res;
  try {
    res = await fetch(chrome.runtime.getURL(file));
  } catch {
    throw new Error(unreadable);
  }
  if (!res.ok) throw new Error(unreadable);

  const text = await res.text();
  templateCache.set(key, text);
  return text;
}

// Model output is text of unknown shape going into a document that gets stored
// and rendered elsewhere. Escaping it is what keeps a stray "<" from breaking
// the markup — or worse, closing a tag and injecting into the page.
const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// One role's block: from <div class="job"> through its bullet list and the
// closing tag after it. Every block in the template matches; the first one is
// the pattern each role is drawn from, and all of them are replaced.
const JOB_BLOCK_RE =
  /<div[^>]*class="job"[^>]*>[\s\S]*?<ul[^>]*data-exp="\d+"[^>]*>[\s\S]*?<\/ul>\s*<\/div>/g;

// Replaces the text inside the first element carrying `cls` among its classes,
// whatever its tag. Returns the input unchanged when there is no such element,
// so a style that leaves one out (SF-1 has no .title) simply does not show it.
const fillClass = (html, cls, inner) =>
  html.replace(
    new RegExp(`(<(\\w+)[^>]*class="(?:[^"]*\\s)?${cls}(?:\\s[^"]*)?"[^>]*>)[\\s\\S]*?(<\\/\\2>)`),
    (_m, open, _tag, close) => `${open}${inner}${close}`
  );

// Index just past the closing tag of the element that opens at `start`,
// counting nested elements of the same tag — an edu-item in SF-1 holds a div
// of its own — or -1 if it never closes.
function elementEnd(html, start) {
  const tag = /^<(\w+)/.exec(html.slice(start, start + 20))[1];
  const re = new RegExp(`<${tag}\\b|<\\/${tag}>`, "gi");
  re.lastIndex = start;
  let depth = 0;
  for (let m; (m = re.exec(html)); ) {
    depth += m[0][1] === "/" ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}

// Every outermost element carrying `cls` among its classes, as {start, end}.
function findByClass(html, cls) {
  const items = [];
  const re = new RegExp(`<\\w+[^>]*class="(?:[^"]*\\s)?${cls}(?:\\s[^"]*)?"[^>]*>`, "g");
  for (let m; (m = re.exec(html)); ) {
    const end = elementEnd(html, m.index);
    if (end === -1) break;
    items.push({ start: m.index, end });
    re.lastIndex = end;
  }
  return items;
}

// Same idea as the job blocks: the first element with class `cls` is the
// pattern, `fill` makes one copy of it per entry, and every element with that
// class is replaced by the copies. Returns null when the template has none,
// so the caller can keep what it has.
function repeatByClass(html, cls, entries, fill) {
  const items = findByClass(html, cls);
  if (!items.length) return null;

  const { start } = items[0];
  const end = items[items.length - 1].end;
  const pattern = html.slice(start, items[0].end);
  const indent = html.slice(html.lastIndexOf("\n", start) + 1, start);

  const out = entries.map((e) => fill(pattern, e)).join(`\n${indent}`);
  return html.slice(0, start) + out + html.slice(end);
}

// "Bachelor of Science (B.S.), Business Data Analytics".
const degreeText = (d) => [d.degree, d.field].filter(Boolean).join(", ");

// The school's first .degree line is itself a pattern: one copy per degree
// earned there, each on its own line under the school. A school listed with
// no degree loses the line rather than showing the template's sample.
const fillEducation = (html, entries) =>
  repeatByClass(html, "edu-item", entries, (pattern, e) => {
    let h = pattern;
    h = fillClass(h, "school", escapeHtml(e.school));
    h = fillClass(h, "year", escapeHtml(e.year));
    return e.degrees.length
      ? repeatByClass(h, "degree", e.degrees, (line, d) => fillClass(line, "degree", escapeHtml(degreeText(d)))) ?? h
      : removeByClass(h, "degree");
  });

// A cert-item holding a .cert-name gets the name there; one that is just the
// name (DE-1's list item) gets it directly.
const fillCertifications = (html, certs) =>
  repeatByClass(html, "cert-item", certs, (pattern, name) =>
    fillClass(pattern, /class="cert-name"/.test(pattern) ? "cert-name" : "cert-item", escapeHtml(name))
  );

// Drops every element with class `cls`, and the line it sat on if it leaves
// that line blank.
function removeByClass(html, cls) {
  for (const { start, end } of findByClass(html, cls).reverse()) {
    const lineStart = html.lastIndexOf("\n", start - 1);
    const before = html.slice(lineStart + 1, start);
    html = /^\s*$/.test(before) ? html.slice(0, lineStart) + html.slice(end) : html.slice(0, start) + html.slice(end);
  }
  return html;
}

const bulletsHtml = (bullets) => bullets.map((b) => `      <li>${escapeHtml(b)}</li>`).join("\n");

function jobHtml(pattern, entry, index) {
  let html = pattern;
  html = fillClass(html, "company", escapeHtml(entry.company));
  html = fillClass(html, "role", escapeHtml(entry.role));
  if (/class="location"/.test(html)) {
    html = fillClass(html, "location", escapeHtml(entry.location));
    html = fillClass(html, "dates", escapeHtml(entry.dates));
    // One of the two missing: drop the separator so neither dangles.
    if (!entry.location || !entry.dates) html = html.replace(/<span class="sep">[\s\S]*?<\/span>/, "");
  } else {
    // A style whose meta line is one element gets both in it.
    html = fillClass(html, "meta", escapeHtml([entry.location, entry.dates].filter(Boolean).join(" | ")));
  }
  return html.replace(
    /(<ul[^>]*data-exp=")\d+("[^>]*>)[\s\S]*?(<\/ul>)/,
    (_m, head, tail, close) =>
      entry.bullets.length
        ? `${head}${index}${tail}\n${bulletsHtml(entry.bullets)}\n    ${close}`
        : `${head}${index}${tail}${close}`
  );
}

// A contact entry that is a profile link rather than text. Shown as a short
// label ("LinkedIn") rather than the whole URL, as the templates always did.
const isLink = (s) => /^https?:\/\//i.test(s) || /^(www\.)?[\w-]+\.(com|io|dev|me)\//i.test(s);

function linkHtml(url) {
  const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const label = /linkedin\.com/i.test(url)
    ? "LinkedIn"
    : /github\.com/i.test(url)
      ? "GitHub"
      : url.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

// CONTACT is [name, headline title, ...the rest of the header line]. The rest
// goes on the template's contact line, in the order given, joined with the
// separator the template already uses there. A style with a second
// "contact links" line (SF-1) gets the links there instead.
function fillContact(html, contact) {
  const [name, title, ...rest] = contact;

  if (name) {
    html = html.replace(
      /(<h1[^>]*class="name"[^>]*>)[\s\S]*?(<\/h1>)/,
      (_m, open, close) => `${open}${escapeHtml(name)}${close}`
    );
    html = html.replace(
      /(<title>)[\s\S]*?(<\/title>)/,
      (_m, open, close) => `${open}${escapeHtml(title ? `${name} - ${title}` : name)}${close}`
    );
  }
  if (title) html = fillClass(html, "title", escapeHtml(title));

  if (!rest.length) return html;

  const contactRe = /(<p[^>]*class="contact"[^>]*>)([\s\S]*?)(<\/p>)/;
  const linksRe = /(<p[^>]*class="contact links"[^>]*>)([\s\S]*?)(<\/p>)/;
  const sep = html.match(contactRe)?.[2].match(/<span class="sep">[\s\S]*?<\/span>/)?.[0] ||
    '<span class="sep">|</span>';

  const splitLinks = linksRe.test(html);
  const main = rest
    .filter((s) => !splitLinks || !isLink(s))
    .map((s) => (isLink(s) ? linkHtml(s) : escapeHtml(s)));

  html = html.replace(contactRe, (_m, open, _inner, close) => `${open}\n    ${main.join(sep)}\n  ${close}`);
  if (splitLinks) {
    const links = rest.filter(isLink).map(linkHtml);
    html = html.replace(linksRe, (_m, open, _inner, close) => `${open}${links.join(sep)}${close}`);
  }
  return html;
}

// Mirrors what the template's own script does, so the baked output matches
// what a browser would have rendered: text before the first ":" is the label.
//
// The colon is its own <span> rather than the tail of the label, which is what
// lets SF-1 put it in a column of its own so every colon lines up. Inline —
// which is how DE-1 renders it — label, colon and value still read as one
// "Label: a, b, c", so the split costs that style nothing.
function skillsHtml(lines) {
  return lines
    .map((line) => {
      const i = String(line).indexOf(":");
      if (i === -1) return `    <p>${escapeHtml(line)}</p>`;
      const label = escapeHtml(String(line).slice(0, i));
      const rest = escapeHtml(String(line).slice(i + 1).trim());
      return (
        `    <p><span class="label">${label}</span>` +
        `<span class="colon">:</span> ${rest}</p>`
      );
    })
    .join("\n");
}

function buildResumeHtml(template, data) {
  const warnings = [];

  // Every script goes: the data is baked into the markup, the template's
  // renderer has nothing left to do, and a stored document with no JavaScript
  // in it is a much safer thing to hand around. First, so none of the regexes
  // below can match something written inside that renderer.
  let html = template.replace(/<script\b[^>]*>[\s\S]*?<\/script>\s*/gi, "");

  html = html.replace(
    /(<p[^>]*id="summary"[^>]*>)([\s\S]*?)(<\/p>)/,
    (_m, open, _inner, close) => `${open}${escapeHtml(data.SUMMARY)}${close}`
  );

  html = html.replace(
    /(<div[^>]*id="skills"[^>]*>)([\s\S]*?)(<\/div>)/,
    (_m, open, _inner, close) => `${open}\n${skillsHtml(data.SKILLS)}\n  ${close}`
  );

  if (data.CONTACT.length) html = fillContact(html, data.CONTACT);
  else warnings.push("no CONTACT in the answer — header kept from the template");

  const count = data.EXPERIENCE.length;
  if (count < 3 || count > 12) warnings.push(`${count} role(s) in EXPERIENCE — expected 3 to 12`);
  data.EXPERIENCE.forEach((e, i) => {
    if (!e.company || !e.role || !e.location || !e.dates) {
      warnings.push(`role ${i + 1} is missing its company, title, location or dates`);
    }
    if (!e.bullets.length) warnings.push(`no bullets for role ${i + 1}${e.company ? ` (${e.company})` : ""}`);
  });

  if (data.EDUCATION.length) {
    // Said out loud: a school that arrives with no degree builds without one,
    // and that is otherwise easy to miss until the PDF is read.
    data.EDUCATION.forEach((e, i) => {
      if (!e.degrees.length) warnings.push(`no degree for school ${i + 1}${e.school ? ` (${e.school})` : ""}`);
    });
    const filled = fillEducation(html, data.EDUCATION);
    if (filled) html = filled;
    else warnings.push('template has no <div class="edu-item"> — education kept from the template');
  } else {
    warnings.push("no EDUCATION in the answer — education kept from the template");
  }

  // Unlike education, none is a normal answer — plenty of resumes have no
  // certifications — so the section goes rather than keeping the template's
  // sample ones.
  if (data.CERTIFICATIONS.length) {
    const filled = fillCertifications(html, data.CERTIFICATIONS);
    if (filled) html = filled;
    else warnings.push('template has no class="cert-item" — certifications left out');
  } else {
    html = removeByClass(removeByClass(html, "cert-section"), "cert-item");
  }

  const blocks = [...html.matchAll(JOB_BLOCK_RE)];
  if (blocks.length) {
    // Everything from the first job block to the end of the last is replaced
    // by one copy of the first per role, indented as the first one was.
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const start = first.index;
    const end = last.index + last[0].length;
    const indent = html.slice(html.lastIndexOf("\n", start) + 1, start);
    const jobs = data.EXPERIENCE.map((e, i) => jobHtml(first[0], e, i)).join(`\n\n${indent}`);
    html = html.slice(0, start) + jobs + html.slice(end);
  } else {
    // A style added from a file that predates job blocks: no pattern to copy,
    // so its own employer lines stay and only the bullets are filled, by slot.
    warnings.push('template has no <div class="job"> block — employer lines kept from the template');
    html = html.replace(/(<ul[^>]*data-exp="(\d+)"[^>]*>)([\s\S]*?)(<\/ul>)/g, (_m, open, n, _inner, close) => {
      const bullets = data.EXPERIENCE[Number(n)]?.bullets || [];
      return bullets.length ? `${open}\n${bulletsHtml(bullets)}\n    ${close}` : `${open}${close}`;
    });
  }

  return { html, warnings };
}


// ---------------------------------------------------------------------------
// Reading the model's answer
//
// The answer is JavaScript source, in the shape of the template's data.js:
//
//   const resume = { "CONTACT": […], "SUMMARY": …, "SKILLS": […],
//                    "EXPERIENCE": [[company, title, location, dates, …bullets]],
//                    "CERTIFICATIONS": [name, …],
//                    "EDUCATION": [[school, [[degree, field], …], year]] };
//   const coverletter = "…";
//
// It is *parsed*, never run. MV3 forbids eval and new Function outright, and
// running text a model wrote would be a bad idea even where it is allowed.
// So the two declarations are located and read as literals.
//
// Models are not disciplined about this, so the scanner tolerates what they
// actually emit: fences with prose either side, comments, bare keys, single
// quotes, apostrophes inside single quotes, typographic quotes, trailing
// commas, a comma dropped between two strings, `undefined`, and "a" + "b"
// concatenation.
//
// What it will not do is invent an answer that has no resume object in it.
// That is a prompt problem rather than a parsing one, and the error says so in
// as many words — the two get fixed in different places.
// ---------------------------------------------------------------------------

const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

// What can open a string, and what closes it. The typographic pairs are here
// because models slip into smart quotes when a value reads like prose, and a
// curly quote is not worth losing a job over.
const QUOTES = {
  '"': '"',
  "'": "'",
  "`": "`",
  "“": "”",
  "‘": "’"
};

// Bare words a model writes where JSON needs a value.
const BARE_VALUES = {
  true: "true",
  false: "false",
  null: "null",
  undefined: "null",
  NaN: "null",
  Infinity: "null"
};

// `//` and `/* */`, wherever the source is scanned. Skipping them is not
// cosmetic: a comment like "// Jane's summary" inside the object would
// otherwise open a string on the apostrophe and swallow the rest of the
// answer. Returns the index just past the comment, or -1 if there is none.
function skipComment(src, i) {
  if (src[i] !== "/") return -1;
  if (src[i + 1] === "/") {
    const nl = src.indexOf("\n", i + 2);
    return nl === -1 ? src.length : nl;
  }
  if (src[i + 1] === "*") {
    const close = src.indexOf("*/", i + 2);
    return close === -1 ? src.length : close + 2;
  }
  return -1;
}

// A single quote is ambiguous: models write 'the company's team' and mean an
// apostrophe, not a terminator. So inside single quotes a closing quote only
// counts where a string could actually end.
function closesValue(src, i) {
  // Spaces and tabs only. A newline is itself an end — a single-quoted string
  // cannot span lines in valid JS, so a quote at end of line is a terminator
  // even with no punctuation after it.
  let k = i + 1;
  while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
  return k >= src.length || ",}];:\n\r".includes(src[k]);
}

// Reads the string literal starting at `start` and returns its value plus the
// index of the closing quote.
function readStringLiteral(src, start) {
  const open = src[start];
  const close = QUOTES[open] ?? open;
  const ambiguous = open === "'";
  let value = "";

  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];

    if (c === "\\") {
      const n = src[++i];
      if (n === "u") {
        value += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
        i += 4;
      } else if (n === "x") {
        value += String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (n !== "\n") {
        value += ESCAPES[n] ?? n; // \" \' \` \\ \/ and anything unrecognised
      }
      continue;
    }

    if (c === close && (!ambiguous || closesValue(src, i))) return { value, end: i };

    value += c;
  }
  throw new Error("unterminated string in the model's answer");
}

// Matches the bracket at `start`, stepping over strings and comments — a brace
// inside either must not throw the count off.
function findMatchingBracket(src, start) {
  let depth = 0;

  for (let i = start; i < src.length; i++) {
    const past = skipComment(src, i);
    if (past !== -1) {
      i = past - 1;
      continue;
    }

    const c = src[i];
    if (QUOTES[c]) {
      i = readStringLiteral(src, i).end;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

// A JS object literal is not quite JSON. This rewrites the differences models
// actually produce, in one string-aware pass so nothing inside a string is
// touched.
function normalizeToJson(src) {
  let out = "";
  let i = 0;

  while (i < src.length) {
    const past = skipComment(src, i);
    if (past !== -1) {
      i = past;
      continue;
    }

    const c = src[i];

    if (QUOTES[c]) {
      const first = readStringLiteral(src, i);
      let text = first.value;
      i = first.end + 1;

      // "a" + "b": JSON has no concatenation, so fold it away here.
      for (;;) {
        let k = i;
        while (k < src.length && /\s/.test(src[k])) k++;
        if (src[k] !== "+") break;
        k++;
        while (k < src.length && /\s/.test(src[k])) k++;
        if (!QUOTES[src[k]]) break;

        const next = readStringLiteral(src, k);
        text += next.value;
        i = next.end + 1;
      }

      out += JSON.stringify(text); // re-emits as a valid JSON string

      // "a"\n"b": a string followed straight by another is a dropped comma —
      // models lose one at the end of a line — so put it back.
      let k = i;
      while (k < src.length && /\s/.test(src[k])) k++;
      if (QUOTES[src[k]]) out += ",";
      continue;
    }

    // A bare word is a key when a colon follows; otherwise it is a value like
    // true/false/null — or undefined/NaN, which JSON cannot hold at all.
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < src.length && /[\w$]/.test(src[j])) j++;
      const word = src.slice(i, j);

      let k = j;
      while (k < src.length && /\s/.test(src[k])) k++;

      out += src[k] === ":" ? JSON.stringify(word) : BARE_VALUES[word] ?? word;
      i = j;
      continue;
    }

    if (c === ",") {
      let k = i + 1;
      while (k < src.length && /\s/.test(src[k])) k++;
      if (src[k] === "}" || src[k] === "]") {
        i++; // trailing comma
        continue;
      }
    }

    out += c;
    i++;
  }
  return out;
}

function parseObjectLiteral(literal) {
  try {
    return JSON.parse(literal);
  } catch {
    try {
      return JSON.parse(normalizeToJson(literal));
    } catch {
      return null;
    }
  }
}

// A fence around the whole answer, or one buried in prose either side of it.
const stripFence = (raw) => {
  const whole = raw.match(/^\s*```(?:js|javascript|json)?\s*\r?\n([\s\S]*?)\r?\n?```\s*$/i);
  if (whole) return whole[1];
  const inner = raw.match(/```(?:js|javascript|json)?\s*\r?\n([\s\S]*?)```/i);
  return inner ? inner[1] : raw;
};

// Index just past `<name> =`, or -1. Covers const/let/var, `export const`, and
// the `window.` / `globalThis.` forms models reach for.
function declarationValueAt(src, name) {
  const re = new RegExp(
    "(?:^|[;\\s])(?:(?:const|let|var)\\s+|(?:window|globalThis|self)\\s*\\.\\s*)?" +
      name +
      "\\s*=\\s*",
    "m"
  );
  const m = re.exec(src);
  if (!m) return -1;
  let i = m.index + m[0].length;
  while (i < src.length && /\s/.test(src[i])) i++;
  return i;
}

// The cover letter, wherever the answer put it as a key of an object:
// cover_letter (the shape the prompt asks for), coverletter, coverLetter —
// any case, with or without an underscore, space or hyphen — as one string,
// or as a list of paragraphs. Null when there is none.
function coverLetterOf(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const key = Object.keys(obj).find((k) => /^cover[\s_-]?letter$/i.test(k));
  const value = key === undefined ? null : obj[key];
  const text = Array.isArray(value)
    ? value.filter((p) => typeof p === "string").join("\n\n")
    : typeof value === "string"
      ? value
      : "";
  return text.trim() || null;
}

// The shape ChatGPT answers in — the one DEFAULT_PROMPT asks for — a profile
// object rather than the older CONTACT/SUMMARY arrays:
//
//   const resume = {
//     name, title,
//     contact: { email, phone, linkedin, location },
//     resume: { summary, skills: [...],
//               experience: [{ company, position, location, duration, content: [...] }],
//               education: [{ degree, school, year }],
//               certifications?: [...] },
//     cover_letter: "…"
//   };
//
// Turned into the array shape here, so the rest of the parser, the builder
// and every template work from one shape. An object that is already in the
// array shape (it has SUMMARY) is returned as it is.
function fromProfileShape(d) {
  if (!d || typeof d !== "object" || typeof d.SUMMARY === "string") return d;
  const r = d.resume && typeof d.resume === "object" && !Array.isArray(d.resume) ? d.resume : d;
  if (typeof r.summary !== "string") return d;

  const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const list = (v) => (Array.isArray(v) ? v : []);
  const contact = d.contact || r.contact || {};

  return {
    // [name, headline, ...the contact line], the order every template uses.
    CONTACT: [
      str(d.name ?? r.name),
      str(d.title ?? r.title),
      ...[contact.location, contact.phone, contact.email, contact.linkedin ?? contact.website].map(str)
    ],
    SUMMARY: r.summary,
    SKILLS: list(r.skills),
    EXPERIENCE: list(r.experience).map((e) => [
      str(e.company),
      str(e.position ?? e.title ?? e.role),
      str(e.location),
      str(e.duration ?? e.dates),
      ...list(e.content ?? e.bullets).map(str)
    ]),
    CERTIFICATIONS: list(r.certifications ?? d.certifications).map((c) => (typeof c === "string" ? c : str(c?.name))),
    // A degree comes as one string ("Bachelor of Science in X"), so it fills
    // the degree slot and leaves the field empty.
    EDUCATION: list(r.education).map((e) => [str(e.school), [[str(e.degree), str(e.field)]], str(e.year ?? e.duration)]),
    // cover_letter beside "resume", where the prompt asks for it — or inside it.
    coverletter: coverLetterOf(d) ?? coverLetterOf(r),
    // How well the resume fits the job, as the model scores it: shown on the
    // job's row, not put on the resume.
    atsScore: d.ATS_score ?? d.ats_score ?? r.ATS_score ?? r.ats_score
  };
}

function parseModelAnswer(raw) {
  const src = stripFence(String(raw));

  // A cover letter in a declaration of its own, after the resume object:
  // `const coverletter = "…"`, as the older prompt asked, or cover_letter /
  // coverLetter.
  let coverletter = null;
  for (const name of ["coverletter", "cover_letter", "coverLetter"]) {
    const ci = declarationValueAt(src, name);
    if (ci !== -1 && QUOTES[src[ci]]) {
      coverletter = readStringLiteral(src, ci).value.trim() || null;
      break;
    }
  }

  let data = null;
  let declared = false;

  const ri = declarationValueAt(src, "resume");
  if (ri !== -1 && src[ri] === "{") {
    declared = true;
    const end = findMatchingBracket(src, ri);
    if (end !== -1) data = parseObjectLiteral(src.slice(ri, end + 1));
  }

  // Tolerated: the answer is a bare object rather than a `const resume`, as
  // the profile shape below usually is — maybe behind another name
  // (`const data = {`) or with a trailing semicolon. The first complete
  // object in the answer is read.
  if (!data && !declared) {
    const open = src.indexOf("{");
    const end = open === -1 ? -1 : findMatchingBracket(src, open);
    if (end !== -1) data = parseObjectLiteral(src.slice(open, end + 1));
  }

  if (!data) {
    // Two different problems, fixed in two different places, so they get two
    // different messages.
    throw new Error(
      declared
        ? "found `const resume` but could not read its object"
        : "the answer has no resume object — the prompt has to ask for one"
    );
  }

  data = fromProfileShape(data);

  if (typeof data.SUMMARY !== "string" || !data.SUMMARY.trim()) {
    throw new Error("the answer has no SUMMARY string");
  }

  // A cover letter written as a key of the object instead of its own const —
  // cover_letter in the shape the prompt asks for.
  if (!coverletter) coverletter = coverLetterOf(data);

  const strings = (a) =>
    Array.isArray(a) ? a.filter((s) => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [];

  // Each role is [company, title, location, dates, ...bullets]; split here so
  // the builder and the panel read named parts, not positions.
  // Positional: a blank field keeps its place, so "" for the dates cannot
  // pull the first bullet into the dates slot.
  const fields = (a) => (Array.isArray(a) ? a.map((s) => (typeof s === "string" ? s.trim() : "")) : []);

  const EXPERIENCE = (Array.isArray(data.EXPERIENCE) ? data.EXPERIENCE : []).map((entry) => {
    const parts = fields(entry);
    // The older shape put both in one "location | dates" string. Recognised
    // by that separator and by what follows being a sentence, not a date.
    if (/\s\|\s/.test(parts[2] || "") && (parts[3] || "").length > 40) {
      const [location, dates] = parts[2].split(/\s\|\s/);
      parts.splice(2, 1, location.trim(), dates.trim());
    }
    const [company = "", role = "", location = "", dates = "", ...bullets] = parts;
    return { company, role, location, dates, bullets: bullets.filter(Boolean) };
  });

  // [degree, field] -> { degree, field }; a bare string is a degree alone.
  const degreeOf = (d) =>
    Array.isArray(d) ? { degree: fields(d)[0] || "", field: fields(d)[1] || "" } : { degree: String(d).trim(), field: "" };

  // A period: "2016", "2015 – 2018", "Aug 2016", "Expected May 2027",
  // "2019 - Present" — short, with a year or "present" in it. Also a bare
  // number, which a model may write for a year.
  const isPeriod = (v) =>
    typeof v === "number" ||
    (typeof v === "string" && v.trim().length <= 30 && /\b(?:19|20)\d{2}\b|\bpresent\b/i.test(v));

  // Each school is [school, [[degree, field], ...], year]. Models drift from
  // that, so the parts are found by what they are rather than where they sit:
  // the school is the first string, the period is the last item that reads as
  // one, and everything else is a degree — a [degree, field] pair, a list of
  // them, or a plain "degree" string. That reads the intended shape and also
  // [school, [d, f], [d, f], year], [school, year, [[d, f]]] and the older
  // [school, "degree", year].
  const EDUCATION = (Array.isArray(data.EDUCATION) ? data.EDUCATION : []).map((entry) => {
    const parts = Array.isArray(entry) ? [...entry] : [];
    const school = typeof parts[0] === "string" ? parts.shift().trim() : "";
    let at = -1;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (isPeriod(parts[i])) {
        at = i;
        break;
      }
    }
    // Nothing reads as a date: fall back to where the shape puts it, the last
    // item, when that is a string after at least one degree.
    if (at === -1 && parts.length >= 2 && typeof parts[parts.length - 1] === "string") at = parts.length - 1;
    const year = at === -1 ? "" : String(parts.splice(at, 1)[0]).trim();

    const degrees = [];
    for (const p of parts) {
      if (Array.isArray(p) && p.some(Array.isArray)) degrees.push(...p.filter(Array.isArray));
      else if (Array.isArray(p) || (typeof p === "string" && p.trim())) degrees.push(p);
    }
    return {
      school,
      degrees: degrees.map(degreeOf).filter((d) => d.degree || d.field),
      year
    };
  });

  return {
    CONTACT: strings(data.CONTACT),
    SUMMARY: data.SUMMARY.trim(),
    SKILLS: strings(data.SKILLS),
    EXPERIENCE,
    EDUCATION,
    CERTIFICATIONS: strings(data.CERTIFICATIONS),
    coverletter,
    atsScore: data.atsScore == null ? "" : String(data.atsScore).trim()
  };
}

// ---------------------------------------------------------------------------
// Style preview
//
// A template filled exactly the way a job's resume is — buildResumeHtml, from
// an answer in the shape the prompt asks ChatGPT for — so the preview is what
// a job built with that style will look like. The data is the newest resume
// actually generated for the profile being previewed, so it reads as that
// profile's own; until there is one, the sample answer below, read by the
// same parser a real answer is.
// ---------------------------------------------------------------------------

const PREVIEW_SAMPLE_ANSWER = `const resume = {
  "CONTACT": ["Alex Morgan", "Senior Software Engineer", "Austin, TX 78701", "(512) 555-0142", "alex.morgan@example.com", "https://linkedin.com/in/alex-morgan"],
  "SUMMARY": "Software engineer with nine years building data-heavy web platforms, from ingestion pipelines to the dashboards that read them. Leads small teams through design, delivery and on-call, and cares about systems that stay fast and boring at scale.",
  "SKILLS": [
    "Languages: TypeScript, Python, Go, SQL",
    "Frameworks: React, Node.js, FastAPI, Django",
    "Cloud & Data: AWS, PostgreSQL, Kafka, Snowflake, Terraform"
  ],
  "EXPERIENCE": [
    ["Northwind Analytics", "Senior Software Engineer", "Austin, TX", "Mar 2021 – Present",
      "Led a team of five rebuilding the reporting pipeline on Kafka and Snowflake, cutting report latency from hours to minutes.",
      "Designed the multi-tenant permissions model now used by every product surface.",
      "Mentored four engineers through promotion to mid and senior levels."],
    ["Contoso Health", "Software Engineer II", "Remote", "Jun 2018 – Feb 2021",
      "Built the patient-scheduling API serving 2M requests a day at a p99 under 120 ms.",
      "Moved deployments to Terraform and blue-green releases, ending weekend release windows."],
    ["Fabrikam Labs", "Software Engineer", "Dallas, TX", "Aug 2016 – May 2018",
      "Shipped the React rewrite of the customer portal, raising its conversion rate by 18%.",
      "Wrote the integration test suite that gated every merge to main."]
  ],
  "CERTIFICATIONS": ["AWS Certified Solutions Architect – Associate"],
  "EDUCATION": [
    ["University of Texas at Austin", [["Bachelor of Science (B.S.)", "Computer Science"]], "2012 – 2016"]
  ]
};`;

// The shape parseModelAnswer gives today. A resume stored by an older build
// can be in an older one, and is passed over rather than previewed half-built.
const buildable = (d) =>
  typeof d?.SUMMARY === "string" &&
  ["CONTACT", "SKILLS", "EXPERIENCE", "EDUCATION", "CERTIFICATIONS"].every((k) => Array.isArray(d[k])) &&
  d.EXPERIENCE.every((e) => Array.isArray(e?.bullets)) &&
  d.EDUCATION.every((e) => Array.isArray(e?.degrees));

// The newest resume built for this profile, or null. Jobs are kept oldest
// first, each with one resume per profile it was written for (`results`).
// Another profile's resume is never used: a style is previewed as its own
// profile's resume will look, so it is filled with that profile's data or,
// until there is some, the sample.
async function latestGenerated(profileId) {
  const { jobs = [] } = await chrome.storage.local.get("jobs");
  for (let i = jobs.length - 1; i >= 0; i--) {
    const built = (jobs[i].detail?.results || []).find(
      (r) => r.profileId === profileId && r.resume?.ok && buildable(r.resume.data)
    );
    if (built) {
      return { data: built.resume.data, from: [jobs[i].company, jobs[i].title].filter(Boolean).join(" — ") };
    }
  }
  return null;
}

// `html` is a template still being written in a profile's editor; without
// it, `style` names one the profile can pick. Answers with the filled
// document and what the builder had to say about the template: the holes Add
// new would refuse it for, and the parts it had to leave as they were.
async function previewStyle({ profileId, html, style }) {
  const styleWarnings = [];
  const template =
    typeof html === "string" ? html : await loadTemplate(style, profileId, (msg) => styleWarnings.push(msg));
  const latest = await latestGenerated(profileId);
  const built = buildResumeHtml(template, latest?.data ?? parseModelAnswer(PREVIEW_SAMPLE_ANSWER));
  return {
    ok: true,
    html: built.html,
    from: latest?.from ?? null,
    missing: missingHoles(template),
    // Only the warnings about the template: ones about the data — a role
    // count, a role without bullets — say nothing about the layout. The style
    // ones go first — a wrong style is worth noticing before anything else.
    warnings: [...styleWarnings, ...built.warnings.filter((w) => /template/.test(w))]
  };
}

// ---------------------------------------------------------------------------
// ChatGPT, driven as a tab
//
// Auto's way of asking a question: instead of OpenAI's API, a chatgpt.com tab
// — the one already open, or one opened for this — picks the model asked
// for, types the prompt into the composer, sends it, waits for the answer to
// finish streaming, and reads it back. No key, but that tab has to be open
// (or openable) and signed in; nothing here signs it in.
//
// The typing, sending and waiting all happen inside the page itself
// (CHATGPT_AUTOMATION_FN, run there by chrome.scripting.executeScript) rather
// than as a back-and-forth with the service worker, since the service worker
// can be killed for being idle while the page keeps running regardless.
// ---------------------------------------------------------------------------

const CHATGPT_URL = "https://chatgpt.com/";
const CHATGPT_TAB_PATTERNS = ["https://chatgpt.com/*", "https://chat.openai.com/*"];

function waitForTabLoad(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const listener = (id, changes) => {
      if (id === tabId && changes.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// The tab asked of: one already on chatgpt.com (its active tab if more than
// one is open — the one the person is actually looking at), or a new one.
async function findOrOpenChatGptTab() {
  const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_PATTERNS });
  if (tabs.length) return tabs.find((t) => t.active) || tabs[0];
  const tab = await chrome.tabs.create({ url: CHATGPT_URL, active: false });
  await waitForTabLoad(tab.id);
  return tab;
}

// Resumes are asked for 10 in a row on the same ChatGPT chat, then handed to
// a fresh one for the next 10 — rather than either one chat growing without
// bound, or a brand new one every single time. The count survives a restart
// (kept in storage, under the key below); the chat itself does not have to —
// a tab closed, navigated away, or never opened just starts the count over.
const CHATGPT_BATCH_SIZE = 10;
const CHATGPT_BATCH_KEY = "chatgptAutoBatch";

// ChatGPT's own conversation id, out of a real tab URL (confirmed live:
// https://chatgpt.com/c/<uuid-like-id>) -- null on the blank new-chat screen
// (no /c/... yet) or anywhere else on the site.
const CONVERSATION_ID_RE = /\/c\/([a-z0-9-]+)/i;
const conversationIdOf = (url) => CONVERSATION_ID_RE.exec(url || "")?.[1] || null;

async function nextChatGptBatchTab() {
  const { [CHATGPT_BATCH_KEY]: batch = null } = await chrome.storage.local.get(CHATGPT_BATCH_KEY);
  let tab = null;
  if (batch?.tabId && batch.count < CHATGPT_BATCH_SIZE) {
    try {
      const candidate = await chrome.tabs.get(batch.tabId);
      const stillChatGpt = /^https:\/\/(chat\.openai\.com|chatgpt\.com)\//.test(candidate.url || "");
      // The tab being open and on chatgpt.com is not, on its own, still "the
      // same session": the user (or anything else) may have navigated it to
      // a different conversation, back to a blank new chat, or anywhere
      // else on the site since the last ask. Any of those means the
      // conversation this batch was continuing is no longer what is
      // actually open there, so a new session is needed even though the
      // 10-ask count has not run out yet -- checked against the real,
      // current URL every time, not assumed from the count alone.
      const stillSameConversation = stillChatGpt && batch.conversationId && conversationIdOf(candidate.url) === batch.conversationId;
      if (stillSameConversation) tab = candidate;
    } catch {
      // that tab is gone — a fresh one starts the count over, below
    }
  }

  const fresh = !tab;
  const count = fresh ? 0 : batch.count;
  if (fresh) {
    tab = await findOrOpenChatGptTab();
    await chrome.tabs.update(tab.id, { url: CHATGPT_URL });
    await waitForTabLoad(tab.id);
  }

  // conversationId is filled in once this ask actually lands on a real
  // conversation (see recordBatchConversation) -- left out on a fresh
  // session rather than carried over, so a stale id from the conversation
  // just abandoned can never be compared against by mistake.
  await chrome.storage.local.set({
    [CHATGPT_BATCH_KEY]: { tabId: tab.id, count: count + 1, conversationId: fresh ? null : batch.conversationId }
  });
  return { tab, fresh };
}

// Records which real conversation this batch is now continuing, once an ask
// in it actually lands on one -- see nextChatGptBatchTab's own
// stillSameConversation check, which this is what makes possible. Best-
// effort and silent: if this never runs (the ask errored before getting
// here) or the tab has since moved on to a newer batch, the next
// nextChatGptBatchTab call simply treats that as "not the same conversation"
// and starts fresh, which is the safe outcome either way.
async function recordBatchConversation(tabId) {
  const { [CHATGPT_BATCH_KEY]: batch = null } = await chrome.storage.local.get(CHATGPT_BATCH_KEY);
  if (!batch || batch.tabId !== tabId) return;
  let url;
  try {
    ({ url } = await chrome.tabs.get(tabId));
  } catch {
    return;
  }
  const conversationId = conversationIdOf(url);
  if (!conversationId || conversationId === batch.conversationId) return;
  await chrome.storage.local.set({ [CHATGPT_BATCH_KEY]: { ...batch, conversationId } });
}

// Both run inside the ChatGPT tab itself — no closure over anything outside
// either function, since chrome.scripting.executeScript serializes each one
// to run there on its own. Split in two, rather than one function that waits
// out the whole generation itself, because the MCP connection this app talks
// to Chrome through has its own hard ceiling on how long any single call can
// run (Puppeteer's protocolTimeout, 3 minutes, which chrome-devtools-mcp
// does not expose a way to raise) — so no call this app makes can be allowed
// to take that long itself. CHATGPT_SEND_FN does the one-off setup and
// sends; CHATGPT_POLL_FN takes one quick look and reports what it sees, left
// to askChatGptTab to call again every couple of seconds for as long as
// generation is genuinely still underway — each call on its own finishes in
// well under a second, so the 3-minute ceiling is never in reach regardless
// of how long the generation as a whole takes.
//
// Selectors are ChatGPT's current markup (data-testid / role attributes);
// where that markup may have moved on, picking the model is best-effort and
// skipped rather than failing the whole run.

async function CHATGPT_SEND_FN({ prompt, sessionMode, modelLabel }) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const qs = (sel) => document.querySelector(sel);
  const qsa = (sel) => Array.from(document.querySelectorAll(sel));
  const firstMatch = (...finders) => {
    for (const find of finders) {
      try {
        const el = find();
        if (el) return el;
      } catch {
        // that way of recognizing it does not apply here — try the next
      }
    }
    return null;
  };

  async function waitFor(check, message, perTimeoutMs) {
    const until = Date.now() + perTimeoutMs;
    while (Date.now() < until) {
      const value = check();
      if (value) return value;
      await sleep(250);
    }
    throw new Error(message);
  }

  const findModelButton = () =>
    firstMatch(
      () => qs('button[aria-label="Select ChatGPT model"]'),
      () => qs('[data-testid="model-switcher-dropdown-button"]'),
      () => qsa("button").find((b) => /\bgpt-?5|\bgpt-?4|\bo3\b|\bo4\b/i.test(b.textContent || ""))
    );

  const findComposer = () =>
    firstMatch(
      () => qs("#prompt-textarea"),
      () => qs('[role="textbox"][aria-label="Ask ChatGPT"]'),
      () => qs('form [contenteditable="true"]'),
      () => qs('[contenteditable="true"]'),
      () => qs('textarea[placeholder*="Message" i], textarea[placeholder*="Ask" i]')
    );

  const findSendButton = () =>
    firstMatch(
      () => qs('[data-testid="send-button"]'),
      () => qs('button[aria-label="Send"], button[aria-label="Send message"], button[aria-label="Send prompt"]'),
      () => qs('button[aria-label*="send" i]'),
      () => qs('form button[type="submit"]')
    );

  const findAssistantTurns = () =>
    firstMatch(
      () => (qsa('[data-markdown-text-style="assistant-message"]').length ? qsa('[data-markdown-text-style="assistant-message"]') : null),
      () => (qsa('[data-message-author-role="assistant"]').length ? qsa('[data-message-author-role="assistant"]') : null)
    ) || [];

  try {
    // sessionMode is only ever passed when this is meant to land on a fresh
    // chat (see askChatGptTab/nextChatGptBatchTab) — the first resume ever,
    // or the first of each new batch of 10. Navigating the tab to CHATGPT_URL
    // got it close, but a tab already sitting on that exact URL (nothing typed
    // into it yet) does not reload for a same-URL navigation, so the SPA can
    // still be showing whatever conversation was open before. Clicking New
    // chat here is what actually guarantees a brand-new session regardless of
    // what the tab already had on screen.
    if (sessionMode) {
      try {
        const newChatButton = await waitFor(
          () =>
            firstMatch(
              () => qs('[data-testid="create-new-chat-button"]'),
              () => qs('a[aria-label="New chat"]'),
              () => qs('button[aria-label="New chat"]'),
              () => qsa("a, button").find((b) => b.textContent.trim() === "New chat")
            ),
          "New chat control not found",
          6000
        );
        newChatButton.click();
        await sleep(500);
      } catch {
        // no New chat control found — carry on with whatever chat is already open
      }

      try {
        const wanted = sessionMode === "work" ? "Work" : "Chat";
        const toggle = await waitFor(
          () => qsa("button").find((b) => b.textContent.trim() === wanted),
          "session toggle not found",
          6000
        );
        if (toggle.getAttribute("aria-pressed") !== "true") toggle.click();
        await sleep(300);
      } catch {
        // no Chat/Work toggle on this screen — carry on with whatever session it already is
      }
    }

    if (modelLabel) {
      try {
        const button = await waitFor(findModelButton, "model picker not found", 8000);
        button.click();
        const items = await waitFor(() => {
          const list = qsa('[role="menuitem"], [role="menuitemradio"], [role="option"]');
          return list.length ? list : null;
        }, "model menu did not open", 4000);
        const target = items.find((el) => el.textContent.trim().toLowerCase().includes(modelLabel.trim().toLowerCase()));
        if (target) target.click();
        else button.click(); // nothing matched the name given — close the menu, keep the current model
        await sleep(300);
      } catch {
        // the picker was not where expected — carry on with whatever model is already set
      }
    }

    const box = await waitFor(findComposer, "ChatGPT's prompt box was not found on this tab", 10000);
    box.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    const inserted = document.execCommand("insertText", false, prompt);
    if (!inserted) {
      box.textContent = prompt;
      box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
    }
    await sleep(200);

    const sendButton = await waitFor(() => {
      const b = findSendButton();
      return b && !b.disabled ? b : null;
    }, "the send button never became ready", 8000);
    const turnsBefore = findAssistantTurns().length;
    sendButton.click();

    // Left on the page for CHATGPT_POLL_FN's later, separate calls to read —
    // a plain property survives between them as long as the tab itself does.
    window.__bidbotChatgpt = { turnsBefore, lastText: "", stableTicks: 0 };
    return { ok: true };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

// One quick look at how the answer CHATGPT_SEND_FN started is doing —
// no internal wait of its own, so this always returns almost immediately
// regardless of how long generation itself is taking; askChatGptTab calls it
// again every couple of seconds for as long as that takes.
function CHATGPT_POLL_FN() {
  const qs = (sel) => document.querySelector(sel);
  const qsa = (sel) => Array.from(document.querySelectorAll(sel));
  const firstMatch = (...finders) => {
    for (const find of finders) {
      try {
        const el = find();
        if (el) return el;
      } catch {
        // that way of recognizing it does not apply here — try the next
      }
    }
    return null;
  };

  const findAssistantTurns = () =>
    firstMatch(
      () => (qsa('[data-markdown-text-style="assistant-message"]').length ? qsa('[data-markdown-text-style="assistant-message"]') : null),
      () => (qsa('[data-message-author-role="assistant"]').length ? qsa('[data-message-author-role="assistant"]') : null)
    ) || [];

  // Whether the last turn is done streaming: its own wrapper says so
  // directly and immediately where it carries that state; a visible
  // stop/stop-generating button is the fallback where it does not (that
  // button can briefly linger through a reveal animation after the text
  // itself is already final, so it is tried second, not first).
  const lastTurnState = (lastTurn) => lastTurn?.closest("[data-talvt-turn-state]")?.getAttribute("data-talvt-turn-state") || null;
  const lastTurnIsStreaming = (lastTurn) => {
    const state = lastTurnState(lastTurn);
    return state ? state !== "complete" : !!firstMatch(() => qs('[data-testid="stop-button"]'), () => qs('button[aria-label*="stop" i]'));
  };

  // ChatGPT saying generation itself failed — as opposed to this script
  // simply running out of patience, which is not the same thing and must
  // not be reported as one. An alert region is the clean signal, checked
  // page-wide; the phrases below are ChatGPT's own wording for the ways a
  // turn can fail without one, but are only looked for inside the turn being
  // answered — never page-wide, and never inside what we sent it — since a
  // job description or a resume can easily use ordinary words like "network
  // error" or "rate limit" without that being ChatGPT failing at all.
  const findExplicitError = (lastTurn) =>
    firstMatch(
      () => qs('[role="alert"]')?.textContent?.trim() || null,
      () => {
        const scope = lastTurn?.closest("[data-turn-key]");
        if (!scope) return null;
        const m = /(something went wrong[^\n]{0,120}|an error occurred[^\n]{0,120}|network error[^\n]{0,120}|too many requests[^\n]{0,120}|rate limit exceeded[^\n]{0,120}|usage limit reached[^\n]{0,120})/i.exec(
          scope.innerText || ""
        );
        return m ? m[0].trim() : null;
      }
    );

  try {
    const state = window.__bidbotChatgpt;
    if (!state) return { error: "no generation was started in this tab" };

    const turns = findAssistantTurns();
    const lastTurn = turns.length > state.turnsBefore ? turns[turns.length - 1] : null;

    const explicitError = findExplicitError(lastTurn);
    if (explicitError) return { error: `ChatGPT reported: ${explicitError}` };

    if (!lastTurn) return { done: false }; // no reply has started yet — still not a failure

    const stillGenerating = lastTurnIsStreaming(lastTurn);
    const text = (lastTurn.innerText || "").trim();
    if (!stillGenerating && text && text === state.lastText) {
      state.stableTicks += 1;
      if (state.stableTicks >= 2) return { done: true, text };
    } else {
      state.stableTicks = 0;
    }
    state.lastText = text;
    return { done: false };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

// `batch: true` (resume generation) reuses the same chat for up to
// CHATGPT_BATCH_SIZE asks before starting a fresh one (nextChatGptBatchTab);
// `batch: false` (Test connection) always starts its own fresh one and
// never touches that count, since a one-off check is not one of the 10.
// Grabs any file ChatGPT generated for its last reply (e.g. a .docx from its
// own code-interpreter tool), so a prompt asking for "a downloadable resume
// file" can hand back real file bytes instead of only prose. ChatGPT builds
// the file as an in-page Blob only once its "Download file" button is
// clicked (confirmed live: there is no plain <a href> to just read off the
// page, and the backend-api download URL it fetches is single-use-signed —
// not worth depending on over just capturing the Blob the page itself
// already assembles). Must run in the MAIN world: an isolated-world
// override of URL.createObjectURL would patch a different JS realm's URL
// than the one the page's own code calls.
async function captureChatGptAttachments(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const qsa = (sel) => Array.from(document.querySelectorAll(sel));
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      return (async () => {
        // Each [data-turn-key] wraps one whole exchange (the user's message
        // AND the assistant's reply together, confirmed live) -- not just the
        // assistant side, so the last one is simply the latest exchange, no
        // role attribute needed (data-message-author-role does not exist on
        // this ChatGPT build, confirmed live: it matched zero elements).
        const turnEls = qsa("[data-turn-key]");
        const scope = turnEls[turnEls.length - 1] || null;
        if (!scope) return { files: [] };

        // The single-file "canvas" card (e.g. a "Resume ready" reply):
        // aria-labeled buttons give both the filename and the one to click.
        const canvasCards = Array.from(scope.querySelectorAll('button[aria-label^="Open preview of "]'))
          .map((preview) => {
            const name = (preview.getAttribute("aria-label") || "").replace(/^Open preview of /, "").trim();
            let card = preview.parentElement;
            while (card && card !== scope && !card.querySelector('button[aria-label="Download file"]')) card = card.parentElement;
            const button = card?.querySelector('button[aria-label="Download file"]');
            return button ? { name, button } : null;
          })
          .filter(Boolean);

        // A bundled reply listing several files at once (e.g. "resume +
        // cover letter + structured data" together): confirmed live in two
        // different markups now, both without any aria-label on the file's
        // own button -- once as a plain "Download" button, once as just the
        // format badge ("DOCX"/"PDF"), so the button's own text is not a
        // reliable thing to match on. What both share: the button's
        // immediate parent is the one element scoped to just that file, and
        // its textContent always starts "{filename}{description}" with no
        // whitespace between them, followed by the badge/button text --
        // sometimes with a space before it, sometimes not -- so matching
        // straight through to a known extension at the very start of that
        // text, regardless of what follows, finds the real file buttons
        // either way and nothing else (every other button in a turn either
        // carries its own aria-label, which rules it out, or sits under text
        // that cannot match a filename at all). Skipped for any button
        // already claimed by the canvas-card pass above.
        const claimed = new Set(canvasCards.map((c) => c.button));
        const EXT_RE = /^([\w.-]+?\.(?:docx|doc|pdf|json|csv|xlsx|txt|zip))/i;
        const bundleCards = Array.from(scope.querySelectorAll("button"))
          .filter((b) => !claimed.has(b) && !b.getAttribute("aria-label"))
          .map((button) => {
            const m = EXT_RE.exec((button.parentElement?.textContent || "").trim());
            return m ? { name: m[1], button } : null;
          })
          .filter(Boolean);

        const cards = [...canvasCards, ...bundleCards];
        if (!cards.length) return { files: [] };

        // A file's real bytes, read from the start of the blob, checked
        // against what its extension says it should be -- confirmed live:
        // clicking one card's button does not always create exactly one new
        // Blob and nothing else (ChatGPT's own preview/thumbnail rendering
        // can create extra ones around the same moment), so "whichever Blob
        // is newest when this click's wait ends" is not reliably the one
        // this click actually produced. A record was filed with its
        // "Paulo.pdf" holding the .docx's own bytes (a ZIP, confirmed by
        // opening it) this way. Matching the bytes against the extension the
        // button's own name claims, among every Blob created since this
        // click started, finds the right one even when more than one landed
        // in the same window -- and refusing to file one that matches none
        // of them (rather than guessing the newest) is what stops a wrong
        // file from ever reaching disk under the wrong name again.
        const SIGNATURES = {
          docx: (b) => b[0] === 0x50 && b[1] === 0x4b, // ZIP ("PK..") -- .docx/.xlsx/.zip alike
          doc: (b) => b[0] === 0xd0 && b[1] === 0xcf, // the legacy OLE2 signature
          xlsx: (b) => b[0] === 0x50 && b[1] === 0x4b,
          zip: (b) => b[0] === 0x50 && b[1] === 0x4b,
          pdf: (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46, // "%PDF"
          json: (b) => {
            const c = String.fromCharCode(b[0]).trim();
            return c === "{" || c === "[" || b[0] === 0xef; // allowing a UTF-8 BOM
          }
        };
        const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name || "")?.[1] || "").toLowerCase();
        const matchesExt = (bytes, ext) => {
          const check = SIGNATURES[ext];
          return check ? check(bytes) : true; // an extension with no known signature is taken on trust
        };

        const captured = [];
        const origCreateObjectURL = URL.createObjectURL;
        URL.createObjectURL = function (obj) {
          const url = origCreateObjectURL.call(URL, obj);
          if (obj instanceof Blob) captured.push({ url, blob: obj });
          return url;
        };
        const files = [];
        try {
          for (const { name, button } of cards) {
            const before = captured.length;
            button.click();
            const start = Date.now();
            while (captured.length === before && Date.now() - start < 15000) await sleep(100);
            const freshEntries = captured.slice(before);
            if (!freshEntries.length) continue;

            const ext = extOf(name);
            const read = async (entry) => new Uint8Array(await entry.blob.arrayBuffer());
            let bytes = null;
            let matched = null;
            // Newest first -- the right Blob is almost always the last one
            // created, a stray extra just usually isn't -- but every one
            // created in this click's own window is checked rather than
            // assumed, so a same-moment stray never wins just by timing.
            for (let i = freshEntries.length - 1; i >= 0; i--) {
              const candidate = await read(freshEntries[i]);
              if (matchesExt(candidate, ext)) {
                bytes = candidate;
                matched = freshEntries[i];
                break;
              }
            }
            if (!bytes) continue; // nothing captured in this window was actually a `name`-shaped file -- better to skip it than file it under the wrong name

            let bin = "";
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            files.push({ name, mimeType: matched.blob.type || "application/octet-stream", size: bytes.length, base64: btoa(bin) });
          }
        } finally {
          URL.createObjectURL = origCreateObjectURL;
        }
        return { files };
      })();
    }
  });
  return results?.[0]?.result?.files || [];
}

async function askChatGptTab(prompt, { sessionMode = "", modelLabel = "", timeoutMs = 120000, batch = false, signal, instructions = "" } = {}) {
  let tab;
  let freshSession;
  try {
    if (batch) {
      ({ tab, fresh: freshSession } = await nextChatGptBatchTab());
    } else {
      tab = await findOrOpenChatGptTab();
      freshSession = !!sessionMode;
      // The Chat/Work toggle only shows on ChatGPT's own new-chat screen, not
      // once a conversation has started — so picking a session means landing
      // on a fresh one first, in the tab found or opened above.
      if (sessionMode) {
        await chrome.tabs.update(tab.id, { url: CHATGPT_URL });
        await waitForTabLoad(tab.id);
      }
    }
  } catch (err) {
    return { ok: false, error: `could not open ChatGPT (${err?.message || err})` };
  }

  // `instructions` (the profile's own prompt/master-resume preamble) is only
  // typed once per chat -- on the message that actually starts it (a fresh
  // batch tab every CHATGPT_BATCH_SIZE asks, see nextChatGptBatchTab, or any
  // explicit sessionMode pick, which always lands on a new chat above).
  // Every later ask in that same chat sends only `prompt` itself (the job
  // description): ChatGPT already has the instructions from turn one, and
  // re-typing them every time would only cost tokens and time for nothing a
  // continuing conversation needs repeated.
  const textToSend = instructions && freshSession ? `${instructions}\n\n${prompt}` : prompt;

  let sendResults;
  try {
    sendResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: CHATGPT_SEND_FN,
      // The Chat/Work toggle is only tried on a fresh chat — on a chat this
      // batch is continuing, it is not there to find, so asking for it would
      // only cost a few seconds finding out. The model is still picked every
      // time: ChatGPT's own model picker stays reachable mid-conversation.
      args: [{ prompt: textToSend, sessionMode: freshSession ? sessionMode : "", modelLabel }]
    });
  } catch (err) {
    return { ok: false, error: `could not run in the ChatGPT tab (${err?.message || err}) — is it open and loaded?` };
  }
  const sent = sendResults?.[0]?.result;
  if (!sent) return { ok: false, error: "the ChatGPT tab gave no answer" };
  if (sent.error) return { ok: false, error: sent.error };

  // Checked every couple of seconds rather than awaited inside one call: see
  // the comment above CHATGPT_SEND_FN/CHATGPT_POLL_FN for why no single call
  // to the tab can be allowed to run as long as generation itself may.
  // Generation can legitimately take minutes — that is not a failure, so
  // nothing here times it out just for running long; timeoutMs is a sanity
  // cap only (in case the tab itself has hung), not the normal way this ends.
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (signal?.aborted) return { ok: false, stopped: true };
    await sleep(2000);
    if (signal?.aborted) return { ok: false, stopped: true };
    let pollResults;
    try {
      pollResults = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: CHATGPT_POLL_FN });
    } catch (err) {
      return { ok: false, error: `could not check the ChatGPT tab (${err?.message || err})` };
    }
    const poll = pollResults?.[0]?.result;
    if (!poll) return { ok: false, error: "the ChatGPT tab gave no answer" };
    if (poll.error) return { ok: false, error: poll.error };
    if (poll.done) {
      if (!poll.text) return { ok: false, error: "ChatGPT returned an empty answer" };
      // Best-effort, both of these: a reply with no generated file just
      // returns text as before, and a batch tab that has now landed on a
      // real conversation records which one -- see nextChatGptBatchTab's own
      // stillSameConversation check -- but neither failing should ever sink
      // an otherwise-successful answer.
      if (batch) {
        try {
          await recordBatchConversation(tab.id);
        } catch {}
      }
      let files = [];
      try {
        files = await captureChatGptAttachments(tab.id);
      } catch {}
      return files.length ? { ok: true, text: poll.text, files } : { ok: true, text: poll.text };
    }
  }
  return { ok: false, error: `ChatGPT did not finish answering within the ${Math.round(timeoutMs / 1000)}s safety limit` };
}

// What the bot app's Model dropdown is actually populated from: the live
// text of every entry in whatever ChatGPT tab is already open's own model
// picker, read the same way CHATGPT_SEND_FN's modelLabel matching does
// later, rather than a hand-maintained list that goes stale the moment
// OpenAI renames or retires a tier (confirmed live: the "gpt-4o-mini" this
// app shipped with had already stopped existing in ChatGPT's own menu).
// Opens the picker just long enough to read it, then closes it again without
// selecting anything -- same as CHATGPT_SEND_FN's own "nothing matched"
// fallback.
async function listChatGptModels() {
  let tab;
  try {
    tab = await findOrOpenChatGptTab();
  } catch (err) {
    return { ok: false, error: `could not open ChatGPT (${err?.message || err})` };
  }
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const qs = (sel) => document.querySelector(sel);
        const qsa = (sel) => Array.from(document.querySelectorAll(sel));
        const firstMatch = (...finders) => {
          for (const find of finders) {
            try {
              const el = find();
              if (el) return el;
            } catch {
              // that way of recognizing it does not apply here — try the next
            }
          }
          return null;
        };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const findModelButton = () =>
          firstMatch(
            () => qs('button[aria-label="Select ChatGPT model"]'),
            () => qs('[data-testid="model-switcher-dropdown-button"]'),
            () => qsa("button").find((b) => /\bgpt-?5|\bgpt-?4|\bo3\b|\bo4\b/i.test(b.textContent || ""))
          );
        return (async () => {
          const button = findModelButton();
          if (!button) return { error: "ChatGPT's model picker was not found on this tab" };
          button.click();
          await sleep(500);
          const names = qsa('[role="menuitem"], [role="menuitemradio"], [role="option"]')
            .map((el) => el.textContent.trim())
            .filter(Boolean);
          button.click(); // close the menu again without selecting anything
          return { models: [...new Set(names)] };
        })();
      }
    });
  } catch (err) {
    return { ok: false, error: `could not run in the ChatGPT tab (${err?.message || err}) — is it open and loaded?` };
  }
  const result = results?.[0]?.result;
  if (!result) return { ok: false, error: "the ChatGPT tab gave no answer" };
  if (result.error) return { ok: false, error: result.error };
  return { ok: true, models: result.models };
}

// ---------------------------------------------------------------------------
// Resume generation
//
// Runs only for jobs /get-item said it does not have. Like the POSTs, this is
// made from the service worker: the key never touches the page, and there is
// no CORS to satisfy.
// ---------------------------------------------------------------------------

// generateResume's actual ChatGPT call now happens on the server (see
// ai.js) — the only thing still done here with api.openai.com directly is
// Test Connection, below, checking a key the user is actively typing.
const OPENAI_CHAT_ENDPOINT = "https://api.openai.com/v1/chat/completions";

// completeChat (the extension's own direct-OpenAI/writer.apiKey call) was
// removed here: generateResume now gets the finished text from the server's
// GENERATE_CONTENT appRequest instead, so the API key never has to reach
// this extension at all (see ai.js on the backend). Test Connection, below,
// is a separate, still-local feature -- the extension's own ChatGPT Settings
// panel checking a key the user is about to type, before anything is saved
// anywhere -- and keeps using the key the user is actively testing.

// Test Connection's own fixed round trip.
const TEST_MESSAGE = "Hello, GPT. can you receive this message? if you received data, reply OK or not reply NOT";
// Not a fixed "give up after N seconds" — a reasoning model can genuinely
// take minutes to answer even this one short test message, so this waits for
// the real answer instead of cutting it off early; it only exists so a
// connection that's genuinely gone eventually gives up.
const CHAT_TEST_TIMEOUT_MS = 10 * 60 * 1000;

async function testConnection(apiKey, model) {
  apiKey = String(apiKey || "").trim();
  model = String(model || "").trim();
  if (!apiKey) return { ok: false, error: "no API key given" };
  if (!model) return { ok: false, error: "no model given" };
  try {
    const res = await fetch(OPENAI_CHAT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: TEST_MESSAGE }] }),
      signal: AbortSignal.timeout(CHAT_TEST_TIMEOUT_MS)
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${data?.error?.message || res.statusText}` };
    const reply = data?.choices?.[0]?.message?.content?.trim();
    if (!reply) return { ok: false, error: "the model returned an empty answer" };
    return { ok: true, reply, model: data?.model || model };
  } catch (err) {
    return {
      ok: false,
      error:
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? `no response in ${CHAT_TEST_TIMEOUT_MS / 1000}s`
          : `${err?.message || err}`
    };
  }
}

// `onStage` hears "waiting" as the request goes out and "building" once the
// answer is back and being laid into the template — the two halves of the
// wait the panel shows against the job.
async function generateResume(profile, detail, signal, onStage = () => {}) {
  // The model is given the readable text, not the markup: the HTML is chrome
  // it would have to pay tokens to ignore. The markup still goes to job_des.
  const description = detail.descriptionText;
  if (!description) {
    return { ok: false, skipped: true, error: "no description was read from the page" };
  }

  // Which prompt, master resume, API key and method apply — and the actual
  // ChatGPT call itself — are the server's job now: the key never reaches
  // this extension (see ai.js on the backend). Only the resume *style*
  // template stays local, since it's this profile's own saved markup, not
  // server-owned data.
  onStage("waiting");
  const genReply = await sendServerRequest({ type: "GENERATE_CONTENT", profileName: profile.name, descriptionText: description }, { signal });
  if (genReply.stopped) return { stopped: true };
  if (!genReply.ok) return genReply;
  const text = genReply.text;

  onStage("building");
  let template;
  const styleWarnings = [];
  try {
    template = await loadTemplate(profile.resumeStyle, profile.id, (msg) => styleWarnings.push(msg));
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  let parsed;
  try {
    parsed = parseModelAnswer(text);
  } catch (err) {
    // Confirmed live: a profile's own prompt can get ChatGPT to answer by
    // generating the resume as a downloadable file directly (a "Resume
    // ready" canvas reply, plain prose describing the attached .docx, no
    // JSON at all) instead of this app's usual structured-JSON contract.
    // When that happens the file genReply.files already carries IS the
    // resume -- there is nothing to build a page from, and nothing actually
    // wrong to report, so this is not the failure the empty catch below is.
    if (genReply.files?.length) {
      // ChatGPT can also generate a separately named cover letter file in the
      // same reply (confirmed live, e.g. "..._Cover_Letter.pdf") alongside
      // the resume's own file(s) -- storeSubmission on the backend already
      // splits and files them separately by that same name check. The
      // warning here should say so rather than always claiming there is no
      // cover letter, which stopped being true once a profile's prompt asks
      // ChatGPT for one.
      const hasCover = genReply.files.some((f) => /cover/i.test(f.name || ""));
      return {
        ok: true,
        html: null,
        coverletter: null,
        data: null,
        raw: text,
        // Not `warnings` -- nothing here is wrong, this is just a different,
        // equally successful path to the same result, and the panel colors
        // `warnings` red. See the "saved"-styled `notes` case in
        // appendOutcomes (sidepanel.js).
        notes: [
          hasCover
            ? "ChatGPT generated the resume and cover letter as files directly (not the usual JSON) — filing them as-is."
            : "ChatGPT generated the resume as a file directly (not the usual JSON) — filing that file as-is, with no cover letter."
        ],
        model: genReply.model,
        files: genReply.files
      };
    }
    // Keep the raw answer on the result so a malformed reply can be read in
    // the panel instead of only being described.
    return { ok: false, error: err.message, raw: text };
  }

  const { html, warnings } = buildResumeHtml(template, parsed);
  warnings.unshift(...styleWarnings);
  if (!parsed.coverletter) warnings.push("no cover letter in the answer (cover_letter)");

  return {
    ok: true,
    html,
    coverletter: parsed.coverletter,
    data: parsed,
    raw: text,
    warnings,
    model: genReply.model,
    // Only present when ChatGPT's own reply (the "auto"/ChatGPT-tab method)
    // included a generated, downloadable file -- see captureChatGptAttachments
    // in this same file and storeSubmission on the backend, which saves it
    // and converts it to a PDF alongside the resume this app renders itself.
    files: genReply.files || []
  };
}

// ---------------------------------------------------------------------------
// The models the API key can use
//
// What the Model list under ChatGPT Settings offers: OpenAI's own answer to
// "which models can this key use" (GET /v1/models), cut down to the ones that
// can write a resume here — text models that answer Chat Completions. Newest
// first, and the dated snapshots (gpt-4o-2024-08-06) apart from the names
// that always point at the latest. Kept in storage with the key's last four
// characters, so the panel can show it again without asking, and knows when
// the key has changed under it.
// ---------------------------------------------------------------------------

const OPENAI_MODELS_ENDPOINT = "https://api.openai.com/v1/models";
// How long to wait for api.openai.com before giving up.
const TEST_TIMEOUT_MS = 20000;

// Text models, by family: gpt-…, chatgpt-…, and the o-series (o3, o4-mini).
const WRITES_TEXT = /^(gpt-|chatgpt-|o\d)/i;
// …less the ones that are not for this: speech, images, embeddings,
// moderation, search, the older completions-only "instruct", agents and code
// models, and the "pro" models, which only answer the Responses API.
const NOT_FOR_WRITING =
  /audio|realtime|tts|transcribe|whisper|embedding|image|dall-e|moderation|search|instruct|computer-use|codex|sora|deep-research|-pro\b/i;
// A pinned snapshot: a date (or an old four-digit release) at the end.
const SNAPSHOT = /-(\d{4}-\d{2}-\d{2}|\d{4})$/;

async function listModels(apiKey) {
  apiKey = String(apiKey || "").trim();
  if (!apiKey) return { ok: false, error: "no API key given" };

  try {
    const res = await fetch(OPENAI_MODELS_ENDPOINT, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS)
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null; // not JSON; the status still tells us what happened
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${data?.error?.message || res.statusText}` };

    const all = Array.isArray(data?.data) ? data.data : [];
    const usable = all
      .filter((m) => typeof m?.id === "string" && WRITES_TEXT.test(m.id) && !NOT_FOR_WRITING.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id));
    const list = {
      models: usable.filter((m) => !SNAPSHOT.test(m.id)).map((m) => m.id),
      snapshots: usable.filter((m) => SNAPSHOT.test(m.id)).map((m) => m.id),
      total: all.length,
      loadedAt: Date.now(),
      keyEnd: apiKey.slice(-4)
    };
    await chrome.storage.local.set({ openaiModels: list });
    console.log(`[jobright] ← OpenAI models: ${list.models.length} + ${list.snapshots.length} snapshot(s) of ${list.total}`);
    return { ok: true, ...list };
  } catch (err) {
    return {
      ok: false,
      error:
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? `no response in ${TEST_TIMEOUT_MS / 1000}s`
          : `${err?.message || err} — is api.openai.com reachable?`
    };
  }
}

// ---------------------------------------------------------------------------
// Sending a job to the collector
// ---------------------------------------------------------------------------

// The cover letter goes out wrapped in a <textarea> so it drops straight into
// a form on the other side.
//
// Escaped on the way in. Textarea content is RCDATA: a literal "</textarea>"
// in the letter would close the element early and spill the rest as markup,
// and character references are decoded on parse, so escaping round-trips back
// to the original text.
const wrapCoverLetter = (text) =>
  text ? `<textarea>${escapeHtml(text)}</textarea>` : null;

// One profile's resume for a job: the job's own description, that profile's
// resume and cover letter, filed under that profile's tab (`user`).
async function saveJob(job, detail, resume, signal, user) {
  const payload = {
    // The card's own href, normally — except on ZipRecruiter, where the
    // card's own link does not reliably resolve as the job's own page on a
    // fresh visit. There, the job's real link is only known once it has
    // actually been read: the address the browser is left on once the card
    // is clicked and its description comes up (detail.url), or, on
    // LinkedIn, the real employer-site address decoded out of the "Apply on
    // company website" link (detail.applyUrl) — see readInPane in
    // content-ziprecruiter.js and content-linkedin.js, catchUrlOf above, and
    // the matching line in sidepanel.js's addDetail.
    job_url: catchUrlOf(job, detail),
    job_des: detail.descriptionHtml,
    resume: resume?.html ?? null,
    coverletter: wrapCoverLetter(resume?.coverletter),
    company: job.company,
    job_title: job.title,
    // How well the model scored this resume against the job description —
    // shown on the dashboard now too, not only on the feed card.
    ats_score: resume?.data?.atsScore || null,
    // Any file ChatGPT itself generated alongside its reply -- see
    // generateResume/captureChatGptAttachments. Omitted (undefined, not an
    // empty array) rather than sent as [] every time, since most resumes
    // carry none and there is no reason to grow every payload for it.
    generated_files: resume?.files?.length ? resume.files : undefined,
    user
  };

  try {
    const { res, data } = await postJson(saveEndpoint(), payload, signal);
    if (res.ok) return { ok: true, status: res.status };
    // The collector's own error body, when it sends one — a bare status code
    // on a 500 says nothing about which part of the payload it choked on.
    const detailMsg = data?.error?.message || data?.error || data?.message || data?.detail;
    const error = detailMsg ? `HTTP ${res.status} — ${detailMsg}` : `HTTP ${res.status} ${res.statusText}`;
    return { ok: false, status: res.status, error };
  } catch (err) {
    if (signal?.aborted) return { ok: false, stopped: true, error: STOPPED };
    return { ok: false, error: describeFetchError(err, saveEndpoint()) };
  }
}

// ---------------------------------------------------------------------------
// A job typed in by hand
//
// Manual mode is the queue's pass -- duplicate check, then generate and save
// for each profile picked -- with the two things visitJob would have read off
// the page handed over instead. As on the feed, a profile whose tab already
// holds the job is counted out at the check, and a job every one of them
// holds goes no further. Nothing here opens a tab or touches the feed, so it can be used
// while a run is streaming, and Stop (which aborts the run signal) does not
// reach it: this pass carries no signal, only generateResume's own timeout.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Catch Job — reading the job the user is looking at, for a profile reached
// through the connector extension. The same idea as
// desktop-app/src/mcp-browser.js's catchJob() (a CDP connection's own
// version, used for a profile connected the older way), kept in step by
// hand: an extension and the Node app can't share a file across that
// boundary, so the reading functions themselves are duplicated there,
// verbatim, for whichever of these also has a CDP-mode reader.
//
// LinkedIn is read directly. Everything else here exists because of
// workremotely.eu: it is an aggregator whose own listing pages carry no job
// description at all — only "Apply", which lands on the employer's real
// application page, hosted on whichever ATS that employer happens to use.
// Sampling its own "Apply" links turned up six: Greenhouse, Ashby, Recruitee,
// Teamtailor, Breezy, and Remote's own apply.remote.com (for jobs at Remote
// itself) — each with its own page shape, so each gets its own reader below,
// matched by hostname. A reader is added here once, and every job board that
// happens to route through that same ATS benefits, not just workremotely.eu.
// ---------------------------------------------------------------------------

// Each entry: `match(url)` says whether a tab is this site's kind of job
// page; `read` runs inside that tab via chrome.scripting.executeScript, so —
// like readLinkedInJob always has — it can use nothing from this file's own
// scope: no closures, no imports, pure DOM/document/location only.
const JOB_READERS = [
  {
    name: "LinkedIn",
    match: (url) => {
      try {
        const { hostname, pathname } = new URL(url);
        return /(^|\.)linkedin\.com$/.test(hostname) && pathname.startsWith("/jobs");
      } catch {
        return false;
      }
    },
    // The description is all in the page even while "… more" shows only its
    // start. Works on both a direct /jobs/view/ visit and the search-results
    // page's own right-hand pane — the heading can be an h1, h2 or h3 on
    // either, confirmed live against the real, signed-in search-results
    // layout (content-linkedin.js's descriptionBox() uses the same h1,h2,h3
    // search for exactly that reason; an h2-only search missed it there,
    // which is what this reader did before — "the tab shows no job yet"
    // even with a job plainly open and its description showing).
    read: async function readLinkedInJob() {
      const text = (el) => (el?.innerText || "").trim();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const heading = [...document.querySelectorAll("h1, h2, h3")].find((h) => text(h) === "About the job");

      let box = document.querySelector("#job-details");
      for (let el = heading; el && !box; el = el.parentElement) {
        box = el.querySelector('[data-testid="expandable-text-box"]');
      }
      let description = text(box);
      for (let el = heading; el && !description; el = el.parentElement) {
        if (text(el).length > text(heading).length) description = text(el).slice(text(heading).length).trim();
      }

      // document.title only reflects the job on a direct /jobs/view/ visit —
      // "AI Data Engineer III | Rimini Street | LinkedIn" there (unread
      // messages put "(3) " in front). On the search-results page's own
      // two-pane layout (always a currentJobId= URL) it never changes from
      // the search's own query text no matter which job is open in the pane,
      // confirmed live (document.title stayed `"data engineer" | LinkedIn`
      // after opening a real posting) — that silently produced an empty
      // company and the search query itself as the title. The title there is
      // instead a `/jobs/view/` link inside the pane (the same address this
      // reader's own url falls back to for Easy Apply) — but that lookup has
      // to stay scoped to the two-pane layout: tried against the whole
      // document it also matches unrelated same-shaped links elsewhere on
      // the page (a "similar jobs" card, an "I'm interested" button) —
      // confirmed live on a direct /jobs/view/ visit, where it silently
      // picked up one of those instead of the real title that document.title
      // already has correctly there. The company's `a[href*="/company/"]`
      // link doesn't have that problem (every layout has at most one, right
      // by the title) so it's always preferred over document.title parsing.
      // Clicking a card swaps the pane in asynchronously — reading right away
      // (e.g. Catch Job pressed immediately after the click) can land before
      // the new job's title link has rendered, confirmed live: an empty
      // titleLink search right after a click, same page, same job already
      // showing in the pane once waited for. A clean empty-string read at
      // that instant would silently fall through to the document.title
      // fallback below, which is itself still the *previous* job's text (or
      // the search query, on this layout) at that same instant — giving a
      // wrong title that isn't even the right fallback. Give the pane a
      // moment to catch up before deciding there's really no title link.
      const onSearchResultsPane = !!new URLSearchParams(location.search).get("currentJobId");
      let titleLink = null;
      if (onSearchResultsPane) {
        const deadline = Date.now() + 4000;
        do {
          titleLink = [...document.querySelectorAll('a[href*="/jobs/view/"]')].find((a) => text(a));
          if (titleLink) break;
          await sleep(150);
        } while (Date.now() < deadline);
      }
      const companyLink = document.querySelector('a[href*="/company/"]');
      let company = text(companyLink);
      let title = text(titleLink);
      if (!title || !company) {
        const parts = document.title.replace(/^\(\d+\)\s*/, "").split(" | ");
        if (parts.at(-1) === "LinkedIn") parts.pop();
        // Company already known from the DOM (the common case once the
        // titleLink lookup above is scoped off): still drop it from the
        // parts before falling back for the title, so "{title} | {company}"
        // doesn't end up as the whole fallback title.
        if (parts.length > 1 && parts.at(-1) === company) parts.pop();
        if (!company) company = parts.length > 1 ? parts.pop() : "";
        if (!title) title = parts.join(" | ").trim();
      }

      // The real catch: the employer's own address, decoded out of the
      // "Apply on company website" link's href — see content-linkedin.js's
      // own header comment for how this was found live. Null on an Easy
      // Apply posting (nothing external to decode), where the LinkedIn
      // page itself is the only address there is.
      let applyUrl = null;
      const applyLink = document.querySelector('a[href*="/safety/go/"], a[aria-label*="apply on company website" i]');
      if (applyLink) {
        try {
          applyUrl = new URL(applyLink.getAttribute("href"), location.href).searchParams.get("url") || null;
        } catch {
          applyUrl = null;
        }
      }

      const id = new URLSearchParams(location.search).get("currentJobId") || /\/jobs\/view\/(\d+)/.exec(location.pathname)?.[1];
      const linkedinUrl = id ? `https://www.linkedin.com/jobs/view/${id}/` : "";
      return {
        visible: document.visibilityState === "visible",
        company,
        title,
        url: applyUrl || linkedinUrl,
        // The "… more" button sits inside the text box.
        description: description.replace(/\s*…\s*more$/, "").replace(/\n{3,}/g, "\n\n")
      };
    }
  },
  {
    name: "Greenhouse",
    match: (url) => {
      try {
        return new URL(url).hostname === "job-boards.greenhouse.io";
      } catch {
        return false;
      }
    },
    // Plain server-rendered HTML, the same across every company that uses
    // it — both the title tag and the description div are stable, not
    // hashed, so a direct selector is the right call here.
    read: function readGreenhouseJob() {
      const text = (el) => (el?.innerText || "").trim();
      // "Job Application for <Title> at <Company>".
      const m = /^Job Application for (.+?) at (.+)$/.exec(document.title);
      const title = m ? m[1] : text(document.querySelector("h1"));
      const company = m ? m[2] : "";
      const description = text(document.querySelector(".job__description"));
      return { visible: document.visibilityState === "visible", company, title, url: location.href, description };
    }
  },
  {
    name: "Ashby",
    match: (url) => {
      try {
        return /(^|\.)ashbyhq\.com$/.test(new URL(url).hostname);
      } catch {
        return false;
      }
    },
    // Ashby exposes stable, non-hashed class names for exactly this purpose
    // (ashby-job-posting-description) — no fallback needed.
    read: function readAshbyJob() {
      const text = (el) => (el?.innerText || "").trim();
      // "<Title> @ <Company>".
      const parts = document.title.split(" @ ");
      const title = parts.length > 1 ? parts.slice(0, -1).join(" @ ") : text(document.querySelector("h1"));
      const company = parts.length > 1 ? parts.at(-1) : "";
      const description = text(document.querySelector(".ashby-job-posting-description"));
      return { visible: document.visibilityState === "visible", company, title, url: location.href, description };
    }
  },
  {
    name: "Recruitee",
    match: (url) => {
      try {
        return /(^|\.)recruitee\.com$/.test(new URL(url).hostname);
      } catch {
        return false;
      }
    },
    // A React app with per-build hashed class names (sc-xxxxx-N) — not safe
    // to hardcode. document.title and <h1> are stable; the description is
    // found generically, as the largest block of real content in <main>.
    read: function readRecruiteeJob() {
      const text = (el) => (el?.innerText || "").trim();
      // "<Company> - <Title>".
      const parts = document.title.split(" - ");
      const company = parts.length > 1 ? parts[0] : "";
      const title = parts.length > 1 ? parts.slice(1).join(" - ") : text(document.querySelector("h1"));

      // The biggest element that is not just passing its own text through
      // from a single child — which rules out <main> and other wrappers,
      // and leaves the actual prose block the page is built around.
      const root = document.querySelector("main") || document.body;
      let best = null, bestLen = 0;
      for (const el of root.querySelectorAll("div, section, article")) {
        const len = text(el).length;
        if (len <= bestLen || len < 200) continue;
        const childLen = Math.max(0, ...[...el.children].map((c) => text(c).length));
        if (childLen < len * 0.98) {
          best = el;
          bestLen = len;
        }
      }
      return { visible: document.visibilityState === "visible", company, title, url: location.href, description: text(best) };
    }
  },
  {
    name: "Teamtailor",
    match: (url) => {
      try {
        return /(^|\.)teamtailor\.com$/.test(new URL(url).hostname);
      } catch {
        return false;
      }
    },
    // Tailwind-style utility classes, not stable hooks to target directly —
    // same generic "biggest block" approach as Recruitee. Title order is the
    // opposite of Recruitee's, though: "<Title> - <Company>" here.
    read: function readTeamtailorJob() {
      const text = (el) => (el?.innerText || "").trim();
      const parts = document.title.split(" - ");
      const title = parts.length > 1 ? parts.slice(0, -1).join(" - ") : text(document.querySelector("h1"));
      const company = parts.length > 1 ? parts.at(-1) : "";

      const root = document.querySelector("main") || document.body;
      let best = null, bestLen = 0;
      for (const el of root.querySelectorAll("div, section, article")) {
        const len = text(el).length;
        if (len <= bestLen || len < 200) continue;
        const childLen = Math.max(0, ...[...el.children].map((c) => text(c).length));
        if (childLen < len * 0.98) {
          best = el;
          bestLen = len;
        }
      }
      return { visible: document.visibilityState === "visible", company, title, url: location.href, description: text(best) };
    }
  },
  {
    name: "Breezy",
    match: (url) => {
      try {
        return /(^|\.)breezy\.hr$/.test(new URL(url).hostname);
      } catch {
        return false;
      }
    },
    // A stable ".description" class, the same on every company's posting.
    read: function readBreezyJob() {
      const text = (el) => (el?.innerText || "").trim();
      // "<Title> at <Company>".
      const parts = document.title.split(" at ");
      const title = parts.length > 1 ? parts.slice(0, -1).join(" at ") : text(document.querySelector("h1"));
      const company = parts.length > 1 ? parts.at(-1) : "";
      const description = text(document.querySelector(".description"));
      return { visible: document.visibilityState === "visible", company, title, url: location.href, description };
    }
  },
  {
    name: "Remote",
    match: (url) => {
      try {
        return new URL(url).hostname === "apply.remote.com";
      } catch {
        return false;
      }
    },
    // Remote is an Employer-of-Record platform: this page is its own
    // multi-tenant ATS, and — unlike the others above — it names neither the
    // client company nor its own name anywhere obvious on the page (no
    // meta tag, no title suffix). TODO: a real client-company name for a job
    // hosted here needs a source this page does not give; "Remote" (the
    // platform) is used as a placeholder until one turns up.
    read: function readRemoteJob() {
      const text = (el) => (el?.innerText || "").trim();
      const title = text(document.querySelector("h1"));
      const heading = [...document.querySelectorAll("h2")].find((h) => text(h) === "Job Description");
      let description = "";
      for (let el = heading?.nextElementSibling; el; el = el.nextElementSibling) {
        const t = text(el);
        if (t) description += (description ? "\n\n" : "") + t;
      }
      return { visible: document.visibilityState === "visible", company: "Remote", title, url: location.href, description };
    }
  }
];

function isSupportedJobUrl(url) {
  return JOB_READERS.some((r) => {
    try {
      return r.match(url);
    } catch {
      return false;
    }
  });
}

// The job in the tab being looked at — any one of the sites JOB_READERS
// knows, not just LinkedIn. A tab that is minimised or covered counts as
// long as it is the only one.
async function catchJobFromTabs() {
  const tabs = (await chrome.tabs.query({})).filter((t) => isSupportedJobUrl(t.url || ""));
  if (!tabs.length) {
    throw new Error('No supported job page is open in this profile — open the job (LinkedIn, or an "Apply" page from a job board) and try again.');
  }
  const read = [];
  for (const tab of tabs) {
    const reader = JOB_READERS.find((r) => {
      try {
        return r.match(tab.url || "");
      } catch {
        return false;
      }
    });
    if (!reader) continue;
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: reader.read });
      if (result?.result) read.push(result.result);
    } catch {
      /* this tab couldn't be read (closed mid-check, a chrome:// tab, …) — keep checking the others */
    }
  }
  const job = read.find((r) => r.visible) || (read.length === 1 ? read[0] : null);
  if (!job) throw new Error("Several job tabs are open — bring the one you want to the front and try again.");
  if (!job.company || !job.title || !job.description) {
    throw new Error("That tab shows no job yet — open the job, so its description shows, and try again.");
  }
  const { visible, ...found } = job;
  return found;
}

// Manual Generate's own duplicate check, resume build and save — the same
// per-profile pipeline the feed's own buildFor()/checkExisting()/saveJob()
// already run for every caught job, just for the one job pasted in here
// instead of one read off a board. (Manual Generate used to run this way
// too, then moved to the desktop app over bridge.js's local socket to dodge
// Chrome's MV3 service-worker kill, then moved to sendAppRequest/
// trackedAppRequest when that socket was replaced by the backend relay —
// now that there is no longer any app answering it, it is back here, on the
// same footing as the feed path it already shares these functions with.)
// requestId lets the panel match this to the right click even if its
// connection to this worker goes stale meanwhile (a real possibility across
// a worker restart).
function announceManualResult(requestId, payload) {
  const tagged = { ...payload, requestId };
  broadcast({ type: "MANUAL_RESULT", requestId, payload: tagged });
  return tagged;
}

// So the panel's status line (sidepanel.js's showManualStatus, driven off
// GEN_PROGRESS) reflects what this worker is actually doing right now,
// rather than guessing from the click alone -- "Sending information to the
// extension…" (shown locally, before this worker has even answered) is all
// the panel can honestly say on its own; everything after that is real
// progress only this side knows about.
function announceManualProgress(requestId, text) {
  broadcast({ type: "GEN_PROGRESS", requestId, text });
}

// The pasted text, as the markup /save-data stores in job_des. Typed text has
// no HTML of its own, so its blank lines are turned into paragraphs and its
// single newlines into breaks, escaped first so a posting that mentions a tag
// cannot inject one.
function manualDescriptionHtml(text) {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

async function generateManual(input, requestId) {
  const company = String(input?.company || "").trim();
  const title = String(input?.title || "").trim();
  const url = String(input?.url || "").trim();
  const description = String(input?.description || "").trim();
  if (!company || !title || !description) {
    return { ok: false, error: "company, job title and job description are all required" };
  }

  const selection = await selectedProfiles();
  if (!selection.ok) return { ok: false, error: selection.error };

  const { signal: stopSignal, done } = trackedSignal();
  const job = { href: url, company, title, manual: true };
  const run = beginJob(job, stopSignal);
  const signal = run.signal; // Force Stop, or this job's own Skip/Retry
  const again = () => {
    generateManual(input, `retry-${run.id}`).catch((err) => console.error("[manual retry]", err));
    return { ok: true };
  };
  // drain() (the feed pipeline) holds the service worker awake for its whole
  // run so a long ChatGPT wait never gets the worker killed mid-answer --
  // Manual's own Generate goes through the same long askChatGptTab wait (via
  // buildFor/generateResume) but never held the worker awake for it. That
  // left exactly the failure holdAwake's own comment describes: the worker
  // idling out and dying mid-poll, the panel stuck on "Communicating..."
  // forever with no error, since the promise that would have answered it was
  // abandoned along with the worker. Confirmed live.
  holdAwake();
  try {
    announceManualProgress(requestId, "Checking whether the collector already has this job…");
    const check = await checkExisting(job, signal, selection.profiles);
    if (check.stopped) return { ok: false, stopped: true };
    if (!check.pending.length) {
      noteOutcome(job, run, { duplicate: true });
      return announceManualResult(requestId, { ok: true, duplicate: true, existingOn: check.existing, results: [] });
    }

    const detail = { ok: true, descriptionFound: true, descriptionText: description, descriptionHtml: manualDescriptionHtml(description) };

    const results = [];
    for (const profile of check.pending) {
      announceManualProgress(requestId, `Communicating with ChatGPT for ${profile.name}…`);
      const result = await buildFor(job, detail, profile, signal);
      if (result.stopped) return { ok: false, stopped: true };
      results.push(result);
    }

    noteOutcome(job, run, { results }, again);
    return announceManualResult(requestId, {
      ok: true,
      duplicate: false,
      results,
      existingOn: check.existing,
      checkError: check.error
    });
  } finally {
    // buildFor set this job's stage as it went; nothing else takes it down, so
    // without this the last one ("saving", or "waiting" after a failure) was
    // reported as going on until the worker restarted.
    clearStage(job);
    jobRuns.delete(job);
    queueStatus();
    releaseAwake();
    done();
    if (run.wish === "retry" && !stopSignal.aborted) again();
  }
}

// ---------------------------------------------------------------------------
// Opening a job
// ---------------------------------------------------------------------------

// Opened as the feed tab's child so that closing it hands focus back to the
// recommendations list rather than to whatever tab happens to sit next to it.
// The opener is optional — Chrome rejects it if that tab has since closed or
// moved to another window, and the visit is fine without it.
async function createDetailTab(url) {
  const base = { url, active: FOCUS_DETAIL_TABS };

  if (feedTabId !== null) {
    try {
      return await chrome.tabs.create({ ...base, openerTabId: feedTabId });
    } catch {
      feedTabId = null;
    }
  }
  return chrome.tabs.create(base);
}

// A wait nothing else can cut short — a content script still working on its
// answer — given up the moment Stop is pressed.
function stoppable(promise, signal) {
  if (!signal) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      if (signal.aborted) reject(new Error(STOPPED));
      signal.addEventListener("abort", () => reject(new Error(STOPPED)), { once: true });
    })
  ]);
}

// Indeed, ZipRecruiter and Glassdoor: the job is read on the search page the run is on.
// The card is clicked in the list tab and the description it brings up read
// from the right-hand pane (READ_PANE in content-indeed.js, content-
// ziprecruiter.js and content-glassdoor.js); no tab is opened for the job,
// ever. A description that
// could not be read for it is a reading that failed, said on the job's row
// like any other.
//
// The click itself cannot open a tab — the content script cancels the
// browser's own action once the site's own handler has had the click — but
// the site's own script could still open one from its handler. So while the
// card is being read, a tab the search tab opens is closed again at once,
// and the search tab put back in front.
async function readInPane(job, signal, onStage) {
  const script = sourceOf(job).script;
  const listTab = feedTabId;
  if (listTab === null) return { ok: false, error: "the search tab is gone — press Start again" };
  // Indeed's own key, when there is one; ZipRecruiter's content script finds
  // its card by its own key instead (job.key), since a ZipRecruiter job
  // carries no href at all — its card's own link does not resolve as a
  // standalone page, so none is shown or saved for it.
  const jk = job.jk || (job.href ? new URL(job.href).searchParams.get("jk") : null);
  const ask = async () => {
    await ensureContentScript(listTab, { signal, script });
    return stoppable(
      chrome.tabs.sendMessage(listTab, { type: "READ_PANE", jk, href: job.href, key: job.key, title: job.title }),
      signal
    );
  };

  const closeStray = (tab) => {
    if (tab.openerTabId !== listTab) return;
    chrome.tabs.remove(tab.id).catch(() => {});
    focusTab(listTab);
  };
  chrome.tabs.onCreated.addListener(closeStray);

  onStage("pane");
  try {
    let detail = await ask();
    // A human check in place of the job: waited out, then the card asked for again.
    while (detail?.blocked && !signal?.aborted) {
      onStage("verify");
      await waitForHumanCheck(listTab, script, signal, "job", job.title);
      onStage("pane");
      detail = await ask();
    }
    if (signal?.aborted) throw new Error(STOPPED);
    if (!detail || typeof detail !== "object") throw new Error("no reading came back from the search tab");
    return detail;
  } catch (err) {
    if (wasStopped(err) || signal?.aborted) throw new Error(STOPPED);
    return { ok: false, error: `the search tab did not answer (${err?.message || err})` };
  } finally {
    chrome.tabs.onCreated.removeListener(closeStray);
  }
}

async function visitJob(job, signal, onStage = () => {}) {
  if (signal?.aborted) throw new Error(STOPPED);
  // An API board: the job came with its description.
  if (sourceOf(job).api) {
    return {
      ok: true, url: job.href, readFrom: "api", ready: true, isLinkedIn: false, originHref: null, originText: null,
      descriptionHtml: job.descriptionHtml, descriptionText: htmlToText(job.descriptionHtml),
      descriptionFound: !!job.descriptionHtml, staleDetailClass: false
    };
  }
  // Indeed: no tab of its own — the card is clicked and read beside the list.
  if (sourceOf(job).readsInPane) return readInPane(job, signal, onStage);
  return readJobPage(job, signal, onStage);
}

// The job's own page, in a tab of its own: opened, read, closed.
async function readJobPage(job, signal, onStage) {
  const tab = await createDetailTab(job.href);

  // Closing the tab is also what unblocks a pending scrape: sendMessage
  // rejects as soon as its receiver is gone, so Stop does not have to wait for
  // the page to answer.
  const closeNow = () => chrome.tabs.remove(tab.id).catch(() => {});
  signal?.addEventListener("abort", closeNow, { once: true });

  try {
    await waitForComplete(tab.id, DETAIL_LOAD_TIMEOUT, signal);
    onStage("reading");
    const script = sourceOf(job).script;
    await ensureContentScript(tab.id, { signal, script });
    let detail = await chrome.tabs.sendMessage(tab.id, { type: "SCRAPE_DETAIL" });

    // A human check where the job should be: the queue waits, with the tab
    // left open in front, until someone passes it, then reads the job.
    while (detail?.blocked && !signal?.aborted) {
      onStage("verify");
      await waitForHumanCheck(tab.id, script, signal, "job", job.title);
      onStage("reading");
      await ensureContentScript(tab.id, { signal, script });
      detail = await chrome.tabs.sendMessage(tab.id, { type: "SCRAPE_DETAIL" });
    }
    if (signal?.aborted) throw new Error(STOPPED);
    if (!detail || typeof detail !== "object") {
      throw new Error("no reading came back from the detail page");
    }
    return detail;
  } finally {
    signal?.removeEventListener("abort", closeNow);
    // Closed either way. The spec only calls for closing the tab on a LinkedIn
    // origin, but a tab opened to be read has no reason to outlive the read.
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Recruiter Bid
//
// A list of recruiters' emails, imported from a JSON file in the panel: each
// { email_address, company_name, email_title, email_content, arrived_date }.
// Picking one sends them an email from Gmail: a new message, the recruiter as
// the recipient, RECRUITER_SUBJECT as the subject, and the Summary of the
// profile picked in the tab (User Settings) as the body — then Send.
//
// The tab is opened and filled through chrome.tabs and chrome.scripting. In
// the extension those are Chrome's own; in the desktop app they are the
// Chrome DevTools MCP server's new_page and evaluate_script, in the browser
// profile picked there.
// ---------------------------------------------------------------------------

// Gmail's own new-message address, with the recipient and the subject in it:
// Gmail puts both in itself, so the recipient is there whether or not the
// browser window has the focus (typed in, an address only becomes a
// recipient on leaving the field, which a window behind another never sees).
// It is the form Gmail itself turns ?view=cm into, so the page loads once
// rather than redirecting.
const gmailComposeUrl = (to, subject) =>
  `https://mail.google.com/mail/u/0/?fs=1&tf=cm&to=${encodeURIComponent(to)}&su=${encodeURIComponent(subject)}`;
const RECRUITER_SUBJECT = "I'm just looking for a fully remote position.";
const MAX_RECRUITERS = 2000;
const GMAIL_LOAD_TIMEOUT = 45000;
const FILL_ATTEMPTS = 4;
const SEND_CONFIRM_TIMEOUT = 30000;
const recruiterSendsEndpoint = () => `${apiBase}/api/recruiter-sends`;

const isEmail = (s) => /^[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[^\s@<>()"',;]+$/.test(s);
const addressKey = (address) => String(address || "").trim().toLowerCase();

// The imported entries as stored: those with a usable address, trimmed, one
// per address.
function recruitersOf(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = {
      email_address: String(e.email_address || "").trim(),
      company_name: String(e.company_name || "").trim(),
      email_title: String(e.email_title || "").trim(),
      email_content: String(e.email_content || ""),
      arrived_date: String(e.arrived_date || "").trim()
    };
    if (!isEmail(r.email_address)) continue;
    const key = addressKey(r.email_address);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, MAX_RECRUITERS);
}

async function getRecruiters() {
  const { recruiters = [] } = await chrome.storage.local.get("recruiters");
  return recruiters;
}

// Whose list it is. A recruiter belongs to the bid profile it was imported
// under (entry.owner), and is seen and used by that profile and any other
// with the same country and role; no other sees it. An entry from before
// lists had owners is everyone's.
const bidGroup = (profile) => {
  const country = matchKey(profile?.sheet?.country ?? profile?.country);
  const role = matchKey(profile?.sheet?.role ?? profile?.role);
  return country && role ? `${country}|${role}` : null;
};

function sharesList(a, b) {
  if (String(a?.id) === String(b?.id)) return true;
  const group = bidGroup(a);
  return group !== null && group === bidGroup(b);
}

function visibleTo(entry, profile, profiles) {
  if (!entry.owner) return true;
  // The owner as it is now, if still on the dashboard.
  const owner = profiles.find((p) => String(p.id) === String(entry.owner.id)) || entry.owner;
  return sharesList(owner, profile);
}

// The bid profile a list is being looked at as: the one asked for, or the
// one linked to the browser profile connected.
async function recruiterScope(profileId) {
  const list = await listProfiles();
  if (!list.ok) return { ok: false, error: `could not load the profiles — ${list.error}` };
  let id = profileId;
  if (id === undefined || id === null || id === "") {
    ({ linkedBidProfile: id = null } = await chrome.storage.local.get("linkedBidProfile"));
  }
  const profile = id === null ? null : list.profiles.find((p) => String(p.id) === String(id));
  if (!profile) return { ok: false, noProfile: true, error: "no bid profile — link this browser profile to one under Browser Profile" };
  return { ok: true, profile, profiles: list.profiles };
}

async function recruitersFor(profileId) {
  const scope = await recruiterScope(profileId);
  if (!scope.ok) return scope;
  const recruiters = (await getRecruiters()).filter((r) => visibleTo(r, scope.profile, scope.profiles));
  return { ok: true, recruiters, profile: scope.profile.name };
}

// An import adds to the list, under the bid profile. An address already in
// its list is skipped, and so is one the database says was sent to from this
// list's profiles, whichever import it came from. With that out of reach only
// the list itself can be checked, and the reply says so.
async function importRecruiters(raw, profileId) {
  const scope = await recruiterScope(profileId);
  if (!scope.ok) return scope;
  const { profile, profiles } = scope;
  const owner = { id: profile.id, country: profile.sheet?.country ?? "", role: profile.sheet?.role ?? "" };

  const total = Array.isArray(raw) ? raw.length : 1;
  const fresh = recruitersOf(raw);
  const all = await getRecruiters();
  const inList = new Set(all.filter((r) => visibleTo(r, profile, profiles)).map((r) => addressKey(r.email_address)));
  const sent = await sentAddresses(profiles.filter((p) => sharesList(p, profile)));

  const added = [];
  let existing = total - fresh.length; // repeats and unusable entries, split below
  const invalid = (Array.isArray(raw) ? raw : [raw]).filter((e) => !isEmail(String(e?.email_address || "").trim())).length;
  existing -= invalid;
  let alreadySent = 0;
  for (const r of fresh) {
    const key = addressKey(r.email_address);
    if (inList.has(key)) existing++;
    else if (sent.ok && sent.addresses.has(key)) alreadySent++;
    else added.push({ ...r, owner });
  }

  const stored = [...all, ...added].slice(0, MAX_RECRUITERS);
  await chrome.storage.local.set({ recruiters: stored });
  return {
    ok: true,
    recruiters: stored.filter((r) => visibleTo(r, profile, profiles)),
    profile: profile.name,
    added: added.length,
    skipped: { existing, sent: alreadySent, invalid },
    ...(sent.ok ? {} : { databaseError: sent.error })
  };
}

// Clear empties this profile's list; other profiles' are left.
async function clearRecruiters(profileId) {
  const scope = await recruiterScope(profileId);
  if (!scope.ok) return scope;
  const left = (await getRecruiters()).filter((r) => !visibleTo(r, scope.profile, scope.profiles));
  await chrome.storage.local.set({ recruiters: left });
  return { ok: true };
}

// The addresses the database holds a sent email for, from these profiles.
async function sentAddresses(profiles) {
  try {
    const res = await fetch(recruiterSendsEndpoint(), { headers: COLLECTOR_HEADERS, signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.sends)) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
    const ids = new Set(profiles.map((p) => String(p.id)));
    const mine = data.sends.filter((s) => s.profile_id == null || ids.has(String(s.profile_id)));
    return { ok: true, addresses: new Set(mine.map((s) => addressKey(s.email_address))) };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, recruiterSendsEndpoint()) };
  }
}

// Saves a sent email to the database, with any that could not be saved
// before: they wait in storage, so the collector being down loses nothing.
async function saveRecruiterSend(send) {
  const { recruiterSendsUnsaved = [] } = await chrome.storage.local.get("recruiterSendsUnsaved");
  const waiting = [...recruiterSendsUnsaved, send];
  const left = [];
  let error = null;
  for (const record of waiting) {
    try {
      if (error) throw new Error(error);
      const res = await fetch(recruiterSendsEndpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...COLLECTOR_HEADERS },
        body: JSON.stringify(record),
        signal: AbortSignal.timeout(SAVE_TIMEOUT_MS)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    } catch (err) {
      error = error || describeFetchError(err, recruiterSendsEndpoint());
      left.push(record);
    }
  }
  await chrome.storage.local.set({ recruiterSendsUnsaved: left });
  return { saved: !left.length, ...(error ? { saveError: error } : {}) };
}

// Runs inside the Gmail tab, so it carries everything it needs. Waits for
// the new-message window, fills it in the way a person would — focus, insert
// the text (which runs Gmail's own input handling), move on, which turns the
// typed address into a recipient. It stops with the message ready: sending is
// a step of its own (clickGmailSend), so that a script run again after Gmail
// swaps its page can never send twice.
async function fillGmailMessage(to, subject, body, waitMs) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shown = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const first = (selectors) => {
    for (const s of selectors) {
      const el = [...document.querySelectorAll(s)].find(shown);
      if (el) return el;
    }
    return null;
  };
  // English labels first, then what Gmail marks the same parts with in every
  // language: the recipient box's peoplekit-id, the subject's name, the
  // body's g_editable, the Send button's aoO class.
  const TO = [
    'input[aria-label="To recipients"]', 'input[aria-label="To"]', 'input[peoplekit-id]',
    'div[name="to"] input', 'input[name="to"]', 'textarea[name="to"]'
  ];
  const SUBJECT = ['input[name="subjectbox"]', 'input[aria-label="Subject"]'];
  // The body only once it can be typed in: Gmail makes it editable when it
  // is first clicked.
  const BODY = [
    'div[aria-label="Message Body"][contenteditable="true"]', 'div[g_editable="true"][contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"][aria-label^="Message Body"]'
  ];
  // What is shown in their place until then. A new message in a window that
  // does not have the focus (the desktop app keeps itself on top) starts with
  // its recipients folded into one "Recipients" row and its body not yet
  // editable; a click on each opens them, as it would for a person.
  const RECIPIENTS_ROW = ["div.aoD.hl", 'div[tabindex="1"].aoD'];
  const BODY_SHELL = ['div[aria-label="Message Body"]', "div.Am.aiL"];
  const SEND = [
    'div[role="button"][data-tooltip^="Send"]', 'div[role="button"][aria-label^="Send"]',
    'button[aria-label^="Send"]', 'div[role="button"].aoO'
  ];
  // Gmail's own Compose button, for when the address alone did not open a
  // new message.
  const COMPOSE = ['div[role="button"][gh="cm"]', '[gh="cm"]'];

  // Gmail's buttons and rows act on the mouse going down and up, as a click does.
  const press = (el) => {
    for (const type of ["mousedown", "mouseup", "click"]) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
  };

  let toEl = null;
  let subjectEl = null;
  let bodyEl = null;
  let composeClicked = false;
  // The address is a recipient once Gmail has made it a chip, in the new
  // message itself (the page's own account appears elsewhere on it).
  const scope = () => (subjectEl && (subjectEl.closest('[role="dialog"]') || subjectEl.closest("form"))) || document;
  const isChip = () =>
    [...scope().querySelectorAll("[email], [data-hovercard-id]")].some(
      (el) => (el.getAttribute("email") || el.getAttribute("data-hovercard-id") || "").toLowerCase() === to.toLowerCase()
    );

  let lastOpen = 0;
  const started = Date.now();
  for (const until = started + waitMs; Date.now() < until; await sleep(250)) {
    if (/accounts\.google\.com$/.test(location.hostname) || /ServiceLogin|signin/i.test(location.href)) {
      return { ok: false, signedOut: true, error: "Gmail asks to sign in first — sign in, then pick the recruiter again" };
    }
    toEl = first(TO);
    subjectEl = first(SUBJECT);
    bodyEl = first(BODY);
    // Ready: a subject, an editable body, and the recipient already there
    // (put in by the address) or a To field to type it into.
    if (subjectEl && bodyEl && (isChip() || toEl)) break;
    // The new message is up but folded: open its recipients and its body,
    // at most once a second so Gmail has time to redraw.
    if (subjectEl && Date.now() - lastOpen > 1000) {
      lastOpen = Date.now();
      const row = !toEl && !isChip() && first(RECIPIENTS_ROW);
      if (row) {
        row.focus?.();
        press(row);
      }
      const shell = !bodyEl && first(BODY_SHELL);
      if (shell) press(shell);
    }
    // Inbox up, but no new message after a few seconds: open one.
    if (!composeClicked && !subjectEl && Date.now() - started > 4000) {
      const compose = first(COMPOSE);
      if (compose) {
        composeClicked = true;
        press(compose);
      }
    }
  }
  const hasTo = !!toEl || isChip();
  if (!hasTo || !subjectEl || !bodyEl) {
    // What the page was, so the panel can say why.
    const missing = [!hasTo && "To", !subjectEl && "Subject", !bodyEl && "body"].filter(Boolean).join(", ");
    const where = `${location.hostname}${location.pathname}${location.hash}`.slice(0, 80);
    return {
      ok: false,
      error: `the new-message window did not come up — no ${missing} found on ${where || "a blank page"}` +
        (document.title ? ` (“${document.title.slice(0, 60)}”)` : "")
    };
  }

  const type = (el, text) => {
    el.focus();
    el.select?.();
    if (!document.execCommand("insertText", false, text)) {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  // Normally the address put the recipient in already. If not, it is typed:
  // a comma or Enter after it may make it a chip in the field, and leaving
  // the field does in a focused window.
  const prefilled = isChip();
  let chipInField = prefilled;
  if (!prefilled) {
    type(toEl, to);
    await sleep(300);
    chipInField = isChip();
  }
  if (!chipInField) {
    document.execCommand("insertText", false, ",");
    await sleep(400);
    chipInField = isChip();
  }
  if (!chipInField) {
    for (const type of ["keydown", "keypress", "keyup"]) {
      toEl.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }
    await sleep(400);
    chipInField = isChip();
  }
  // The subject as set, whatever the address put there.
  if (subjectEl.value !== subject) type(subjectEl, subject);
  if (!prefilled) {
    toEl.dispatchEvent(new FocusEvent("blur"));
    toEl.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  }
  await sleep(300);

  // The summary goes at the very start of the body, ahead of anything Gmail
  // put there already (a signature), with a blank line between the two. It
  // is typed line by line, as a keyboard would — Gmail's page refuses HTML
  // put in by a script (Trusted Types), so there is no inserting it whole.
  bodyEl.focus();
  const caret = document.createRange();
  caret.setStart(bodyEl, 0);
  caret.collapse(true);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(caret);
  const already = bodyEl.innerText.trim();
  const lines = body.split(/\r?\n/);
  const newLine = () => document.execCommand("insertLineBreak") || document.execCommand("insertParagraph");
  let typed = true;
  lines.forEach((line, i) => {
    if (i > 0) typed = newLine() && typed;
    if (line) typed = document.execCommand("insertText", false, line) && typed;
  });
  if (already) typed = newLine() && newLine() && typed;
  const squash = (t) => t.replace(/\s+/g, " ").trim();
  if (!typed && !squash(bodyEl.innerText).startsWith(squash(lines[0]))) {
    // No editing commands: the same lines as plain DOM nodes.
    const parts = [];
    lines.forEach((line, i) => {
      if (i > 0) parts.push(document.createElement("br"));
      parts.push(document.createTextNode(line));
    });
    if (already) parts.push(document.createElement("br"), document.createElement("br"));
    bodyEl.prepend(...parts);
    bodyEl.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await sleep(400);

  const recipient = isChip();
  const flat = (t) => t.replace(/\s+/g, " ").trim();
  const filled = {
    to: recipient,
    subject: subjectEl.value === subject,
    body: flat(bodyEl.innerText).startsWith(flat(body).slice(0, 200))
  };
  const missing = Object.entries(filled).filter(([, ok]) => !ok).map(([part]) => part);
  if (missing.length) return { ok: false, filled, error: `not sent — the ${missing.join(", ")} did not fill in` };

  const sendButton = first(SEND);
  if (!sendButton) return { ok: false, filled, error: "not sent — Gmail's Send button was not found" };
  return { ok: true, filled, prefilled, chipInField };
}

// Presses Send, once, and only on a message that still holds the body: run
// again on a page Gmail has replaced, it finds no such message and does nothing.
function clickGmailSend(body) {
  const shown = (el) => el.getClientRects().length > 0;
  const flat = (t) => t.replace(/\s+/g, " ").trim();
  const editor = [...document.querySelectorAll('div[g_editable="true"][contenteditable="true"], div[aria-label="Message Body"][contenteditable="true"]')].find(shown);
  if (!editor || !flat(editor.innerText).startsWith(flat(body).slice(0, 200))) return { clicked: false };
  const button = [
    ...document.querySelectorAll('div[role="button"][data-tooltip^="Send"], div[role="button"][aria-label^="Send"], button[aria-label^="Send"], div[role="button"].aoO')
  ].find(shown);
  if (!button) return { clicked: false };
  for (const type of ["mousedown", "mouseup", "click"]) {
    button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  return { clicked: true };
}

// Whether Gmail's result message is on screen: "Message sent" in its
// notice, or the full-page "Your message has been sent".
function gmailSendResult() {
  const notices = [...document.querySelectorAll('[role="alert"], [aria-live]')].map((el) => el.innerText || "").join(" ");
  const composing = [...document.querySelectorAll('input[name="subjectbox"]')].some((el) => el.getClientRects().length > 0);
  return {
    confirmed: /message sent/i.test(notices) || (!composing && /your message has been sent/i.test(document.body?.innerText || ""))
  };
}

// The summary of a dashboard profile, as User Settings saved it.
// With no profile asked for (the desktop app), the one linked to the browser
// profile connected.
async function profileSummary(profileId) {
  const list = await listProfiles();
  if (!list.ok) return { ok: false, error: list.error };
  let id = profileId;
  if (id === undefined || id === null || id === "") {
    ({ linkedBidProfile: id = null } = await chrome.storage.local.get("linkedBidProfile"));
    if (id === null) return { ok: false, error: "this browser profile has no bid profile — link one under Browser Profile" };
  }
  const profile = list.profiles.find((p) => String(p.id) === String(id));
  if (!profile) return { ok: false, error: "pick the profile whose Summary to send" };
  const summary = String(profile.resume?.summary || "").trim();
  if (!summary) return { ok: false, error: `${profile.name} has no Summary yet — add one in User Settings` };
  return { ok: true, profile, summary, profiles: list.profiles };
}

// Gmail's discard button on the new message, for a check that sent nothing.
function discardGmailDraft() {
  const b = [...document.querySelectorAll('div[role="button"][aria-label^="Discard draft"], div.og.T-I-J3')]
    .find((el) => el.getClientRects().length);
  if (!b) return false;
  for (const type of ["mousedown", "mouseup", "click"]) {
    b.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  return true;
}

// dryRun: everything up to Send, then the draft discarded — a check against
// the real Gmail that sends nothing (used by the tests, not the panel).
async function sendToRecruiter(email, profileId, { dryRun = false } = {}) {
  if (!isEmail(String(email || ""))) return { ok: false, error: "not an email address" };
  const from = await profileSummary(profileId);
  if (!from.ok) return from;
  const mine = (r) => addressKey(r.email_address) === addressKey(email) && visibleTo(r, from.profile, from.profiles);
  if (!(await getRecruiters()).some(mine)) return { ok: false, error: `${email} is not in ${from.profile.name}'s list` };

  const tab = await chrome.tabs.create({ url: gmailComposeUrl(email, RECRUITER_SUBJECT), active: true });
  await waitForComplete(tab.id, GMAIL_LOAD_TIMEOUT).catch(() => {});

  // Gmail draws the new-message window well after the page itself has
  // loaded; the fill waits for it, and is tried again if the page was still
  // being swapped for Gmail's own.
  let last = null;
  for (let attempt = 0; attempt < FILL_ATTEMPTS; attempt++) {
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: fillGmailMessage,
        args: [email, RECRUITER_SUBJECT, from.summary, 15000]
      });
      last = result?.result || null;
      if (last?.ok || last?.signedOut || last?.filled) break;
    } catch (err) {
      last = { ok: false, error: err?.message || String(err) };
    }
    await sleep(1500);
  }
  if (!last?.ok) return { ok: false, tabId: tab.id, error: last?.error || "could not send the message" };
  if (dryRun) {
    const [discarded] = await chrome.scripting
      .executeScript({ target: { tabId: tab.id }, func: discardGmailDraft })
      .catch(() => [{ result: false }]);
    await sleep(1500);
    await chrome.tabs.remove(tab.id).catch(() => {});
    return { ok: true, dryRun: true, filled: last.filled, prefilled: last.prefilled, discarded: !!discarded?.result };
  }

  // Send, then Gmail's result message: the tab stays open until it has been
  // seen. Left unconfirmed, the tab stays for the person to look at — the
  // message may well have gone, so it is not to be sent again blindly.
  let clicked = null;
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: clickGmailSend,
      args: [from.summary]
    });
    clicked = !!result?.result?.clicked;
  } catch {
    // Page swapped during the click: the result message will tell.
  }
  if (clicked === false) return { ok: false, tabId: tab.id, error: "not sent — Gmail's Send button was not found" };

  let confirmed = false;
  for (const until = Date.now() + SEND_CONFIRM_TIMEOUT; Date.now() < until && !confirmed; ) {
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: gmailSendResult });
      confirmed = !!result?.result?.confirmed;
    } catch {
      // Gmail moving on after the send: looked at again.
    }
    if (!confirmed) await sleep(400);
  }
  if (!confirmed) {
    return {
      ok: false,
      unconfirmed: true,
      tabId: tab.id,
      error: "Send was clicked, but Gmail's “Message sent” did not appear — check the Gmail tab and your Sent folder before sending again"
    };
  }

  const sentAt = new Date().toISOString();
  const list = await getRecruiters();
  const entry = list.find(mine);
  const recruiters = list.map((r) => (r === entry ? { ...r, sentAt, sentAs: from.profile.name } : r));
  await chrome.storage.local.set({ recruiters });
  const stored = await saveRecruiterSend({
    email_address: email,
    company_name: entry?.company_name || "",
    email_title: entry?.email_title || "",
    email_content: entry?.email_content || "",
    arrived_date: entry?.arrived_date || "",
    subject: RECRUITER_SUBJECT,
    body: from.summary,
    profile_id: from.profile.id,
    profile_name: from.profile.name,
    sent_at: sentAt
  });
  // Gmail has said so: the tab has nothing more to show.
  await chrome.tabs.remove(tab.id).catch(() => {});
  return { ok: true, sentAt, sentAs: from.profile.name, ...stored };
}

// ---------------------------------------------------------------------------
// Before a run: is everything a job catch needs in place?
//
// Asked by the panel when Start is pressed, before START itself. Each check
// is { key, label, state, detail }: "ok", "warn" (the run goes ahead, but
// something will be missing from what it makes) or "fail" (the run would
// not get anywhere, so it is not started). The panel shows them as a list.
// START keeps its own checks; this is the same ground, said up front and all
// at once rather than one error at a time.
// ---------------------------------------------------------------------------

async function preflight(options = {}) {
  const checks = [];
  const add = (key, label, state, detail) => checks.push({ key, label, state, detail });

  // The job board.
  const sourceKey = options.source || "jobright";
  const source = SOURCES[sourceKey];
  if (!source) {
    add("board", "Job board", "fail", `${sourceKey} has no fetcher yet — pick Jobright, Dice, Glassdoor, GrabJobs, CodeMind Jobs, Himalayas, Indeed or ZipRecruiter`);
  } else if (source.searched && !searchTerms(options.search).length) {
    add("board", "Job board", "fail", `${source.name}: no search set — add one under Search Settings`);
  } else {
    const terms = source.searchUrl ? searchTerms(options.search) : [];
    add(
      "board",
      "Job board",
      "ok",
      terms.length ? `${source.name} · ${terms.map((t) => `“${t}”`).join(", ")}` : source.name
    );
  }

  // Capture only needs the board: nothing is checked, written or sent.
  if (options.capture) {
    add("capture", "Capture only", "ok", "company, title, link and description of each job — no resumes, nothing sent");
    return { ready: !checks.some((c) => c.state === "fail"), checks };
  }

  // Collector reachability, which bid profile is linked, and ChatGPT
  // readiness — read directly now (see checklistFor below); there is no
  // longer an app on the other end of a socket to ask for them.
  for (const c of await checklistFor()) add(c.id, c.label, c.state, c.detail);

  return { ready: !checks.some((c) => c.state === "fail"), checks };
}

// The collector/profile/ChatGPT lines of the readiness checklist above —
// the same ground selectedProfiles()/getSettings() already cover for an
// actual run, just read up front and all at once.
async function checklistFor() {
  const checks = [];
  const add = (id, label, state, detail) => checks.push({ id, label, state, detail });

  const list = await listProfiles();
  if (!list.ok) {
    add("collector", "Collector", "fail", `not reachable — ${list.error}`);
  } else {
    add("collector", "Collector", "ok", `${list.profiles.length} dashboard profile${list.profiles.length === 1 ? "" : "s"}`);
  }

  const { linkedBidProfile: linkedId = null } = await chrome.storage.local.get("linkedBidProfile");
  if (!linkedId) {
    add("profiles", "Profiles", "fail", "no bid profile linked to this browser profile — link one under Browser Profile");
  } else if (!list.ok) {
    add("profiles", "Profiles", "warn", "not checked — the collector did not answer");
  } else {
    const profile = list.profiles.find((p) => String(p.id) === String(linkedId));
    if (profile) add("profiles", "Profiles", "ok", `linked to this browser profile: ${profile.name}`);
    else add("profiles", "Profiles", "fail", LINK_GONE);
  }

  // The ChatGPT key/model/method are server-owned now (see the bot app's own
  // ChatGPT & extensions settings) — this extension only holds a connector
  // token, not the backend's admin key, so it genuinely cannot check the
  // server's own readiness from here. This used to check a per-install
  // local setting instead, which stopped being what GENERATE_CONTENT
  // actually reads a while ago, so it had been reporting a false "no API
  // key" even when the server was configured correctly.
  add("chatgpt", "ChatGPT", "ok", "resolved by the server when a job is generated — configure the key under the bot app's ChatGPT & extensions settings");

  return checks;
}
// ---------------------------------------------------------------------------
// Panel API
// ---------------------------------------------------------------------------

// Exported for server-link.js's own extRequest dispatch (the backend asking
// this extension to drive a real ChatGPT tab) — this and server-link.js's
// import of it below form a circular ES module pair with background.js, safe
// here because handle() is only ever called later, from an async WS
// callback, never during either module's own top-level evaluation.
export async function handle(msg) {
  switch (msg?.type) {
    // With the human check being waited on, if there is one, so a panel
    // opened mid-pause says so.
    case "GET_STATE": {
      const { jobs = [] } = await chrome.storage.local.get("jobs");
      return { ok: true, jobs, verifyPause };
    }

    // The desktop app's own storage proxy for the server-relay transport
    // (engine.js's createServerExtEngineInstance) -- there is no socket the
    // app owns to read/write this extension's chrome.storage.local
    // directly, so it goes through the same extRequest channel as every
    // other panel action. syncLinkedProfile() (main.js) is what actually
    // calls this, to push `linkedBidProfile` into the real extension
    // storage linkedProfile() reads.
    case "STORAGE_LOCAL_GET": {
      const value = await chrome.storage.local.get(msg.keys ?? null);
      return { ok: true, value };
    }

    case "STORAGE_LOCAL_SET": {
      await chrome.storage.local.set(msg.items || {});
      return { ok: true };
    }

    // The panel's "Show the tab" while a run waits on a human check.
    case "FOCUS_VERIFY":
      if (verifyPause) await focusTab(verifyPause.tabId);
      return { ok: true, pause: verifyPause };

    case "PREFLIGHT": {
      const result = await preflight(msg.options);
      return result.stopped ? { ok: false, stopped: true } : { ok: true, ...result };
    }

    // Opening the URL and starting the stream are one action, so the panel
    // only has to say "start".
    case "START": {
      // Only boards with a content script can be fetched from. The panel
      // keeps Start off for the others; this is the same rule where the work
      // happens.
      const sourceKey = msg.options?.source || "jobright";
      const source = SOURCES[sourceKey];
      if (!source) {
        return { ok: false, error: `${sourceKey} is not supported yet — only Jobright, Dice, Glassdoor, GrabJobs, CodeMind Jobs, Himalayas, Indeed and ZipRecruiter` };
      }

      // The panel's search terms, searched one after the other.
      const search = source.searchUrl ? indeedSearchOf(msg.options?.search) : null;
      const terms = search ? searchTerms(msg.options?.search) : [];
      if (source.searched && !terms.length) return { ok: false, error: `no search set for ${source.name} — add one under Search Settings` };

      captureMode = !!msg.options?.capture;

      // A run that saves builds resumes for the profiles picked in Settings,
      // and with none to build for it would only open pages to read them —
      // said before a tab is opened rather than against every job.
      if (!captureMode && msg.options?.saveJobs !== false) {
        await migrateLegacySettings();
        const selection = await selectedProfiles();
        if (!selection.ok) return { ok: false, error: selection.error };
      }

      visitEnabled = captureMode || msg.options?.visitJobs !== false;
      saveEnabled = !captureMode && msg.options?.saveJobs !== false;
      runSource = sourceKey;
      runOptions = msg.options || {};
      resetTerms(search, terms);
      pagesTurned = 0;
      batchesDone = 0;
      resetFeedScroll();
      beginRun();

      // An API board has no tab to open; its search goes on from here on its
      // own, as each page's jobs are done.
      if (source.api) {
        feedTabId = null;
        apiSeen = 0;
        apiMore = false;
        const signal = runSignal();
        readApiPage(source, signal)
          .then(() => nextPageWhenDone())
          .catch((err) => wasStopped(err) || signal.aborted || reportFeedError(err));
        drainChecks();
        if (visitEnabled) buildNow();
        return { ok: true, tabId: null, visitEnabled, saveEnabled, captureMode, terms, endpoint: saveEndpoint() };
      }

      const tabId = await openFeedTab(source, searchPageUrl(source, search, terms[0]));
      const startOptions = startOptionsFor(source, search, terms[0], msg.options);
      const reply = await tell(tabId, { type: "START_STREAM", options: startOptions }, source.script);

      // A human check in front of the list is waited out on its own, not
      // here: the panel would otherwise sit on "Opening…" for as long as it
      // takes someone to pass it. The panel hears about the wait from
      // VERIFY_STATUS, and the stream starts once the check is passed.
      if (reply?.blocked) {
        const signal = runSignal();
        waitForHumanCheck(tabId, source.script, signal, "search")
          .then(() => streamFeed(tabId, source, startOptions, signal))
          .catch((err) => wasStopped(err) || reportFeedError(err));
      }

      // Anything left over from a previous Stop resumes now.
      tellFeed({ type: "ACCEPTED", count: acceptedCount });
      drainChecks();
      // Jobs a Stop left unbuilt are built first; the search goes on after.
      if (visitEnabled) buildNow();

      return {
        ok: true, tabId, visitEnabled, saveEnabled, captureMode, terms, endpoint: saveEndpoint(), ...reply
      };
    }

    // Everything in flight, at once: the feed tab's observer and scroll
    // harvest, the filter, the visit queue, the page load or scrape being
    // awaited, and the POST. The pending queue is kept rather than thrown
    // away, so a later Start carries on from where this left off.
    case "STOP": {
      visitEnabled = false;
      building = false;
      abortRun();

      // Every board's list tab, in case more than one is open.
      const stopped = await Promise.all(
        (await feedTabIds()).map((id) =>
          chrome.tabs.sendMessage(id, { type: "STOP_STREAM" }).then(() => true, () => false)
        )
      );
      const stoppedFeed = stopped.some(Boolean);

      queueStatus({ stopped: true });
      return { ok: true, stoppedFeed, pending: queue.length };
    }

    // Everything STOP does, plus the one kind of "stuck" STOP was never able
    // to reach: a Manual Generate waiting on a real ChatGPT call or a slow
    // collector that never comes back. That runs outside the feed/queue STOP
    // already covers, so it needed its own abort path — see trackedSignal()
    // above.
    case "FORCE_STOP": {
      visitEnabled = false;
      building = false;
      abortRun();

      const stopped = await Promise.all(
        (await feedTabIds()).map((id) =>
          chrome.tabs.sendMessage(id, { type: "STOP_STREAM" }).then(() => true, () => false)
        )
      );
      queueStatus({ stopped: true });

      abortInFlightRequests();

      return { ok: true, stoppedFeed: stopped.some(Boolean), pending: queue.length };
    }

    case "SET_VISIT":
      visitEnabled = !!msg.enabled;
      if (!visitEnabled) queue.length = 0;
      return { ok: true, visitEnabled };

    // The settings, and what a profile falls back on when it has no prompt or
    // style of its own — for the panel to show as such.
    case "GET_SETTINGS":
      await migrateLegacySettings();
      return {
        ok: true,
        settings: await getSettings(),
        defaults: { prompt: DEFAULT_PROMPT, resumeStyle: DEFAULT_RESUME_STYLE }
      };

    case "SET_SETTINGS":
      return { ok: true, settings: await setSettings(msg.patch) };

    // Every profile, and the styles added so far — the same list for every
    // profile, since an added style is shared by all of them:
    // { [profileId]: [{ name }] }.
    case "GET_PROFILES": {
      const list = await listProfiles();
      if (!list.ok) return list;
      const shared = listCustomStyles(await getProfileStyles());
      const styles = Object.fromEntries(list.profiles.map((p) => [p.id, shared]));
      return { ...list, styles };
    }

    case "UPDATE_PROFILE":
      return updateProfile(msg.id, msg.patch);

    case "ADD_STYLE":
      return { ok: true, ...(await addCustomStyle(msg.profileId, msg.name, msg.html)) };

    case "GET_STYLE_HTML":
      return { ok: true, ...(await getStyleHtml(msg.profileId, msg.name)) };

    case "PREVIEW_STYLE":
      return previewStyle(msg);

    case "REMOVE_STYLE":
      return { ok: true, ...(await removeCustomStyle(msg.profileId, msg.name)) };

    // Talks to OpenAI (or the user's own ChatGPT tab) directly — the
    // extension's own leg now, same as the real generate/save path.
    case "TEST_CONNECTION":
      return msg.method === "auto"
        ? await askChatGptTab(TEST_MESSAGE, {
            sessionMode: msg.chatgptSession,
            modelLabel: msg.chatgptModel,
            timeoutMs: CHAT_TEST_TIMEOUT_MS,
            batch: true
          }).then((r) =>
            r.ok ? { ok: true, reply: r.text, model: msg.chatgptModel || "chatgpt" } : { ok: false, error: r.error || "no answer from the ChatGPT tab" }
          )
        : await testConnection(msg.apiKey, msg.model);

    // The models the given key can use, asked of OpenAI and kept.
    case "LIST_MODELS":
      return await listModels(msg.apiKey);

    // The list last asked for, as kept — or none yet.
    case "GET_MODELS": {
      const { openaiModels = null } = await chrome.storage.local.get("openaiModels");
      return { ok: true, list: openaiModels };
    }

    // Auto Fill's applicant details — one set per profile, by the profile's
    // id: strings under the keys autofill.js fills from, and `extra`, the
    // answers to form questions an imported JSON's "answers" gave,
    // [{ question, answer }]. Kept in this extension's storage, like a
    // profile's added resume styles, under "autofillProfiles".
    //
    // `legacy` is the one set saved before Auto Fill was per profile, offered
    // to a profile that has none of its own until a profile is saved with it.
    case "GET_AUTOFILL": {
      const { autofillProfiles = {}, autofill: legacy = null } = await chrome.storage.local.get([
        "autofillProfiles",
        "autofill"
      ]);
      const details = autofillProfiles[msg.profileId] || null;
      return { ok: true, details, legacy: !details && legacy && Object.keys(legacy).length ? legacy : null };
    }

    case "SET_AUTOFILL": {
      if (msg.profileId === undefined || msg.profileId === null || msg.profileId === "") {
        return { ok: false, error: "no profile picked" };
      }
      const keys = ["firstName", "lastName", "email", "phone", "location", "linkedin", "website"];
      const details = Object.fromEntries(keys.map((k) => [k, String(msg.details?.[k] ?? "").trim()]));
      details.extra = (Array.isArray(msg.details?.extra) ? msg.details.extra : [])
        .map((x) => ({ question: String(x?.question ?? "").trim(), answer: String(x?.answer ?? "").trim() }))
        .filter((x) => x.question && x.answer)
        .slice(0, 200);

      const { autofillProfiles = {} } = await chrome.storage.local.get("autofillProfiles");
      autofillProfiles[msg.profileId] = details;
      await chrome.storage.local.set({ autofillProfiles });
      // The old single set, now saved to the profile it was offered to.
      if (msg.dropLegacy) await chrome.storage.local.remove("autofill");
      return { ok: true, details };
    }

    case "GET_THEME":
      return { ok: true, theme: await getTheme() };

    case "SET_THEME":
      return { ok: true, theme: await setTheme(msg.theme) };

    case "SET_SAVE":
      saveEnabled = !!msg.enabled;
      return { ok: true, saveEnabled };

    // Manual mode's Generate. Forwards to the app (see generateManual above)
    // and answers with both outcomes; it never throws, so the panel always has
    // something to report against the job.
    // What this profile is doing right now, asked rather than overheard: the
    // app's rows check it every few seconds, so a status that never arrived
    // (or a worker that restarted mid-job) cannot leave a row wrong.
    case "GET_RUN_STATE":
      return { ok: true, status: runStatus() };

    case "SKIP_JOB":
      return actOnJob(msg.id, "skip");

    case "RETRY_JOB":
      return actOnJob(msg.id, "retry");

    case "GENERATE_MANUAL":
      return generateManual(msg.job, msg.requestId);

    // The one piece of a Manual (or feed) generate that genuinely has to run
    // here: typing a prompt into a real ChatGPT browser tab and reading the
    // answer back. The app calls this when a profile's ChatGPT method is
    // "auto" (no API key) — see bid-profiles.js's completeChat. askChatGptTab
    // itself is unchanged; this is just the message wiring for it.
    case "CHATGPT_TAB_RUN":
      return askChatGptTab(msg.prompt, {
        instructions: msg.instructions,
        sessionMode: msg.sessionMode,
        modelLabel: msg.modelLabel,
        timeoutMs: msg.timeoutMs,
        batch: msg.batch
      });

    // Backs the bot app's Model dropdown — see listChatGptModels.
    case "CHATGPT_MODELS":
      return listChatGptModels();

    // Manual's Catch Job, for a profile reached through the connector
    // extension — the same read desktop-app/src/mcp-browser.js's catchJob()
    // does for a CDP connection, just driven over chrome.tabs/chrome.scripting
    // instead of chrome-devtools-mcp, since that's all a real installed
    // extension has to read a tab with.
    case "CATCH_JOB":
      try {
        return { ok: true, job: await catchJobFromTabs() };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }

    case "GET_LINKED_PROFILE": {
      const { linkedBidProfile: id = null } = await chrome.storage.local.get("linkedBidProfile");
      return { ok: true, id };
    }

    case "RECRUITERS_GET":
      return recruitersFor(msg.profileId);

    case "RECRUITERS_IMPORT": {
      return importRecruiters(msg.entries, msg.profileId);
    }

    case "RECRUITERS_CLEAR":
      return clearRecruiters(msg.profileId);

    case "RECRUITER_SEND":
      return sendToRecruiter(msg.email, msg.profileId, { dryRun: !!msg.dryRun });

    case "GET_CAPTURES": {
      const { captures = [] } = await chrome.storage.local.get("captures");
      return { ok: true, captures };
    }

    case "CLEAR_CAPTURES":
      await serialize(() => chrome.storage.local.set({ captures: [] }));
      return { ok: true };

    case "CLEAR": {
      batchesDone = 0;
      building = false;
      resetFeedScroll();
      queue.length = 0;
      queued.clear();
      checkQueue.length = 0;
      checked.clear();
      acceptedCount = 0;
      tellFeed({ type: "ACCEPTED", count: 0 });
      visitedCount = 0;
      savedCount = 0;
      skippedCount = 0;
      generatedCount = 0;
      await clearJobs();

      // Forget, do not re-scan. Clear empties the list and leaves it empty;
      // dropping each tab's dedupe only makes sure the next Start can find
      // those cards again rather than treating them as already seen.
      for (const id of await feedTabIds()) {
        await chrome.tabs.sendMessage(id, { type: "FORGET" }).catch(() => {});
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: `unknown message type: ${msg?.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "JOB_FOUND") {
    // A card the feed found is a candidate, not yet a caught item. The
    // collector is asked about it first; only what it does not already have
    // gets stored, shown, and queued for the real work.
    if (sender.tab) enqueueCheck(msg.job);
    return false;
  }
  if (msg?.type === "FEED_STATUS") {
    noteFeedStatus(msg.status, sender.tab?.id);
    return false;
  }
  // Auto Fill's messages to the sample form page; the page answers them.
  if (msg?.type === "AUTOFILL_RUN" || msg?.type === "AUTOFILL_CATCH") return false;

  (async () => {
    let reply;
    try {
      reply = await handle(msg);
    } catch (err) {
      reply = { ok: false, error: err?.message || String(err) };
    }
    try {
      sendResponse(reply);
    } catch {
      // The panel can close mid-request, taking its port with it. Everything
      // is already in storage, so there is nothing to recover.
    }
  })();

  return true; // async reply
});
