// Everything about a Manual Generate run — which bid profile applies, the
// duplicate check, the prompt, the ChatGPT call (direct API key), the resume
// HTML build, and the save to the collector — now lives here, in the app.
//
// This replaces an earlier design (see this file's git history) where the
// extension's background.js owned the ChatGPT call and the save itself,
// asking this module only to resolve which profile/prompt/settings applied
// (RESOLVE_WRITER). That design turned out to be the actual cause of the
// Manual Generate hangs: background.js runs as a Chrome MV3 service worker,
// which Chrome can — and does — kill mid-operation with zero recovery,
// silently abandoning whatever fetch/await it was in the middle of. A Node
// process has no such lifecycle, so the fix is to do all of it here instead.
//
// What has to stay in the extension: literally typing a prompt into a real
// ChatGPT browser tab and reading the reply back (askChatGptTab, unchanged,
// in background.js) — that's a real browser mechanic this process cannot do.
// Everything else routes through it only for that one mechanical step (see
// completeChat's "auto" branch below, which calls back into the extension via
// eng.api.fromPanel({type:"CHATGPT_TAB_RUN", ...})).
//
// This module is called from main.js's `extServer.on("message", ...)`
// handler for inbound `{type:"appRequest", payload:{type:"RESOLVE_WRITER"|
// "PREFLIGHT_CHECKLIST"|"GENERATE_MANUAL", ...}}` frames — the reverse
// direction of the app→extension `fromPanel` channel, used when the
// extension needs something only the app should decide, or (for
// GENERATE_MANUAL) wants the whole thing done for it.

const fs = require("fs/promises");
const path = require("path");
const { app } = require("electron");

// The backend may now be a tunnel URL on another machine (the VPS running
// this app talks to the collector back on the home PC), not localhost — set
// both via env vars before starting the app. COLLECTOR_API_KEY must match
// the collector's own API_KEY once that is set, or every call here gets 401.
const COLLECTOR_BASE = process.env.COLLECTOR_BASE || "http://localhost:4500";
const COLLECTOR_API_KEY = process.env.COLLECTOR_API_KEY || "";
const USERS_ENDPOINT = `${COLLECTOR_BASE}/api/users`;
const CHECK_ENDPOINT = `${COLLECTOR_BASE}/get-item`;
const SAVE_ENDPOINT = `${COLLECTOR_BASE}/save-data`;
const FETCH_TIMEOUT_MS = 10000;
const STOPPED = "stopped by user";

// jobright-monitor/ is a sibling of desktop-app/ at the repo root in a
// source checkout — this file lives at desktop-app/src/bid-profiles.js, so
// ../.. is the repo root. A packaged build carries no such sibling: its
// build step (scripts/build.js) stages the same folder's contents under
// resources/extension instead (see main.js's identical EXTENSION_DIR) — this
// has to resolve the same way, or a packaged app looks for style templates
// at a "jobright-monitor" folder that was never packaged.
const JOBRIGHT_MONITOR_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, "extension")
  : path.join(__dirname, "..", "..", "jobright-monitor");

const collectorHeaders = () => (COLLECTOR_API_KEY ? { "x-api-key": COLLECTOR_API_KEY } : {});

function describeFetchError(err, url) {
  return err?.name === "TimeoutError" || err?.name === "AbortError"
    ? `no response in ${FETCH_TIMEOUT_MS / 1000}s`
    : `${err?.message || err} — is ${url} running?`;
}

// The same dashboard records background.js used to fetch itself.
async function listProfiles() {
  try {
    const res = await fetch(USERS_ENDPOINT, { headers: collectorHeaders(), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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

// --- Resume style templates + HTML builder (ported from background.js
// verbatim where pure; loadTemplate itself reads the template file straight
// off disk here instead of through chrome.runtime.getURL+fetch, since this
// runs in Node, not a browser extension). ---------------------------------

const RESUME_STYLES = {
  "DE-1": "resume_temples/resume-template-DE-1.html",
  "SF-1": "resume_temples/resume-template-sf1.html",
  "SF-2": "resume_temples/resume-template-sf2.html",
  "DE-2": "resume_temples/resume-template-de2.html"
};

// Styles added from the panel are shared by every profile: a name and the
// template's HTML, kept in that browser profile's own chrome.storage.local
// (by style name: { [name]: { html } }), read through the engine's storage
// proxy the same way readSettings reads "profile".
async function getProfileStyles(eng, _profileId) {
  const { customStyles = {} } = await eng.api.chrome.storage.local.get("customStyles");
  return customStyles;
}

const templateCache = new Map();

// `onFallback`, when given, is told when a requested style could not be
// found, so the caller can surface it as a warning rather than silently
// building in the wrong style.
async function loadTemplate(eng, style, profileId, onFallback = () => {}) {
  if (style && !Object.hasOwn(RESUME_STYLES, style)) {
    const custom = (await getProfileStyles(eng, profileId))[style];
    if (custom?.html) return custom.html;
  }

  const key = Object.hasOwn(RESUME_STYLES, style) ? style : DEFAULT_RESUME_STYLE;
  if (style && key !== style) {
    onFallback(`resume style "${style}" was not found — built with the default style (${DEFAULT_RESUME_STYLE}) instead`);
  }
  if (templateCache.has(key)) return templateCache.get(key);

  const file = RESUME_STYLES[key];
  const filePath = path.join(JOBRIGHT_MONITOR_ROOT, file);
  let text;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch {
    throw new Error(`could not read ${file} — check it exists at ${filePath}`);
  }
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
  // in it is a much safer thing to hand around.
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
    data.EDUCATION.forEach((e, i) => {
      if (!e.degrees.length) warnings.push(`no degree for school ${i + 1}${e.school ? ` (${e.school})` : ""}`);
    });
    const filled = fillEducation(html, data.EDUCATION);
    if (filled) html = filled;
    else warnings.push('template has no <div class="edu-item"> — education kept from the template');
  } else {
    warnings.push("no EDUCATION in the answer — education kept from the template");
  }

  if (data.CERTIFICATIONS.length) {
    const filled = fillCertifications(html, data.CERTIFICATIONS);
    if (filled) html = filled;
    else warnings.push('template has no class="cert-item" — certifications left out');
  } else {
    html = removeByClass(removeByClass(html, "cert-section"), "cert-item");
  }

  const blocks = [...html.matchAll(JOB_BLOCK_RE)];
  if (blocks.length) {
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const start = first.index;
    const end = last.index + last[0].length;
    const indent = html.slice(html.lastIndexOf("\n", start) + 1, start);
    const jobs = data.EXPERIENCE.map((e, i) => jobHtml(first[0], e, i)).join(`\n\n${indent}`);
    html = html.slice(0, start) + jobs + html.slice(end);
  } else {
    warnings.push('template has no <div class="job"> block — employer lines kept from the template');
    html = html.replace(/(<ul[^>]*data-exp="(\d+)"[^>]*>)([\s\S]*?)(<\/ul>)/g, (_m, open, n, _inner, close) => {
      const bullets = data.EXPERIENCE[Number(n)]?.bullets || [];
      return bullets.length ? `${open}\n${bulletsHtml(bullets)}\n    ${close}` : `${open}${close}`;
    });
  }

  return { html, warnings };
}

// --- Reading the model's answer (ported verbatim — pure parsing, no chrome
// dependency; see background.js's own long header comment for why this is
// parsed rather than eval'd / Function'd, and what it tolerates). ---------

const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

const QUOTES = {
  '"': '"',
  "'": "'",
  "`": "`",
  "“": "”",
  "‘": "’"
};

const BARE_VALUES = {
  true: "true",
  false: "false",
  null: "null",
  undefined: "null",
  NaN: "null",
  Infinity: "null"
};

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

function closesValue(src, i) {
  let k = i + 1;
  while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
  return k >= src.length || ",}];:\n\r".includes(src[k]);
}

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
        value += ESCAPES[n] ?? n;
      }
      continue;
    }

    if (c === close && (!ambiguous || closesValue(src, i))) return { value, end: i };

    value += c;
  }
  throw new Error("unterminated string in the model's answer");
}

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

      out += JSON.stringify(text);

      let k = i;
      while (k < src.length && /\s/.test(src[k])) k++;
      if (QUOTES[src[k]]) out += ",";
      continue;
    }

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
        i++;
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

const stripFence = (raw) => {
  const whole = raw.match(/^\s*```(?:js|javascript|json)?\s*\r?\n([\s\S]*?)\r?\n?```\s*$/i);
  if (whole) return whole[1];
  const inner = raw.match(/```(?:js|javascript|json)?\s*\r?\n([\s\S]*?)```/i);
  return inner ? inner[1] : raw;
};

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

function fromProfileShape(d) {
  if (!d || typeof d !== "object" || typeof d.SUMMARY === "string") return d;
  const r = d.resume && typeof d.resume === "object" && !Array.isArray(d.resume) ? d.resume : d;
  if (typeof r.summary !== "string") return d;

  const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const list = (v) => (Array.isArray(v) ? v : []);
  const contact = d.contact || r.contact || {};

  return {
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
    EDUCATION: list(r.education).map((e) => [str(e.school), [[str(e.degree), str(e.field)]], str(e.year ?? e.duration)]),
    coverletter: coverLetterOf(d) ?? coverLetterOf(r),
    atsScore: d.ATS_score ?? d.ats_score ?? r.ATS_score ?? r.ats_score
  };
}

function parseModelAnswer(raw) {
  const src = stripFence(String(raw));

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

  if (!data && !declared) {
    const open = src.indexOf("{");
    const end = open === -1 ? -1 : findMatchingBracket(src, open);
    if (end !== -1) data = parseObjectLiteral(src.slice(open, end + 1));
  }

  if (!data) {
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

  if (!coverletter) coverletter = coverLetterOf(data);

  const strings = (a) =>
    Array.isArray(a) ? a.filter((s) => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [];

  const fields = (a) => (Array.isArray(a) ? a.map((s) => (typeof s === "string" ? s.trim() : "")) : []);

  const EXPERIENCE = (Array.isArray(data.EXPERIENCE) ? data.EXPERIENCE : []).map((entry) => {
    const parts = fields(entry);
    if (/\s\|\s/.test(parts[2] || "") && (parts[3] || "").length > 40) {
      const [location, dates] = parts[2].split(/\s\|\s/);
      parts.splice(2, 1, location.trim(), dates.trim());
    }
    const [company = "", role = "", location = "", dates = "", ...bullets] = parts;
    return { company, role, location, dates, bullets: bullets.filter(Boolean) };
  });

  const degreeOf = (d) =>
    Array.isArray(d) ? { degree: fields(d)[0] || "", field: fields(d)[1] || "" } : { degree: String(d).trim(), field: "" };

  const isPeriod = (v) =>
    typeof v === "number" ||
    (typeof v === "string" && v.trim().length <= 30 && /\b(?:19|20)\d{2}\b|\bpresent\b/i.test(v));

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

// --- Collector: duplicate check + save (ported from background.js verbatim,
// just with FETCH_TIMEOUT_MS/describeFetchError/COLLECTOR_BASE already
// shared with listProfiles above instead of a second copy) ----------------

async function postJson(url, body, signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: abort
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { res, data };
}

// Asks the collector whether each profile's tab already holds this job, by
// company and title. Only the exact answer { code: 200, msg: "already exist" }
// counts a profile out — anything else, a different code/message, a non-200,
// or no reply at all, is treated as "not a duplicate", so the check failing
// open can never silently cost a profile a job.
async function checkExisting(job, signal, profiles) {
  const pending = [];
  const existing = [];
  const errors = [];
  for (const profile of profiles) {
    try {
      const { res, data } = await postJson(
        CHECK_ENDPOINT,
        { company: job.company, job_title: job.title, user: profile.name },
        signal
      );
      if (res.ok && data?.code === 200 && data?.msg === "already exist") existing.push(profile.name);
      else pending.push(profile);
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push(`${profile.name}: ${describeFetchError(err, CHECK_ENDPOINT)}`);
      pending.push(profile);
    }
  }
  return { pending, existing, error: errors.length ? errors.join("; ") : null };
}

// The cover letter goes out wrapped in a <textarea> so it drops straight into
// a form on the other side — escaped on the way in (textarea content is
// RCDATA, so a literal "</textarea>" in the letter would close the element
// early otherwise).
const wrapCoverLetter = (text) => (text ? `<textarea>${escapeHtml(text)}</textarea>` : null);

// One profile's resume for a job: the job's own description, that profile's
// resume and cover letter, filed under that profile's tab (`user`).
async function saveJob(job, detail, resume, signal, user) {
  const payload = {
    job_url: job.source === "ziprecruiter" ? detail?.url || job.href : job.href,
    job_des: detail.descriptionHtml,
    resume: resume?.html ?? null,
    coverletter: wrapCoverLetter(resume?.coverletter),
    company: job.company,
    job_title: job.title,
    ats_score: resume?.data?.atsScore || null,
    user
  };

  try {
    const { res, data } = await postJson(SAVE_ENDPOINT, payload, signal);
    if (res.ok) return { ok: true, status: res.status };
    const detailMsg = data?.error?.message || data?.error || data?.message || data?.detail;
    const error = detailMsg ? `HTTP ${res.status} — ${detailMsg}` : `HTTP ${res.status} ${res.statusText}`;
    return { ok: false, status: res.status, error };
  } catch (err) {
    if (signal?.aborted) return { ok: false, stopped: true, error: STOPPED };
    return { ok: false, error: describeFetchError(err, SAVE_ENDPOINT) };
  }
}

// The pasted text, as the markup /save-data stores in job_des. Typed text has
// no HTML of its own, so its blank lines are turned into paragraphs and its
// single newlines into breaks, escaped first so a posting that mentions a tag
// cannot inject one.
const manualDescriptionHtml = (text) =>
  text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("\n");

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

// --- Talking to ChatGPT (ported from background.js's completeChat; only the
// "auto" branch is adapted, since driving a real browser tab has to happen
// in the extension — everything else is a plain Node fetch). -------------

const OPENAI_CHAT_ENDPOINT = "https://api.openai.com/v1/chat/completions";
// Long enough to just not be a real limit — a reasoning model can legitimately
// take several minutes on a full resume; this is only here so a connection
// that's genuinely gone (not just slow) eventually gives up.
const CHAT_GENERATE_TIMEOUT_MS = 10 * 60 * 1000;

async function completeChat(eng, writer, messages, signal) {
  if (writer.aiMethod === "auto") {
    const prompt = messages.map((m) => m.content).join("\n\n");
    const result = await eng.api
      .fromPanel(
        {
          type: "CHATGPT_TAB_RUN",
          prompt,
          sessionMode: writer.chatgptSession,
          modelLabel: writer.chatgptModel,
          timeoutMs: CHAT_GENERATE_TIMEOUT_MS,
          batch: true
        },
        { timeoutMs: CHAT_GENERATE_TIMEOUT_MS + 30000, signal }
      )
      .catch((err) => (signal?.aborted ? { stopped: true } : { ok: false, error: err?.message || String(err) }));
    if (result?.stopped) return { ok: false, stopped: true };
    if (!result?.ok) return { ok: false, error: result?.error || "the ChatGPT tab gave no answer" };
    return { ok: true, text: result.text, model: writer.chatgptModel || "chatgpt" };
  }

  if (!writer.apiKey) {
    return { ok: false, error: "no API key set — add it under ChatGPT Settings (the GPT button)" };
  }

  const timeout = AbortSignal.timeout(CHAT_GENERATE_TIMEOUT_MS);
  const abort = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    const res = await fetch(OPENAI_CHAT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${writer.apiKey}` },
      body: JSON.stringify({ model: writer.model, messages }),
      signal: abort
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} — ${data?.error?.message || res.statusText}` };
    }
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) return { ok: false, error: "the model returned an empty answer" };
    return { ok: true, text, model: data?.model || writer.model };
  } catch (err) {
    if (signal?.aborted) return { ok: false, stopped: true };
    return {
      ok: false,
      error:
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? `no answer in ${CHAT_GENERATE_TIMEOUT_MS / 1000}s`
          : `${err?.message || err}`
    };
  }
}

// --- Orchestration: one profile's resume, and the whole Manual Generate run.

// `onStage` hears "waiting" as the request goes out and "building" once the
// answer is back and being laid into the template.
async function generateResume(eng, profile, detail, signal, onStage = () => {}) {
  const description = detail.descriptionText;
  if (!description) {
    return { ok: false, skipped: true, error: "no description was read from the page" };
  }

  const settings = await readSettings(eng);
  const writer = writerFor(settings, profile);
  if (writer.aiMethod !== "auto" && !writer.apiKey) {
    return { ok: false, error: "no API key set — add it under ChatGPT Settings (the GPT button)" };
  }

  const useMaster = writer.masterResumeMode !== "none";
  const masterResume = useMaster ? (writer.masterResume || "").trim() : "";
  const userContent = masterResume
    ? `=== JOB DESCRIPTION ===\n${description}\n\n=== MASTER RESUME ===\n${masterResume}`
    : description;
  const messages = [
    { role: "system", content: writer.prompt },
    { role: "user", content: userContent }
  ];

  onStage("waiting");
  const reply = await completeChat(eng, writer, messages, signal);
  if (reply.stopped) return { stopped: true };
  if (!reply.ok) return reply;
  const text = reply.text;

  onStage("building");
  let template;
  const styleWarnings = [];
  try {
    template = await loadTemplate(eng, writer.resumeStyle, profile.id, (msg) => styleWarnings.push(msg));
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  let parsed;
  try {
    parsed = parseModelAnswer(text);
  } catch (err) {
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
    model: reply.model
  };
}

// The profile a Manual Generate run is for — the bid profile linked to this
// browser profile, the only one Manual Generate ever builds for.
async function selectedProfilesFor(linkedProfileId) {
  const list = await listProfiles();
  if (!list.ok) return { ok: false, error: `could not load the profiles — ${list.error}` };
  if (!linkedProfileId) {
    return { ok: false, error: "no bid profile linked to this browser profile — link one under Browser Profile" };
  }
  const profile = list.profiles.find((p) => String(p.id) === String(linkedProfileId));
  if (!profile) {
    return {
      ok: false,
      error: "the bid profile linked to this browser profile is no longer on the dashboard — link another under Browser Profile"
    };
  }
  return { ok: true, profiles: [profile] };
}

// The whole Manual Generate run: duplicate check, then generate-and-save for
// the linked profile — run here, in the app, so none of it can be cut short
// by Chrome tearing down the extension's service worker partway through.
// `onStatus({stage, profile})` mirrors the old MANUAL_STATUS broadcasts, for
// a caller that wants to relay progress; main.js's caller (as of this pass)
// does not yet relay it onward to the extension's own side panel — see this
// change's own notes for why that's deferred rather than wired up now.
async function generateManual(eng, job, linkedProfileId, signal, onStatus = () => {}) {
  const company = String(job?.company || "").trim();
  const title = String(job?.title || "").trim();
  const url = String(job?.url || "").trim();
  const description = String(job?.description || "").trim();

  if (!company || !title || !description) {
    return { ok: false, error: "company, job title and job description are all required" };
  }

  const selection = await selectedProfilesFor(linkedProfileId);
  if (!selection.ok) return { ok: false, error: selection.error };

  const jobRecord = { href: url, company, title };
  const check = await checkExisting(jobRecord, signal, selection.profiles);
  if (!check.pending.length) {
    return { ok: true, duplicate: true, existingOn: check.existing, results: [] };
  }

  const detail = {
    ok: true,
    descriptionFound: true,
    descriptionText: description,
    descriptionHtml: manualDescriptionHtml(description)
  };

  const results = [];
  for (const profile of check.pending) {
    onStatus({ stage: "generating", profile: profile.name });
    const resume = await generateResume(eng, profile, detail, signal, (stage) => onStatus({ stage, profile: profile.name }));
    const result = { profileId: profile.id, profileName: profile.name, resume, save: null };
    if (resume.ok) {
      onStatus({ stage: "saving", profile: profile.name });
      result.save = await saveJob(jobRecord, detail, resume, signal, profile.name);
    }
    results.push(result);
  }

  return {
    ok: true,
    duplicate: false,
    results,
    existingOn: check.existing,
    checkError: check.error
  };
}

module.exports = {
  listProfiles,
  readSettings,
  writerFor,
  resolveWriter,
  checklistFor,
  generateManual
};
