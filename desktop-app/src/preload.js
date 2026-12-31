// Runs before the extension's side panel page, in the app window.
//
// 1. Gives the page the chrome.* it uses, carried over IPC to the main
//    process, where the extension's background.js and the MCP browser live.
// 2. Adds the browser bar above the panel: the browsers running on this PC
//    and their profiles, or a new Chrome to start; Connect / Disconnect,
//    the status, and the always-on-top pin.

const { ipcRenderer } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { STEPS, describeRun, noteStatus, summarize, elapsed } = require("./run-state");

// The app's logo for the title bar, twice: teal lines for the light theme,
// and for the dark one the same inverted inside the unicorn's silhouette —
// aqua where it was empty, the lines cut out — with a stroked outline. The panel is served from the
// extension's folder, which does not hold them, so they go in as data URLs.
function logoUrl(file) {
  try {
    const mime = file.endsWith(".svg") ? "image/svg+xml" : "image/png";
    return `data:${mime};base64,${fs.readFileSync(path.join(__dirname, "..", "assets", file)).toString("base64")}`;
  } catch {
    return ""; // no logo: the name alone
  }
}
const LOGO = logoUrl("logo.png");
const LOGO_DARK = logoUrl("logo-dark.png") || LOGO;
// A plain black silhouette of Octo Browser's icon, for the Octo Settings button —
// that button follows the other icon buttons' own look (a line glyph in
// --muted, --accent once picked), so a full-colour image there would be the
// odd one out; a CSS mask lets the one glyph still be recolored the same way.
const OCTO_MASK = logoUrl("octo-browser-mask.png");
const OCTO_ICON = logoUrl("octo-browser-icon.png");
const CHROME_ICON = logoUrl("chrome-icon.svg");

// ---------------------------------------------------------------------------
// chrome.*, as the panel calls it
// ---------------------------------------------------------------------------

function eventSource() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    emit: (...args) => {
      for (const fn of [...listeners]) {
        try {
          fn(...args);
        } catch (err) {
          console.error(err);
        }
      }
    }
  };
}

const messageListeners = new Set();
const onActivated = eventSource();
const onUpdated = eventSource();

// The panel's listeners hear the background and the pages, as in Chrome. Its
// answers go nowhere: nothing in the extension asks the panel a question.
ipcRenderer.on("rt:message", (_e, message, sender) => {
  for (const fn of [...messageListeners]) {
    try {
      fn(message, sender || {}, () => {});
    } catch (err) {
      console.error(err);
    }
  }
});
ipcRenderer.on("tabs:activated", (_e, info) => onActivated.emit(info));
ipcRenderer.on("tabs:updated", (_e, id, changes, tab) => onUpdated.emit(id, changes, tab));

window.chrome = {
  runtime: {
    id: "bidbot-desktop",
    getURL: (p) => `app://ext/${String(p).replace(/^\//, "")}`,
    // GET_PROFILES just reads the shared, profile-agnostic bid-profile list
    // off the collector — the app can answer that directly itself (a plain
    // fetch, no browser needed at all), via app:getProfiles, rather than
    // waiting on whichever profile happens to be picked in the bar (which may
    // not be connected, may still be waking its service worker back up, or —
    // with none of them actually live right now — may never answer at all).
    // Everything else stays tied to that one picked profile.
    sendMessage: (message) => ipcRenderer.invoke(message?.type === "GET_PROFILES" ? "app:getProfiles" : "rt:send", message),
    onMessage: {
      addListener: (fn) => messageListeners.add(fn),
      removeListener: (fn) => messageListeners.delete(fn),
      hasListener: (fn) => messageListeners.has(fn)
    }
  },
  tabs: {
    query: (info) => ipcRenderer.invoke("tabs:query", info),
    create: (props) => ipcRenderer.invoke("tabs:create", props),
    onActivated,
    onUpdated
  },
  scripting: {
    // A function cannot cross IPC; its source can.
    executeScript: (details) =>
      ipcRenderer.invoke("scripting:exec", {
        ...details,
        func: typeof details.func === "function" ? details.func.toString() : details.func
      })
  },
  permissions: {
    request: async () => true,
    contains: async () => true
  }
};

// What only the app knows, for the panel's checks before a run: whether the
// browser is connected, or can be when the run starts.
window.bidbotDesktop = {
  connected: false, // to a browser: the Recruiter Bid list shows only then
  octo: false, // to an Octo Browser profile: Manual only, with Catch Job
  checkBrowser: () => ipcRenderer.invoke("app:checkBrowser"),
  catchJob: () => ipcRenderer.invoke("app:catchJob")
};

// ---------------------------------------------------------------------------
// The browser bar
//
// A row of circles, one per browser profile: every profile of every browser
// running on this PC, then Bid Bot's own profile in each Chrome the app can
// start itself. Picking a circle picks its browser and the one profile the
// app works in. Connect becomes "Turn on debugging" for a running browser
// whose remote debugging is off: that opens the setting in the browser, and
// the app connects as soon as it is switched on.
// ---------------------------------------------------------------------------

const BAR_CSS = `
/* The window's own title bar: the logo and the name to drag the window by,
   and minimize, maximize and close. The name is a two-line wordmark in the
   logo's teal. */
#bidbot-titlebar {
  --bt-teal: #319bba;
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--gap, 8px);
  height: 56px;
  padding: 0 var(--gutter, 8px);
  background: linear-gradient(180deg, color-mix(in srgb, var(--bt-teal) 9%, var(--surface, #fff)), var(--surface, #fff));
  color: var(--fg, #1d1d27);
  font-family: "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif;
  -webkit-app-region: drag;
  user-select: none;
  /* Pinned at the top of the window, above whatever scrolls below it. */
  position: sticky;
  top: 0;
  z-index: 21;
}
#bidbot-titlebar .bt-logo {
  flex: none;
  width: 40px;
  height: 40px;
  filter: drop-shadow(0 1px 2px color-mix(in srgb, var(--bt-teal) 35%, transparent));
}
/* One logo per theme, shown as the panel's own theme switches. */
#bidbot-titlebar .bt-logo-dark,
#bidbot-titlebar[data-theme="dark"] .bt-logo-light { display: none; }
#bidbot-titlebar[data-theme="dark"] .bt-logo-dark { display: block; }
/* Dark: a brighter aqua for the logo and the wordmark, with a soft glow, so
   both read on the navy; the gradient ends in the dark theme's lighter
   accent. */
#bidbot-titlebar[data-theme="dark"] {
  --bt-teal: #6fd6ee;
  background: linear-gradient(180deg, color-mix(in srgb, var(--bt-teal) 10%, var(--surface, #192f3d)), var(--surface, #192f3d));
}
/* The dark logo is the light one inverted inside its silhouette — the lines
   cut out, the spaces between them filled — with a crisp lavender stroke
   round its outline (#a9a4ff, the accent's family, between the aqua and the
   navy), drawn into the image itself. Nothing blurred on top. */
#bidbot-titlebar[data-theme="dark"] .bt-logo { filter: none; }
#bidbot-titlebar[data-theme="dark"] .bt-title {
  background-image: linear-gradient(90deg, #8be3f6, var(--accent, #8b85f5));
}
#bidbot-titlebar .bt-name {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  white-space: nowrap;
  overflow: hidden;
}
#bidbot-titlebar .bt-kicker {
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.24em;
  text-transform: uppercase;
  color: var(--bt-teal);
}
#bidbot-titlebar .bt-title {
  font-size: 20px;
  font-weight: 800;
  line-height: 1.05;
  letter-spacing: -0.01em;
  background: linear-gradient(90deg, var(--bt-teal), var(--accent, #6a5fdb));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
/* The panel's own User Settings button, under the browser bar: the one
   there replaces it. */
#openUserSettings { display: none; }
/* The window is one column of three equal parts: Auto and Manual take two, so
   they end where Stop ends, and the run's status takes the third. */
.titlebar {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
#modeSwitch { grid-column: span 2; }
.mode { flex: 1 1 0; width: auto; }
/* Browser Profile: each browser profile in use, and the bid profile it is
   linked to. */
#linkPanel .lp-head,
#linkPanel .lp-row {
  display: grid;
  grid-template-columns: 1fr 1.1fr auto;
  gap: 10px;
  align-items: center;
}
#linkPanel .lp-head { margin-bottom: 6px; }
#linkPanel .lp-head .field-label { margin: 0; }
#linkPanel .lp-row { padding: 7px 0; border-top: 1px solid var(--line-soft, #e6e6ee); }
/* Connector token: its own row above the Browser/Bid profile grid, same
   field-label/.hint/.controls shape as the rest of the app's forms rather
   than the 3-column grid .lp-row/.lp-head use. */
#linkPanel .lp-token-row { padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid var(--line-soft, #e6e6ee); }
#linkPanel .lp-token-row .controls { display: flex; align-items: center; gap: 6px; margin-top: 4px; flex-wrap: nowrap; }
/* .form input[type="text"] sets width:100%, which — inside a wrapping flex
   row — claims the whole row and pushes Copy/Rotate onto their own line
   below it. flex-basis here (not width) is what actually sizes a flex item. */
#linkPanel .lp-token-row .lp-token { width: auto; flex: 1 1 auto; min-width: 0; }
#linkPanel .lp-token-row .lp-token-copy,
#linkPanel .lp-token-row .lp-token-rotate { flex: none; }
#linkPanel .lp-row:first-of-type { border-top: 0; }
#linkPanel .lp-name { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12.5px; font-weight: 600; }
#linkPanel .lp-name-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#linkPanel select { width: 100%; min-width: 0; }
#linkPanel .form-actions { margin-top: 10px; }
/* The status dot, Select button and log line each row also carries —
   folded in from what used to be the separate "Run several profiles at
   once" panel. */
#linkPanel .lp-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--muted, #767685); }
#linkPanel .lp-row[data-state="connected"] .lp-dot { background: var(--ok, #12915f); }
#linkPanel .lp-select {
  flex: none;
  height: 26px;
  padding: 0 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--fg, #1d1d27);
  background: var(--bg, #f6f6fa);
  border: 1px solid var(--line, #dcdce6);
  border-radius: 7px;
  cursor: pointer;
}
#linkPanel .lp-select:disabled { opacity: 0.55; cursor: default; }
/* What the profile is doing: Read → Write → Save, a running clock, and —
   only when it is stuck or failed — Retry and Skip. */
#linkPanel .lp-summary { margin-bottom: 8px; font-size: 12px; font-weight: 600; color: var(--fg, #1d1d27); }
#linkPanel .lp-summary:empty { display: none; }
#linkPanel .lp-run { grid-column: 1 / -1; min-width: 0; font-size: 11.5px; line-height: 1.4; color: var(--muted, #767685); }
#linkPanel .lp-run[hidden] { display: none; }
#linkPanel .lp-run-top { display: flex; align-items: center; gap: 8px; }
#linkPanel .lp-run-label { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
#linkPanel .lp-run-time { flex: none; font-variant-numeric: tabular-nums; }
#linkPanel .lp-run-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#linkPanel .lp-run-title:empty { display: none; }
#linkPanel .lp-steps { flex: none; display: flex; gap: 3px; }
#linkPanel .lp-steps[hidden] { display: none; }
#linkPanel .lp-step { width: 16px; height: 4px; border-radius: 2px; background: var(--line, #dcdce6); }
#linkPanel .lp-step[data-on="done"] { background: var(--ok, #12915f); }
#linkPanel .lp-step[data-on="now"] { background: var(--accent, #6a5fdb); animation: bb-pulse 1.2s ease-in-out infinite; }
#linkPanel .lp-run[data-tone="working"] .lp-run-label { color: var(--fg, #1d1d27); }
#linkPanel .lp-run[data-tone="done"] .lp-run-label { color: var(--ok, #12915f); }
#linkPanel .lp-run[data-tone="attention"] { padding: 6px 8px; border-radius: 7px; background: var(--warn-soft, #fdf1df); }
#linkPanel .lp-run[data-tone="attention"] .lp-run-label { color: var(--warn, #a15c07); font-weight: 600; }
#linkPanel .lp-run[data-tone="attention"] .lp-step[data-on="now"] { background: var(--warn, #a15c07); animation: none; }
#linkPanel .lp-run-actions { display: flex; gap: 6px; margin-top: 5px; }
#linkPanel .lp-run-actions[hidden] { display: none; }
@media (prefers-reduced-motion: reduce) { #linkPanel .lp-step { animation: none !important; } }
/* Shown in linkPanel while it is still loading (fillLinkPanel's own awaits —
   Octo's profiles, the running browsers, the bid profiles) — the panel is
   otherwise simply blank for that stretch, which reads as broken rather
   than as "still coming". */
#linkPanel .lp-loading { display: flex; align-items: center; gap: 8px; padding: 14px 2px; color: var(--muted, #767685); font-size: 12.5px; }
#linkPanel .lp-spinner { flex: none; width: 15px; height: 15px; border: 2px solid var(--line, #d8d8e2); border-top-color: var(--accent, #6b4eff); border-radius: 50%; animation: lp-spin 0.7s linear infinite; }
@keyframes lp-spin { to { transform: rotate(360deg); } }
/* Octo Settings' Save/Load row, as the two columns above it rather than
   each button its own width. */
.octo-actions { margin-top: 10px; }
.octo-actions button { width: 100%; }
body > .gpt-panel {
  flex: none;
  max-height: 70vh;
  overflow-y: auto;
  margin: 0;
  padding: var(--gutter, 8px);
  border: 0;
  border-bottom: 1px solid var(--panel-line);
  border-radius: 0;
}
#bidbot-titlebar .bt-buttons {
  flex: none;
  display: flex;
  gap: 4px;
}
#bidbot-titlebar .bt-btn {
  width: 28px;
  min-width: 0;
  height: 28px;
  min-height: 0;
  padding: 0;
  margin: 0;
  display: grid;
  place-items: center;
  color: var(--muted, #767685);
  background: transparent;
  border: 0;
  border-radius: 8px;
  -webkit-app-region: no-drag;
  cursor: default;
  transition: background 0.12s ease, color 0.12s ease;
}
#bidbot-titlebar .bt-btn:hover { background: var(--sunken, #eef0f5); color: var(--fg, #1d1d27); }
#bidbot-titlebar .bt-close:hover { background: #e5484d; color: #fff; }
#bidbot-titlebar .bt-btn:focus-visible { outline: 2px solid var(--accent, #6a5fdb); outline-offset: -2px; }
#bidbot-titlebar .bt-btn svg { display: block; }
#bidbot-titlebar[data-maximized="1"] .bt-max-icon,
#bidbot-titlebar:not([data-maximized="1"]) .bt-restore-icon { display: none; }

#bidbot-bar {
  flex: none;
  display: grid;
  gap: var(--gap, 8px);
  padding: 0 var(--gutter, 8px) var(--gutter, 8px);
  background: var(--surface, #fff);
  border-bottom: 1px solid var(--line, #dcdce6);
  font: 12px/1.4 system-ui, "Segoe UI", sans-serif;
  color: var(--fg, #1d1d27);
  /* Pinned right below the title bar, so both stay in view as the panel
     below scrolls. */
  position: sticky;
  top: 56px;
  z-index: 20;
}
/* Who the bot is working as, with the way to connect at the row's end. */
#bidbot-bar .bb-who {
  display: flex;
  align-items: center;
  gap: var(--gap, 8px);
  min-width: 0;
  height: var(--control, 32px);
}
/* The tools, as one cohesive group rather than six separate boxes — a shared
   surface and a hairline between each, with only the group's own corners
   rounded, the way a segmented control reads as one control. The surface
   itself is a vertical gradient: white along the horizontal midline (the
   baseline the icons sit on), mirrored the same both up to the top edge
   and down to the bottom edge, fading out to the same --surface colour
   the bar itself (and the avatar row above it) already sits on, rather
   than a separate colour of its own. */
#bidbot-bar .bb-tools {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  background: linear-gradient(to bottom, var(--surface, #fff) 0%, #fff 50%, var(--surface, #fff) 100%);
  border: 1px solid var(--line, #dcdce6);
  border-radius: 10px;
  overflow: hidden;
}
#bidbot-bar .bb-tools button + button { border-left: 1px solid var(--line, #dcdce6); }
#bidbot-bar .bb-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--muted, #767685);
}
#bidbot-bar[data-state="connected"] .bb-dot { background: var(--ok, #12915f); }
#bidbot-bar[data-state="connecting"] .bb-dot,
#bidbot-bar[data-state="waiting"] .bb-dot { background: var(--accent, #6a5fdb); animation: bb-pulse 1.2s ease-in-out infinite; }
#bidbot-bar[data-error="1"] .bb-dot { background: var(--err, #d6395a); }
@keyframes bb-pulse { 50% { opacity: 0.3; } }
/* The browser profiles as a stack of round avatars, each overlapping the one
   before by a fifth of its width. Every circle is the same plain circle; only
   its colour differs. The picked one wears a ring and sits on top. */
#bidbot-bar .bb-browsers {
  flex: none;
  display: flex;
  align-items: center;
  padding: 0 0 0 6px; /* the first circle's overlap */
}
#bidbot-bar .bb-avatar {
  position: relative;
  flex: none;
  width: 28px;
  min-width: 0;
  height: 28px;
  min-height: 0;
  box-sizing: border-box;
  margin-left: -6px;
  padding: 0;
  border-radius: 50%;
  /* Thin, and the bar's own background rather than pure white — enough to
     separate one overlapping circle from the next without reading as a
     bright halo around a circle standing on its own (the only time it's
     at all noticeable is where two overlap). */
  border: 1px solid var(--surface, #fff);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  line-height: 24px;
  text-align: center;
  cursor: pointer;
  box-shadow: var(--lift, 0 1px 2px rgba(20, 20, 30, 0.14));
  transition: box-shadow 0.12s ease, transform 0.12s ease;
  /* The browser's own icon, as the circle's picture — see fillChoices.
     Filling the circle (cover, not a padded inset) is what actually reads
     as "this circle's picture is a logo", not a small sticker on a blank
     one; border-radius on the button itself already keeps it round. */
  background-color: var(--surface, #fff);
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
}
#bidbot-bar .bb-avatar.bb-new { font-size: 17px; font-weight: 600; line-height: 23px; }
#bidbot-bar .bb-avatar:hover:not(:disabled),
#bidbot-bar .bb-avatar:focus-visible { z-index: 3; outline: none; transform: translateY(-1px); }
#bidbot-bar .bb-avatar[aria-checked="true"] {
  z-index: 2;
  box-shadow: 0 0 0 2px var(--accent, #6a5fdb);
}
/* The circle right after a picked one would otherwise overlap it by the
   same 6px as any other pair — harmless normally (whichever is later in
   the stack just covers that sliver), but the picked circle is deliberately
   boosted above everything (z-index:2, right above) so its ring reads
   fully — which means it now also paints OVER the circle after it, cropping
   that one instead where they overlap. Easing off the overlap there keeps
   the picked ring intact without eating into its neighbour. */
#bidbot-bar .bb-avatar[aria-checked="true"] + .bb-avatar { margin-left: -2px; }
#bidbot-bar .bb-avatar:disabled { cursor: default; opacity: 1; }
/* An Octo Browser profile: square, to tell it from a Chrome one. */
#bidbot-bar .bb-avatar.bb-octo { border-radius: 7px; cursor: default; }
/* The profile's own name, now that the circle's picture is its browser's
   icon rather than a flat colour — a small badge in the corner, in the
   colour the whole circle used to be. */
#bidbot-bar .bb-avatar-badge {
  position: absolute;
  left: -3px;
  top: -3px;
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1.5px solid var(--surface, #fff);
  font-size: 8.5px;
  font-weight: 700;
  /* The palette is a light tint now, not a full-strength colour — white
     text would all but disappear on it, so dark reads instead. */
  color: #2a2a35;
}
/* The profile's name and its browser, under the circle the pointer is on. Lives on the page
   itself, not in the bar, so nothing in the bar can cover it. */
#bidbot-tip {
  position: fixed;
  z-index: 2147483647;
  padding: 4px 8px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  color: #fff;
  background: #1d1d27;
  border-radius: 5px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  pointer-events: none;
}
#bidbot-tip[hidden] { display: none; }
#bb-mini-toast {
  position: fixed;
  z-index: 2147483647;
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 11px 13px;
  background: #1f2430;
  color: #fff;
  border-radius: 9px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
  font: 500 12.5px/1.4 "Segoe UI", sans-serif;
  opacity: 0;
  transform: translateY(-6px);
  transition: opacity 0.18s ease, transform 0.18s ease;
}
#bb-mini-toast[hidden] { display: none; }
#bb-mini-toast.bb-mt-in { opacity: 1; transform: translateY(0); }
#bb-mini-toast .bb-mt-icon { flex: none; margin-top: 1px; color: #2fb67c; }
#bb-mini-toast .bb-mt-text { overflow-wrap: anywhere; }
#bidbot-bar .bb-browser-name {
  flex: 1 1 120px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fg-soft, #3d3d4b);
  font-weight: 600;
}
#bidbot-bar button {
  flex: none;
  height: var(--control, 32px);
  padding: 0 12px;
  font: inherit;
  font-weight: 600;
  color: var(--fg, #1d1d27);
  background: var(--bg, #f6f6fa);
  border: 1px solid var(--line, #dcdce6);
  border-radius: 8px;
  cursor: pointer;
}
#bidbot-bar button:hover:not(:disabled) { background: var(--sunken, #eef0f5); }
#bidbot-bar button.bb-stop {
  color: #fff;
  background: var(--err, #d6395a);
  border-color: var(--err, #d6395a);
}
#bidbot-bar button:disabled { opacity: 0.55; cursor: default; }
#bidbot-bar button.bb-primary {
  color: var(--accent-fg, #fff);
  background: var(--accent, #6a5fdb);
  border-color: var(--accent, #6a5fdb);
}
#bidbot-bar .bb-octo-settings,
#bidbot-bar .bb-user,
#bidbot-bar .bb-link,
#bidbot-bar .bb-server,
#bidbot-bar .bb-ai-admin {
  width: 100%;
  /* A bit taller than the row's other, text-labelled buttons — the bigger
     icons below need the room, not just more icon crammed into the same
     32px. */
  height: 38px;
  min-width: 0;
  padding: 0;
  font-size: 14px;
  /* The group around them (.bb-tools) now draws the shared surface, border
     and dividers — each button is just its icon and a hover state. */
  background: transparent;
  border: 0;
  border-radius: 0;
  /* Quieter than the bar's own text at rest — each icon earns its full
     colour on hover/focus/active instead of all six shouting at once. */
  color: var(--muted, #767685);
  transition: background 0.14s ease, color 0.14s ease, transform 0.14s ease;
}
#bidbot-bar .bb-tools button:hover:not(:disabled) {
  background: var(--surface, #fff);
  color: var(--accent, #6a5fdb);
}
#bidbot-bar .bb-tools button:hover:not(:disabled) svg,
#bidbot-bar .bb-tools button:hover:not(:disabled) .bb-octo-mask { transform: scale(1.08); }
#bidbot-bar .bb-tools button:active:not(:disabled) svg,
#bidbot-bar .bb-tools button:active:not(:disabled) .bb-octo-mask { transform: scale(0.94); }
#bidbot-bar .bb-octo-settings .bb-octo-mask,
#bidbot-bar .bb-user svg,
#bidbot-bar .bb-link svg,
#bidbot-bar .bb-server svg,
#bidbot-bar .bb-ai-admin svg {
  display: block;
  margin: auto;
  transition: transform 0.14s ease;
}
/* The Octo mascot's own silhouette, as a CSS mask rather than a full-colour
   image — a plain glyph in the same colour as the other icon buttons
   (currentColor would be simplest, but a mask's background-color does not
   follow it), --accent once picked or hovered, the same as theirs. */
#bidbot-bar .bb-octo-mask {
  width: 22px;
  height: 22px;
  background-color: var(--muted, #767685);
  -webkit-mask-image: var(--octo-mask-image);
  mask-image: var(--octo-mask-image);
  -webkit-mask-size: contain;
  mask-size: contain;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  transition: background-color 0.14s ease, transform 0.14s ease;
}
#bidbot-bar .bb-octo-settings:hover:not(:disabled) .bb-octo-mask,
#bidbot-bar button.bb-octo-settings[aria-expanded="true"] .bb-octo-mask { background-color: var(--accent, #6a5fdb); }
#bidbot-bar button.bb-octo-settings[aria-expanded="true"],
#bidbot-bar button.bb-user[aria-expanded="true"],
#bidbot-bar button.bb-link[aria-expanded="true"],
#bidbot-bar button.bb-ai-admin[aria-expanded="true"] {
  color: var(--accent, #6a5fdb);
  /* Raised/open state reads from background colour alone now, not a border
     change too -- a flatter, more consistent "this one's lifted" cue that
     matches the tools row's own hover state just above. */
  background: var(--accent-soft, #ece9fb);
}
#bidbot-bar .bb-status {
  min-width: 0;
  font-family: var(--log-font, monospace);
  font-size: 10.5px;
  color: var(--muted, #767685);
  overflow-wrap: anywhere;
}
#bidbot-bar[data-error="1"] .bb-status { color: var(--err, #d6395a); }
#bidbot-bar .bb-status[hidden] { display: none; }
`;

function buildBar() {
  const style = document.createElement("style");
  style.textContent = BAR_CSS;
  document.head.appendChild(style);

  const bar = document.createElement("div");
  bar.id = "bidbot-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Browser");
  // The title bar goes above everything, the browser bar under it.
  const titlebar = document.createElement("div");
  titlebar.id = "bidbot-titlebar";
  const icon = (path) =>
    `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
  titlebar.innerHTML = `
    <img class="bt-logo bt-logo-light" alt="" src="${LOGO}">
    <img class="bt-logo bt-logo-dark" alt="" src="${LOGO_DARK}">
    <span class="bt-name" aria-label="Valiant Sisu Bid Bot">
      <span class="bt-kicker">Valiant Sisu</span>
      <span class="bt-title">Bid Bot</span>
    </span>
    <span class="bt-buttons">
      <button type="button" class="bt-btn" data-act="minimize" title="Minimize" aria-label="Minimize">${icon('<path d="M4 8.5h8"/>')}</button>
      <button type="button" class="bt-btn" data-act="toggleMaximize" title="Maximize" aria-label="Maximize">
        <span class="bt-max-icon">${icon('<rect x="4" y="4" width="8" height="8" rx="2"/>')}</span>
        <span class="bt-restore-icon">${icon('<rect x="3.5" y="5.5" width="7" height="7" rx="1.6"/><path d="M6 5.5v-.7c0-.7.6-1.3 1.3-1.3h4c.7 0 1.3.6 1.3 1.3v4c0 .7-.6 1.3-1.3 1.3h-.8"/>')}</span>
      </button>
      <button type="button" class="bt-btn bt-close" data-act="close" title="Close" aria-label="Close">${icon('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>')}</button>
    </span>`;
  for (const button of titlebar.querySelectorAll(".bt-btn")) {
    button.addEventListener("click", () => ipcRenderer.invoke(`win:${button.dataset.act}`));
  }
  const maxButton = titlebar.querySelector('[data-act="toggleMaximize"]');
  const showMaximized = (on) => {
    titlebar.dataset.maximized = on ? "1" : "0";
    maxButton.title = on ? "Restore" : "Maximize";
    maxButton.setAttribute("aria-label", maxButton.title);
  };
  ipcRenderer.on("win:maximized", (_e, on) => showMaximized(on));

  // The logo and wordmark follow the panel's theme (data-theme on <html>).
  const followTheme = () => (titlebar.dataset.theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  followTheme();
  new MutationObserver(followTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  ipcRenderer.invoke("win:isMaximized").then(showMaximized, () => {});

  bar.innerHTML = `
    <div class="bb-who">
    <span class="bb-dot" aria-hidden="true"></span>
    <div class="bb-browsers" role="radiogroup" aria-label="Browser profile to work in"></div>
    <span class="bb-browser-name"></span>
    </div>
    <div class="bb-tools">
    <button type="button" class="bb-octo-settings" title="Octo Browser Settings" aria-label="Octo Browser Settings" aria-expanded="false" aria-controls="octoPanel">
      <span class="bb-octo-mask" aria-hidden="true" style="--octo-mask-image: url('${OCTO_MASK}')"></span>
    </button>
    <button type="button" class="bb-user" title="User Settings" aria-label="User Settings" aria-expanded="false" aria-controls="userPanel">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none"
           stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="9" cy="7" r="4"/><path d="M2 21v-1a6 6 0 0 1 6-6h3"/><circle cx="18" cy="17" r="2.5"/><path d="M18 12.5v2M18 19.5v2M13.5 17h2M20.5 17h2M14.8 13.8l1.4 1.4M19.8 18.8l1.4 1.4M14.8 20.2l1.4-1.4M19.8 15.2l1.4-1.4"/>
      </svg>
    </button>
    <button type="button" class="bb-link" title="Browser profiles (connector extension)" aria-label="Browser profiles (connector extension)" aria-expanded="false" aria-controls="linkPanel">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none"
           stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/>
        <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>
      </svg>
    </button>
    <button type="button" class="bb-server" title="Backend server URL and admin key (for extsrv: profiles)" aria-label="Backend server settings">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none"
           stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4" width="18" height="7" rx="1.6"/>
        <rect x="3" y="13" width="18" height="7" rx="1.6"/>
        <circle cx="7" cy="7.5" r="0.9" fill="currentColor" stroke="none"/>
        <circle cx="7" cy="16.5" r="0.9" fill="currentColor" stroke="none"/>
      </svg>
    </button>
    <button type="button" class="bb-ai-admin" title="Server-owned ChatGPT key, model and connector token" aria-label="ChatGPT settings">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="currentColor">
        <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/>
      </svg>
    </button>
    </div>
    <div class="bb-status" role="status">Looking for running browsers…</div>`;
  document.body.prepend(bar);
  document.body.prepend(titlebar);
  // User Settings: the panel's own form, moved beneath this bar, whose
  // button stands in for the one the panel has.
  let after = bar;
  for (const [selector, panelId, panelButton] of [[".bb-user", "userPanel", "openUserSettings"]]) {
    const button = bar.querySelector(selector);
    button.addEventListener("click", () => document.getElementById(panelButton)?.click());
    const panel = document.getElementById(panelId);
    if (!panel) continue;
    after.after(panel);
    after = panel;
    new MutationObserver(() => {
      button.setAttribute("aria-expanded", String(!panel.hidden));
      if (!panel.hidden) {
        showLinkPanel(false); // one panel at a time
        showOctoPanel(false);
      }
    }).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  }

  const browsersEl = bar.querySelector(".bb-browsers");
  const browserNameEl = bar.querySelector(".bb-browser-name");
  const tipEl = document.createElement("div");
  tipEl.id = "bidbot-tip";
  tipEl.setAttribute("role", "tooltip");
  tipEl.hidden = true;
  document.body.appendChild(tipEl);
  // A toast anchored under whichever toolbar button it answers — the app's
  // own tray-icon toast (main.js's showNotice) only ever shows while the
  // panel is folded away, so it never appeared for an action taken with the
  // panel open and in front of you, like this one.
  const miniToastEl = document.createElement("div");
  miniToastEl.id = "bb-mini-toast";
  miniToastEl.setAttribute("role", "status");
  miniToastEl.hidden = true;
  miniToastEl.innerHTML = `<svg class="bb-mt-icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8.5"/><path d="M6.2 10.3l2.4 2.4 5-5.4"/></svg><span class="bb-mt-text"></span>`;
  document.body.appendChild(miniToastEl);
  let miniToastTimer = null;
  function showMiniToast(el, text) {
    miniToastEl.querySelector(".bb-mt-text").textContent = text;
    miniToastEl.hidden = false;
    miniToastEl.classList.remove("bb-mt-in");
    void miniToastEl.offsetWidth; // restart the enter animation on a repeat click
    miniToastEl.classList.add("bb-mt-in");
    const at = el.getBoundingClientRect();
    const w = Math.min(260, window.innerWidth - 8);
    miniToastEl.style.width = `${w}px`;
    const left = Math.max(4, Math.min(window.innerWidth - w - 4, at.left + at.width / 2 - w / 2));
    miniToastEl.style.left = `${left}px`;
    miniToastEl.style.top = `${at.bottom + 8}px`;
    clearTimeout(miniToastTimer);
    miniToastTimer = setTimeout(() => (miniToastEl.hidden = true), 6000);
  }
  const statusEl = bar.querySelector(".bb-status");

  let choices = [];
  let chosen = null;
  let last = { state: "disconnected" };
  let waitingFor = null; // the browser whose debugging is being waited for
  let note = null; // what the app copied from the extension on connecting

  const choice = () => choices.find((c) => c.id === chosen) || null;

  const letterOf = (name) => (String(name).match(/[\p{L}\p{N}]/u)?.[0] || "?").toUpperCase();

  // One circle per profile: each profile with a window open in a running
  // browser — a browser running in the background with no window shows none —
  // then each Chrome the app can start, whose one profile is Bid Bot's own.
  // A circle's key is its browser's id and the profile's folder.
  const SEP = "\u0001";
  const keyOf = (id, dir = "") => `${id}${SEP}${dir}`;
  // The bar only ever shows profiles the connector extension is already
  // paired with — there is no other way to be a circle here. Picking one
  // never "connects" anything (the extension's socket is already live the
  // moment it's paired); it just makes that profile the one driving the
  // panel, and carries over whatever bid profile is linked to it
  // (syncLinkedProfile, on the main process side).
  let links = {};
  // Only a profile whose extension is actually connected right now shows up
  // here — at all, bar and Browser Profile panel alike. A paired profile that
  // has gone offline (never opened yet, or closed) is still remembered by the
  // app (so its name/order is kept — see extChoices in main.js), it just has
  // no circle or row to show until its extension is live again.
  const profileItems = (list) => allProfileItems(list).filter((item) => item.c.ext === true && item.c.online);
  function allProfileItems(list) {
    const items = [];
    for (const c of list.filter((x) => x.group === "running")) {
      for (const p of (c.profiles || []).filter((x) => x.open)) {
        items.push({
          key: keyOf(c.id, p.dir),
          c,
          name: p.name,
          tip: !c.octo ? p.name : `${p.name} · Octo Browser${c.closed ? " · not running" : c.debug ? "" : " · debugging off"}`
        });
      }
    }
    for (const c of list.filter((x) => x.group !== "running")) {
      // A new window rather than a profile already there: a "+" in its circle.
      items.push({ key: keyOf(c.id), c, name: "Bid Bot", mark: "+", tip: "New window" });
    }
    return items;
  }
  // The circle picked. A choice the app is still holding onto internally
  // but that isn't one of the extension-paired profiles the bar shows
  // (e.g. a CDP pick left over from before anything was paired) is never
  // "picked" here — nothing above has a circle for it.
  function pickedKey() {
    const c = choice();
    if (!c || !c.ext) return null;
    return c.profile ? keyOf(c.id, c.profile.dir) : null;
  }
  // A colour of its own per profile, kept from one scan to the next.
  // Lighter tints of the same hues — the badge is a small accent next to a
  // full-colour browser icon now, not the whole circle's own colour, so it
  // reads better softened than at full saturation; the badge's own text
  // colour switches to dark alongside these (see .bb-avatar-badge).
  const AVATAR_COLOURS = ["#b3a8f0", "#7fd1ac", "#f29bb0", "#f0b670", "#8fbef0", "#c3a0e8", "#7ecbd6", "#e0a0bd"];
  // Every profile its own colour from the palette below — or was meant to:
  // a plain `(h*31+c)>>>0` rolling hash has its weakest bits at the bottom,
  // and `% 8` reads exactly those, so every installId (a long, same-shaped
  // UUID) landed on the same slot — every circle came out identically
  // purple. One xorshift-style mixing step before the modulo spreads the
  // high bits down first, so the low bits actually vary again.
  function colourOf(id) {
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    h = (h * 0x45d9f3b) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return AVATAR_COLOURS[h % AVATAR_COLOURS.length];
  }

  // Arrow keys move the pick, as in any radio group.
  function fillChoices(list, id) {
    const hadFocus = browsersEl.contains(document.activeElement);
    choices = list;
    chosen = id;
    browsersEl.replaceChildren();
    const picked = pickedKey();
    // The bar is for working in a profile, which needs a bid profile linked
    // to drive it — an unlinked one has nothing to pick it for yet, so it
    // stays out of the bar entirely (still offered, same as ever, in the
    // Browser Profile panel below, which is where it gets linked in the
    // first place — see renderLinkRows, which uses the unfiltered list).
    for (const item of profileItems(list).filter((it) => links[it.key])) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "bb-avatar";
      b.dataset.key = item.key;
      if (item.mark) {
        // "New window": no real profile to show a browser icon for — the
        // plain "+" on a flat colour, as before.
        b.textContent = item.mark;
        b.classList.add("bb-new");
        b.style.background = colourOf(item.key);
      } else {
        // Which browser this profile actually runs in, as the circle's own
        // picture — Octo's own icon for an Octo profile, Chrome's otherwise
        // (every paired profile today is a Chrome-based extension install;
        // nothing yet distinguishes Edge/Brave specifically — see colourOf's
        // badge below for telling same-browser profiles apart instead). The
        // profile's name still gets its own small badge, in its own colour.
        b.style.backgroundImage = `url('${item.c.octo ? OCTO_ICON : CHROME_ICON}')`;
        const badge = document.createElement("span");
        badge.className = "bb-avatar-badge";
        badge.textContent = letterOf(item.name);
        badge.style.background = colourOf(item.key);
        badge.setAttribute("aria-hidden", "true");
        b.appendChild(badge);
      }
      if (item.c.octo) b.classList.add("bb-octo");
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(item.key === picked));
      b.setAttribute("aria-label", item.tip);
      b.tabIndex = item.key === picked ? 0 : -1;
      b.addEventListener("click", () => pick(item.key));
      b.addEventListener("mouseenter", () => showTip(b, item.tip));
      b.addEventListener("mouseleave", hideTip);
      b.addEventListener("focus", () => showTip(b, item.tip));
      b.addEventListener("blur", hideTip);
      browsersEl.appendChild(b);
    }
    hideTip();
    const first = browsersEl.firstElementChild;
    if (first && !browsersEl.querySelector('[tabindex="0"]')) first.tabIndex = 0;
    if (hadFocus) browsersEl.querySelector('[tabindex="0"]')?.focus();
    render(last);
  }

  // The app's one connector key — the same value every time, for every
  // profile's installed jobright-monitor extension to use. Shown as a toast
  // right under this button, not the app's tray-icon one (main.js's
  // showNotice): that one only ever shows while the panel is folded away,
  // so it never appeared for an action taken with the panel open in front
  // of you, like this one always is. Plain, spoken sentences, not a dash
  // stitching two clauses together. Copied to the clipboard too, since it
  // has to be pasted into the side panel's first-run banner.
  // Centred under the circle, kept inside the window — a short hover label
  // (a profile's name), nothing longer lives here any more.
  function showTip(el, text) {
    tipEl.textContent = text;
    tipEl.hidden = false;
    const at = el.getBoundingClientRect();
    const w = tipEl.offsetWidth;
    const left = Math.max(4, Math.min(window.innerWidth - w - 4, at.left + at.width / 2 - w / 2));
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${at.bottom + 6}px`;
  }
  function hideTip() {
    tipEl.hidden = true;
  }

  browsersEl.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const avatars = [...browsersEl.querySelectorAll(".bb-avatar")];
    if (!avatars.length) return;
    const at = avatars.findIndex((b) => b.dataset.key === pickedKey());
    const next = avatars[(at + step + avatars.length) % avatars.length];
    const key = next.dataset.key;
    pick(key).then(() => [...browsersEl.children].find((b) => b.dataset.key === key)?.focus());
  });

  function render(s) {
    last = s;
    const connected = s.state === "connected";
    if (connected !== window.bidbotDesktop.connected) {
      window.bidbotDesktop.connected = connected;
      profileChanged();
    }
    const octo = connected && !!s.octo;
    if (octo !== window.bidbotDesktop.octo) {
      window.bidbotDesktop.octo = octo;
      window.dispatchEvent(new Event("bidbot-octo-changed"));
    }
    // A choice the app is still holding onto internally but that isn't an
    // extension-paired profile (nothing is paired yet, or settings still
    // remembers a CDP pick from before this bar went extension-only) is
    // never shown as picked — there is no circle for it to match, so
    // showing its name here would read as "picked" with nothing selected.
    const c = choice()?.ext ? choice() : null;
    const attach = c?.mode === "attach";
    const needsDebug = attach && !c.debug;
    const needsProfile = attach && !needsDebug && !c.profile;
    const state = s.state === "disconnected" && waitingFor && waitingFor === chosen ? "waiting" : s.state;

    bar.dataset.state = state;
    bar.dataset.error = s.error && s.state === "disconnected" && state !== "waiting" ? "1" : "0";
    // No Connect/Disconnect button any more — a circle is both the picker
    // and the control: pick one to work in it, pick the one already picked
    // again to stop. Only the OTHER circles are disabled while one is mid
    // connect/waiting, so that one stays clickable to cancel it.
    const picked = pickedKey();
    for (const b of browsersEl.children) b.disabled = (s.state === "connecting" || state === "waiting") && b.dataset.key !== picked;
    // Only the profile's name: which browser it is in is the circle's business.
    browserNameEl.textContent = c ? c.profile?.name || "" : "";
    browserNameEl.title = c?.detail || "";

    const name = c?.browser || c?.label || "the browser";
    if (s.note !== undefined) note = s.note;
    // Connected and connecting say nothing more — the dot says it — unless
    // settings were just copied from the extension.
    statusEl.textContent =
      s.state === "connected"
        ? note || ""
        : s.state === "connecting"
          ? "" // the pulsing dot and "Connecting…" say it
          : state === "waiting" && c?.octo
            ? `In ${c.profile.name}, open chrome://inspect/#remote-debugging and switch on “Allow remote debugging for this browser instance”. Bid Bot connects as soon as it is on.`
          : state === "waiting"
            ? `In ${name}, on the page that just opened, switch on “Allow remote debugging for this browser instance”. Bid Bot connects as soon as it is on.`
            : s.error
              ? `Not connected — ${s.error}`
              : needsDebug && c.octo
                ? c.closed
                  ? `${c.profile.name} is not running. Start it in Octo Browser, then click its circle.`
                  : `${c.profile.name} is open, but its remote debugging is off. Click its circle to see how to turn it on.`
              : needsDebug
                ? `${name} is running, but its remote debugging is off. Click its circle to turn it on.`
                : needsProfile
                  ? `Pick the ${name} profile Bid Bot should work in — click its circle.`
                  : attach
                  ? ""
                  : "No browser profile is paired with the connector extension yet — pair one from the connector-key button, then its circle shows up here.";
    statusEl.hidden = !statusEl.textContent;
  }

  // -------------------------------------------------------------------------
  // Browser Profile: which bid profile each browser profile in use works as.
  // Saved links narrow the circles to those profiles, and the app's main side
  // tells the run which bid profile to use.
  // -------------------------------------------------------------------------

  const linkButton = bar.querySelector(".bb-link");
  const linkPanel = document.createElement("div");
  linkPanel.id = "linkPanel";
  linkPanel.className = "form gpt-panel";
  linkPanel.hidden = true;
  (document.getElementById("userPanel") || bar).after(linkPanel);

  // Octo Browser Settings: its own panel, opened by the Octo button in the
  // title bar — the API token and folder name used to live inside Browser
  // Profile (linkPanel) itself; pulled out so each button opens exactly one
  // thing, the way the others do.
  const octoButton = bar.querySelector(".bb-octo-settings");
  const octoPanel = document.createElement("div");
  octoPanel.id = "octoPanel";
  octoPanel.className = "form gpt-panel";
  octoPanel.hidden = true;
  linkPanel.after(octoPanel);

  // Backend server URL/admin key, and the server-owned ChatGPT key/model/
  // method + connector token: same inline-slide panel pattern as the others
  // above (octoPanel/linkPanel/userPanel) — these used to pop up as a
  // floating overlay instead, which looked right but didn't act like the
  // rest of the bar's own panels (no slide, no closing its siblings).
  const serverButton = bar.querySelector(".bb-server");
  const serverPanel = document.createElement("div");
  serverPanel.id = "serverPanel";
  serverPanel.className = "form gpt-panel";
  serverPanel.hidden = true;
  octoPanel.after(serverPanel);

  const aiButton = bar.querySelector(".bb-ai-admin");
  const aiPanel = document.createElement("div");
  aiPanel.id = "aiPanel";
  aiPanel.className = "form gpt-panel";
  aiPanel.hidden = true;
  serverPanel.after(aiPanel);

  // Backend server URL + admin key -- what lets this app drive an
  // "extsrv:" profile (see main.js's pollServerRoster/createServerExtEngineInstance)
  // through the backend instead of this app's own local socket. Same
  // inline slide panel as Octo/Browser Profile/User Settings, not a
  // floating popover — it used to be one, which looked right once restyled
  // but didn't open/close/act the way the rest of the bar's panels do.
  // The backend passes OpenAI's own error body straight through (a raw JSON
  // dump with an API key fragment in it, in the Test connection case) — fine
  // for a log, not for a one-line status message next to a form field.
  // Reduced to a short, plain sentence; falls back to the first line, capped,
  // for anything not specifically recognized.
  function friendlyError(text) {
    const s = String(text || "").trim();
    if (!s) return "Something went wrong.";
    if (/\b401\b|incorrect api key|invalid api key|unauthorized/i.test(s)) return "That API key was rejected.";
    if (/\b429\b|rate.?limit/i.test(s)) return "Rate limited — try again shortly.";
    if (/the admin key does not match/i.test(s)) return s;
    if (/could not reach|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(s)) return "Could not reach the server.";
    const firstLine = s.split("\n")[0];
    return firstLine.length > 70 ? `${firstLine.slice(0, 67)}…` : firstLine;
  }

  // Same idea as Octo's token field's Show/Hide (app:saveOcto's reply
  // already carries its real token) -- the Server admin key and ChatGPT API
  // key never had an equivalent "fetch the real value on demand" IPC call,
  // only the masked-dots placeholder below. revealFn is one of
  // app:revealServerAdminKey/app:revealAiApiKey; valueKey is which field of
  // its reply holds the real secret. Shows the real value in a plain text
  // input while open; Hide puts the mask sentinel straight back (so a Save
  // made right after without retyping still means "leave this key alone",
  // not "set it to whatever happens to be showing").
  // Same open/closed eye glyphs, swapped on toggle -- no text, so it reads
  // the same as this app's other icon-only buttons (the gear, the link
  // icon) instead of standing out as the one text button in a row of
  // inputs.
  const EYE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.3 21.3 0 0 1 5.06-5.94M9.9 4.24A10.4 10.4 0 0 1 12 4c7 0 11 7 11 7a21.3 21.3 0 0 1-2.16 3.19m-6.2-1.07a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';

  function addRevealToggle({ keyInput, setKeyState, revealFn, valueKey, label }) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "icon-btn bb-key-toggle";
    toggle.innerHTML = EYE_ICON;
    toggle.setAttribute("aria-label", `Show the ${label}`);
    toggle.addEventListener("click", async () => {
      if (keyInput.type === "text") {
        keyInput.type = "password";
        toggle.innerHTML = EYE_ICON;
        toggle.setAttribute("aria-label", `Show the ${label}`);
        if (keyInput.dataset.adminKeySet === "1" || keyInput.dataset.apiKeySet === "1") setKeyState(true);
        return;
      }
      if (keyInput.dataset.adminKeySet === "1" || keyInput.dataset.apiKeySet === "1") {
        const reply = await ipcRenderer.invoke(revealFn).catch(() => null);
        keyInput.value = reply?.ok ? reply[valueKey] || "" : "";
        // No longer the mask sentinel -- it's the real, editable value now,
        // same as focusing the field does. Saving while it's shown sends
        // this (a harmless no-op if untouched, a real edit if typed into);
        // Hide (above) is what puts the sentinel back.
        keyInput.dataset.masked = "";
      }
      keyInput.type = "text";
      toggle.innerHTML = EYE_OFF_ICON;
      toggle.setAttribute("aria-label", `Hide the ${label}`);
    });
    const row = document.createElement("div");
    row.className = "controls";
    row.style.flexWrap = "nowrap";
    keyInput.replaceWith(row);
    row.append(keyInput, toggle);
    return row;
  }

  async function fillServerPanel() {
    const current = await ipcRenderer.invoke("app:getServer").catch(() => ({ serverUrl: "", adminKeySet: false }));
    serverPanel.innerHTML = `
      <span class="field-label">Backend URL</span>
      <input type="text" class="bb-server-url" placeholder="http://127.0.0.1:4500" autocomplete="off">
      <span class="field-label">Admin key (x-api-key)</span>
      <input type="password" class="bb-server-key" placeholder="leave blank if the server has none" autocomplete="off">
      <div class="controls bb-server-row"><button type="button" class="primary bb-server-save">Save</button><span class="bb-server-msg"></span></div>`;
    serverPanel.querySelector(".bb-server-row").style.marginTop = "10px";
    const urlInput = serverPanel.querySelector(".bb-server-url");
    const keyInput = serverPanel.querySelector(".bb-server-key");
    const msg = serverPanel.querySelector(".bb-server-msg");
    urlInput.value = current.serverUrl || "";

    // Same masked-dots pattern as the ChatGPT API key field — the real value
    // is never sent back to the renderer, so a blank field here used to look
    // exactly like "no key saved" even when one was. A fixed row of dots
    // means "something is set"; focusing clears it to type a new key,
    // blurring with nothing typed restores the dots and changes nothing.
    const MASK = "••••••••••••";
    const keySet = () => keyInput.dataset.masked === "1";
    const setKeyState = (hasKey) => {
      keyInput.dataset.adminKeySet = hasKey ? "1" : "";
      if (hasKey) {
        keyInput.value = MASK;
        keyInput.dataset.masked = "1";
      } else {
        keyInput.value = "";
        keyInput.dataset.masked = "";
      }
    };
    keyInput.addEventListener("focus", () => {
      if (keySet()) {
        keyInput.value = "";
        keyInput.dataset.masked = "";
      }
    });
    keyInput.addEventListener("blur", () => {
      if (!keyInput.value && keyInput.dataset.adminKeySet === "1") setKeyState(true);
    });
    setKeyState(current.adminKeySet);
    addRevealToggle({ keyInput, setKeyState, revealFn: "app:revealServerAdminKey", valueKey: "adminKey", label: "admin key" });

    // What pollServerRoster() found the last time it tried this server — a
    // wrong admin key or an unreachable URL used to fail completely
    // silently, with nothing to tell this panel apart from "nothing paired
    // yet".
    if (current.error) {
      msg.textContent = friendlyError(current.error);
      msg.style.color = "var(--danger, #c0392b)";
    }
    serverPanel.querySelector(".bb-server-save").addEventListener("click", async () => {
      msg.textContent = "Saving…";
      msg.style.color = "var(--muted, #767685)";
      const adminKey = keySet() ? "" : keyInput.value.trim();
      const reply = await ipcRenderer.invoke("app:saveServer", { serverUrl: urlInput.value.trim(), adminKey }).catch(() => null);
      if (reply?.ok && !reply.error) {
        msg.textContent = "Saved — connected.";
        msg.style.color = "var(--ok, #12915f)";
        setKeyState(reply.adminKeySet);
        showServerPanel(false);
      } else if (reply?.ok) {
        msg.textContent = friendlyError(reply.error);
        msg.style.color = "var(--danger, #c0392b)";
        setKeyState(reply.adminKeySet);
      } else {
        msg.textContent = friendlyError(reply?.error) || "Couldn't save.";
        msg.style.color = "var(--danger, #c0392b)";
      }
    });
  }

  function showServerPanel(open) {
    serverButton.setAttribute("aria-expanded", String(open));
    if (!open) {
      setPanelVisible(serverPanel, open);
      return;
    }
    for (const [panelId, panelButton] of [["userPanel", "openUserSettings"], ["searchPanel", "openSearch"]]) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.hidden) document.getElementById(panelButton)?.click();
    }
    showLinkPanel(false);
    showOctoPanel(false);
    showAiPanel(false);
    fillServerPanel();
    setPanelVisible(serverPanel, open);
  }

  serverButton.addEventListener("click", () => showServerPanel(serverPanel.hidden));

  // The server-owned ChatGPT key/model/method, the connector token every
  // extension install's Server settings is paired with, and the live roster
  // of which installs are paired right now — this used to be its own panel
  // on the frontend dashboard; moved here since the dashboard is for
  // bid-profile data, and everything else about "which server" already
  // lives in this app's own Server settings above.
  async function fillAiPanel() {
    aiPanel.innerHTML = `
      <span class="field-label">ChatGPT API key</span>
      <input type="password" class="bb-ai-key" placeholder="sk-…" autocomplete="off">
      <span class="field-label">Model</span>
      <div class="controls bb-ai-model-row">
        <select class="bb-ai-model"></select>
        <button type="button" class="bb-ai-model-refresh" title="Reload the list from ChatGPT">⟳</button>
      </div>
      <span class="field-label">Method</span>
      <div class="controls bb-ai-method-row">
        <select class="bb-ai-method"></select>
        <span class="bb-ai-msg"></span>
      </div>
      <div class="controls bb-ai-row"><button type="button" class="primary bb-ai-save">Save</button><button type="button" class="bb-ai-test">Test</button></div>`;
    const methodRow = aiPanel.querySelector(".bb-ai-method-row");
    Object.assign(methodRow.style, { alignItems: "center", gap: "8px", marginTop: "0" });
    aiPanel.querySelector(".bb-ai-method").style.width = "50%";
    const method = aiPanel.querySelector(".bb-ai-method");
    method.append(new Option("Direct API call", "api"), new Option("The extension's own ChatGPT tab", "auto"));
    aiPanel.querySelector(".bb-ai-row").style.marginTop = "10px";
    const modelRow = aiPanel.querySelector(".bb-ai-model-row");
    Object.assign(modelRow.style, { alignItems: "center", gap: "8px", marginTop: "0" });
    aiPanel.querySelector(".bb-ai-model").style.width = "50%";

    const keyInput = aiPanel.querySelector(".bb-ai-key");
    const modelInput = aiPanel.querySelector(".bb-ai-model");
    const methodSelect = aiPanel.querySelector(".bb-ai-method");
    const msg = aiPanel.querySelector(".bb-ai-msg");

    // Two different lists live behind the same field, and they are NOT
    // interchangeable (confirmed live: sending a ChatGPT-tab label like
    // "GPT-6.2 Sol" as a Direct API call's model id got a 400 back from
    // OpenAI). "Direct API call" sends `model` straight to OpenAI's chat
    // completions API, so it needs a real API model id (what
    // app:listOpenAiModels reads from OpenAI's own /v1/models for the
    // current key); "The extension's own ChatGPT tab" instead picks an
    // option out of ChatGPT's own web UI, by matching this value against
    // the label text in its model picker (what app:listChatGptModels reads
    // live from a connected extension's tab) -- neither list is hand-
    // maintained here, since both ChatGPT's UI labels and OpenAI's model
    // ids are each other's to rename or retire without notice (this panel
    // shipped with "gpt-4o-mini" as a free-text default that had already
    // stopped existing in ChatGPT's own menu by the time this was
    // replaced). The currently-saved value is always kept selectable even
    // when the live list doesn't (yet) agree with it, so loading this panel
    // never silently changes what's actually saved.
    async function loadModelOptions(selected) {
      const prior = selected ?? modelInput.value;
      modelInput.innerHTML = "";
      modelInput.disabled = true;
      modelInput.append(new Option("Loading…", prior || ""));
      const reply =
        methodSelect.value === "api"
          ? await ipcRenderer
              .invoke("app:listOpenAiModels", keyInput.value.trim() && !keySet() ? { apiKey: keyInput.value.trim() } : {})
              .catch((err) => ({ ok: false, error: err?.message }))
          : await ipcRenderer.invoke("app:listChatGptModels").catch((err) => ({ ok: false, error: err?.message }));
      modelInput.innerHTML = "";
      modelInput.disabled = false;
      const names = reply?.ok ? reply.models || [] : [];
      if (prior && !names.includes(prior)) names.unshift(prior);
      if (!names.length) names.push("gpt-4o-mini");
      for (const name of names) modelInput.append(new Option(name, name));
      modelInput.value = prior || names[0];
      if (!reply?.ok) {
        const source = methodSelect.value === "api" ? "OpenAI's model list" : "ChatGPT's model list";
        msg.textContent = `Couldn't read ${source} (${friendlyError(reply?.error) || "unknown error"}) — showing the saved value only.`;
        msg.style.color = "var(--danger, #c0392b)";
      }
    }
    aiPanel.querySelector(".bb-ai-model-refresh").addEventListener("click", () => loadModelOptions());
    methodSelect.addEventListener("change", () => loadModelOptions());

    // A saved key never leaves the server, so this field can't ever show the
    // real value back — but leaving it visibly empty looked like the key had
    // just been wiped (see the admin-key bug this same pattern caused in the
    // Server popover). A fixed row of dots stands in for "something is set"
    // instead: focusing the field clears it so a real key can be typed, and
    // it's restored on blur if nothing was. Saving with it still showing the
    // dots sends no key at all (the server keeps the one it already has).
    const MASK = "••••••••••••";
    const keySet = () => keyInput.dataset.masked === "1";
    const setKeyState = (hasKey) => {
      keyInput.dataset.apiKeySet = hasKey ? "1" : "";
      if (hasKey) {
        keyInput.value = MASK;
        keyInput.dataset.masked = "1";
      } else {
        keyInput.value = "";
        keyInput.dataset.masked = "";
      }
    };
    keyInput.addEventListener("focus", () => {
      if (keySet()) {
        keyInput.value = "";
        keyInput.dataset.masked = "";
      }
    });
    keyInput.addEventListener("blur", () => {
      if (!keyInput.value && keyInput.dataset.apiKeySet === "1") setKeyState(true);
    });
    addRevealToggle({ keyInput, setKeyState, revealFn: "app:revealAiApiKey", valueKey: "apiKey", label: "ChatGPT API key" });

    const loadSettings = async () => {
      const reply = await ipcRenderer.invoke("app:getAiSettings").catch(() => null);
      if (reply?.ok) {
        const s = reply.settings || {};
        methodSelect.value = s.aiMethod || "api";
        setKeyState(Boolean(s.apiKeySet));
        await loadModelOptions(s.model || "gpt-4o-mini");
        keyInput.placeholder = "sk-…";
      } else if (reply?.error) {
        msg.textContent = friendlyError(reply.error);
        msg.style.color = "var(--danger, #c0392b)";
      }
    };
    await loadSettings();

    aiPanel.querySelector(".bb-ai-save").addEventListener("click", async () => {
      msg.textContent = "Saving…";
      msg.style.color = "var(--muted, #767685)";
      const patch = { model: modelInput.value.trim(), aiMethod: methodSelect.value };
      if (keyInput.value.trim() && !keySet()) patch.apiKey = keyInput.value.trim();
      const reply = await ipcRenderer.invoke("app:saveAiSettings", patch).catch(() => null);
      if (reply?.ok) {
        msg.textContent = "Saved.";
        msg.style.color = "var(--ok, #12915f)";
        await loadSettings();
        showAiPanel(false);
      } else {
        msg.textContent = friendlyError(reply?.error) || "Couldn't save.";
        msg.style.color = "var(--danger, #c0392b)";
      }
    });
    aiPanel.querySelector(".bb-ai-test").addEventListener("click", async () => {
      msg.textContent = "Testing…";
      msg.style.color = "var(--muted, #767685)";
      const body = {};
      if (keyInput.value.trim() && !keySet()) body.apiKey = keyInput.value.trim();
      if (modelInput.value.trim()) body.model = modelInput.value.trim();
      const reply = await ipcRenderer.invoke("app:testAiSettings", body).catch(() => null);
      msg.textContent = reply?.ok ? "Connected." : friendlyError(reply?.error) || "Test failed.";
      msg.style.color = reply?.ok ? "var(--ok, #12915f)" : "var(--danger, #c0392b)";
    });
  }

  function showAiPanel(open) {
    aiButton.setAttribute("aria-expanded", String(open));
    if (!open) {
      setPanelVisible(aiPanel, open);
      return;
    }
    for (const [panelId, panelButton] of [["userPanel", "openUserSettings"], ["searchPanel", "openSearch"]]) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.hidden) document.getElementById(panelButton)?.click();
    }
    showLinkPanel(false);
    showOctoPanel(false);
    showServerPanel(false);
    fillAiPanel();
    setPanelVisible(aiPanel, open);
  }

  aiButton.addEventListener("click", () => showAiPanel(aiPanel.hidden));

  // Bid profiles grouped by country, as a dropdown's options.
  function bidOptions(select, bidProfiles, current) {
    select.append(new Option("— Not linked —", ""));
    const byCountry = new Map();
    for (const p of bidProfiles) {
      const country = String(p.sheet?.country || "").trim() || "No country";
      if (!byCountry.has(country)) byCountry.set(country, []);
      byCountry.get(country).push(p);
    }
    for (const country of [...byCountry.keys()].sort()) {
      const group = document.createElement("optgroup");
      group.label = country;
      for (const p of byCountry.get(country)) {
        group.append(new Option(p.sheet?.role ? `${p.name} · ${p.sheet.role}` : p.name, String(p.id)));
      }
      select.append(group);
    }
    if (current != null) select.value = String(current);
  }

  function linkMessage(text) {
    const p = document.createElement("p");
    p.className = "hint warn";
    p.textContent = text;
    return p;
  }

  function linkNote(text) {
    const p = linkMessage(text);
    p.className = "hint";
    return p;
  }

  // A note confirming something actually succeeded — the green check mark
  // .hint.saved carries everywhere else in the panel (Save on the other
  // settings forms, Load models), not plain neutral text.
  function linkSaved(text) {
    const p = linkMessage(text);
    p.className = "hint saved";
    return p;
  }

  // The API token and folder names, side by side. Save Octo Settings keeps
  // them; Load profiles reads the list again with what is saved. What is
  // typed and not yet saved survives a Load.
  function octoSettings(octo, draft = {}) {
    const form = document.createElement("div");
    // The same two-column field-row every other settings panel uses — each
    // field its own label-over-input column, not the plain inline pairing
    // this form started with.
    const row = (...children) => {
      const div = document.createElement("div");
      div.className = "field-row";
      div.append(...children);
      form.append(div);
    };
    const field = (text, input) => {
      const wrap = document.createElement("div");
      const label = document.createElement("label");
      label.className = "field-label";
      label.htmlFor = input.id;
      label.textContent = text;
      wrap.append(label, input);
      return wrap;
    };
    const token = document.createElement("input");
    token.id = "octoToken";
    token.type = "password";
    token.autocomplete = "off";
    token.spellcheck = false;
    token.placeholder = "From Octo's settings";
    token.value = draft.token ?? (octo.token || "");
    token.style.flex = "1 1 auto";
    token.style.minWidth = "0";

    // Unlike the Server/ChatGPT admin keys (which the main process never
    // sends back at all — see fillServerPanel/fillAiPanel's own masked-dots
    // field, which can never be unmasked because there is nothing real to
    // show), app:saveOcto's reply does carry the real token back to this
    // renderer, so there is something real here worth letting the user
    // reveal on demand rather than leaving it permanently unreadable.
    const tokenToggle = document.createElement("button");
    tokenToggle.type = "button";
    tokenToggle.className = "icon-btn bb-octo-token-toggle";
    tokenToggle.innerHTML = EYE_ICON;
    tokenToggle.setAttribute("aria-label", "Show the Octo API token");
    tokenToggle.addEventListener("click", () => {
      const showing = token.type === "text";
      token.type = showing ? "password" : "text";
      tokenToggle.innerHTML = showing ? EYE_ICON : EYE_OFF_ICON;
      tokenToggle.setAttribute("aria-label", `${showing ? "Show" : "Hide"} the Octo API token`);
    });
    const tokenRow = document.createElement("div");
    tokenRow.className = "controls";
    tokenRow.style.flexWrap = "nowrap";
    tokenRow.append(token, tokenToggle);

    // The folders Octo's own API actually has for this token (loaded with
    // it, in app:octoRefresh) — picked from, the same plain dropdown as the
    // Bid profile field below, rather than typed and matched by hand. A
    // saved name the list does not carry (the token changed, or the fetch
    // failed) stays offered and picked, so it is not silently dropped out
    // from under the saved setting.
    const savedNames = String(draft.folders ?? (octo.folders || ""))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const names = [...new Set([...(octo.allFolders || []).map((f) => f.name), ...savedNames])].sort((a, b) => a.localeCompare(b));
    const folders = document.createElement("select");
    folders.id = "octoFolder";
    if (!names.length) folders.append(new Option("No folders found — save a token first", ""));
    for (const name of names) folders.append(new Option(name, name));
    // The saved name if the list still carries it — or, with nothing saved
    // yet, the first one offered, so the picker reads as a real folder
    // rather than a "— Select —" prompt.
    folders.value = savedNames[0] && names.includes(savedNames[0]) ? savedNames[0] : names[0] || "";
    const readFolders = () => folders.value;
    const tokenField = field("Octo API token", tokenRow);
    tokenField.querySelector("label").htmlFor = token.id; // field() assumed a single input; tokenRow wraps two
    row(tokenField, field("Folder name", folders));

    const button = (text, primary) => {
      const b = document.createElement("button");
      b.type = "button";
      if (primary) b.className = "primary";
      b.textContent = text;
      return b;
    };
    const save = button("Save Octo Settings", true);
    const load = button("Load profiles");
    // The same two columns as the token/folder fields above (field-row),
    // not a flex row sized by each button's own text — so Save lines up
    // under the token field and Load profiles under the folder field,
    // rather than Save simply being wider because its label is longer.
    const actions = document.createElement("div");
    actions.className = "field-row octo-actions";
    actions.append(save, load);
    form.append(actions);
    const note = document.createElement("div");
    form.append(note);
    const say = (...lines) => note.replaceChildren(...lines);

    save.addEventListener("click", async () => {
      save.disabled = true;
      const reply = await ipcRenderer.invoke("app:saveOcto", { token: token.value.trim(), folders: readFolders() });
      save.disabled = false;
      if (!reply.ok) return say(linkMessage(reply.error));
      say(linkSaved("Octo settings saved. Click Load profiles to see their profiles."));
    });
    load.addEventListener("click", async () => {
      load.disabled = true;
      load.textContent = "Loading…";
      await fillOctoPanel({ token: token.value, folders: readFolders() });
      // Browser Profile's own table reads the saved folder too — kept in
      // step if it is open; if not, it reads fresh next time it is.
      if (!linkPanel.hidden) await fillLinkPanel();
    });

    const unsaved =
      (draft.token !== undefined && draft.token.trim() !== (octo.token || "")) ||
      (draft.folders !== undefined && draft.folders.trim() !== (octo.folders || ""));
    say(
      ...[
        octo.error && linkMessage(octo.error),
        octo.missing?.length && linkMessage(`No folder named ${octo.missing.join(", ")}.`),
        unsaved && linkMessage("Not saved yet — the list below uses the saved settings."),
        octo.ok && octo.count === null && linkNote("Save a token and a folder name, then click Load profiles."),
        octo.ok && octo.count !== null && linkSaved(`${octo.count} profile${octo.count === 1 ? "" : "s"} in ${octo.folders}.`)
      ].filter(Boolean)
    );
    return form;
  }

  function loadingSpinner(text) {
    const row = document.createElement("div");
    row.className = "lp-loading";
    const spinner = document.createElement("span");
    spinner.className = "lp-spinner";
    spinner.setAttribute("aria-hidden", "true");
    row.append(spinner, document.createTextNode(text));
    return row;
  }

  // Browser Profile used to be its own panel (link a bid profile to a CDP
  // or Octo profile) beside a separate "Run several profiles at once" one
  // (pick which paired profile is active). Now that the bar only shows
  // connector-paired profiles at all, both panels acted on the same list,
  // so they're one: every row here both picks a bid profile for its
  // browser profile and lets you make it the active one.
  const linkSelects = new Map();

  function linkRow(item, bidProfiles) {
    const row = document.createElement("div");
    row.className = "lp-row";
    // profileStatuses only has an entry once this profile has an engine
    // (picked at least once this run) — until then, item.c.online (straight
    // from the live roster) is the only signal of whether its socket is
    // actually up right now; the row itself always shows (see main.js's
    // extChoices — presence here never depends on either of these).
    const status = profileStatuses.get(item.key);
    const ready = status ? status.state !== "disconnected" : item.c.online;
    row.dataset.state = ready ? "connected" : "disconnected";

    const name = document.createElement("span");
    name.className = "lp-name";
    name.title = item.name;
    const dot = document.createElement("span");
    dot.className = "lp-dot";
    dot.setAttribute("aria-hidden", "true");
    const nameText = document.createElement("span");
    nameText.className = "lp-name-text";
    nameText.textContent = item.name;
    name.append(dot, nameText);

    const select = document.createElement("select");
    select.setAttribute("aria-label", `Bid profile for ${item.name}`);
    bidOptions(select, bidProfiles, links[item.key]);
    linkSelects.set(item.key, select);

    const isPicked = item.key === pickedKey();
    const pending = pendingProfiles.has(item.key);
    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "lp-select";
    selectBtn.disabled = isPicked || pending;
    selectBtn.textContent = pending ? "…" : isPicked ? "In use" : "Select";
    selectBtn.addEventListener("click", async () => {
      pendingProfiles.add(item.key);
      renderLinkRows(bidProfiles);
      await selectExtProfile(item);
      pendingProfiles.delete(item.key);
      renderLinkRows(bidProfiles);
    });

    row.append(name, select, selectBtn, runView(item));
    return row;
  }

  // The part of a row that says what its profile is doing. Built once with the
  // row and then only ever updated in place (drawRuns): these change every
  // second, and rebuilding the row for it would close a bid profile menu the
  // user has open and drop a choice not saved yet.
  const runViews = new Map(); // item.key -> { item, el, parts }

  function runView(item) {
    const el = document.createElement("div");
    el.className = "lp-run";
    el.hidden = true;
    const part = (tag, className) => {
      const node = document.createElement(tag);
      node.className = className;
      return node;
    };
    const top = part("div", "lp-run-top");
    const steps = part("span", "lp-steps");
    steps.setAttribute("role", "img");
    const bars = STEPS.map(() => part("span", "lp-step"));
    steps.append(...bars);
    const label = part("span", "lp-run-label");
    const time = part("span", "lp-run-time");
    top.append(steps, label, time);
    const title = part("div", "lp-run-title");
    const actions = part("div", "lp-run-actions");
    actions.hidden = true;
    const buttons = {};
    for (const [action, text] of [["retry", "Retry"], ["skip", "Skip"]]) {
      const b = part("button", "lp-select");
      b.type = "button";
      b.textContent = text;
      b.addEventListener("click", () => runAction(item.key, action));
      buttons[action] = b;
    }
    actions.append(buttons.retry, buttons.skip);
    el.append(top, title, actions);
    runViews.set(item.key, { item, el, steps, bars, label, time, title, actions, buttons, view: null });
    drawRun(runViews.get(item.key), Date.now());
    return el;
  }

  function viewOf(item, now) {
    const status = profileStatuses.get(item.key);
    const note = runNotes.get(item.key);
    if (note && now - note.at < 8000) return { tone: "attention", label: note.text, title: "", actions: [] };
    if (status?.error) return { tone: "attention", label: status.error, title: "", actions: [] };
    return describeRun({
      run: runs.get(item.key),
      line: profileLogs.get(item.key),
      online: status ? status.state !== "disconnected" : item.c.online,
      records: runRecords,
      bidProfileId: links[item.key] == null ? null : Number(links[item.key]),
      now
    });
  }

  const setText = (node, text) => {
    if (node.textContent !== text) node.textContent = text;
  };

  function drawRun(v, now) {
    const view = viewOf(v.item, now);
    v.view = view;
    v.el.hidden = !view.label;
    v.el.dataset.tone = view.tone;
    setText(v.label, view.label);
    setText(v.title, view.title || "");
    v.title.title = view.title || "";
    setText(v.time, view.since ? elapsed(now - view.since) : "");
    v.steps.hidden = view.step == null;
    if (view.step != null) {
      v.steps.setAttribute("aria-label", `Step ${view.step + 1} of ${STEPS.length}: ${STEPS[view.step]}`);
      v.steps.title = STEPS.join(" → ");
      v.bars.forEach((bar, i) => (bar.dataset.on = i < view.step ? "done" : i === view.step ? "now" : ""));
    }
    v.actions.hidden = !view.actions.length;
    const failed = view.step == null;
    setText(v.buttons.skip, failed ? "Dismiss" : "Skip");
    for (const [action, b] of Object.entries(v.buttons)) {
      b.hidden = !view.actions.includes(action);
      b.disabled = actingOn.has(v.item.key);
    }
  }

  function drawRuns() {
    if (linkPanel.hidden) return;
    const now = Date.now();
    for (const v of runViews.values()) drawRun(v, now);
    const summary = linkPanel.querySelector(".lp-summary");
    if (summary) setText(summary, summarize([...runViews.values()].map((v) => v.view)));
  }

  async function runAction(key, action) {
    const id = runViews.get(key)?.view?.id;
    if (!id || actingOn.has(key)) return;
    actingOn.add(key);
    drawRuns();
    const reply = await ipcRenderer.invoke("app:runAction", key, action, id).catch((err) => ({ ok: false, error: err.message }));
    actingOn.delete(key);
    if (!reply?.ok) runNotes.set(key, { text: `Could not ${action}: ${reply?.error || "no answer"}`, at: Date.now() });
    await checkRuns();
  }

  // Asks every profile what it is doing. Only while the panel is open: the
  // rows are the only thing that reads it.
  let checkingRuns = false;
  async function checkRuns() {
    if (checkingRuns || linkPanel.hidden) return;
    checkingRuns = true;
    try {
      const { states, records } = await ipcRenderer.invoke("app:runStates");
      const now = Date.now();
      for (const [key, status] of Object.entries(states)) runs.set(key, noteStatus(runs.get(key), status, now, true));
      runRecords = records;
    } catch {
      /* the rows go by what they last heard, and say so once that is old */
    } finally {
      checkingRuns = false;
      drawRuns();
    }
  }
  setInterval(checkRuns, 8000);
  setInterval(drawRuns, 1000);

  // Picking a row (Select) works exactly like clicking its circle in the
  // bar above (app:chooseProfile) — there is no connect-profile/
  // disconnect-profile here any more: an extension-mode profile's socket
  // is already live the moment it's paired, so "picking" it just makes it
  // the one driving the panel.
  async function selectExtProfile(item) {
    const reply = await ipcRenderer.invoke("app:chooseProfile", item.c.id, item.c.profile?.dir);
    if (!reply.ok) {
      runNotes.set(item.key, { text: reply.error || "could not select", at: Date.now() });
      return;
    }
    fillChoices(reply.choices, reply.choice);
    render({ ...last, error: null });
    pickedByHand = true;
    await connectCurrent();
  }

  // Redraws just the rows (status dots, Select buttons, log lines) from
  // what is already loaded, without re-fetching the bid profile list —
  // cheap enough to call on every status push.
  let lastBidProfiles = [];
  let drawnRows = "";
  function renderLinkRows(bidProfiles = lastBidProfiles) {
    lastBidProfiles = bidProfiles;
    const rows = profileItems(choices);
    const head = linkPanel.querySelector(".lp-head");
    // Called on every status push and list refresh, most of which change
    // nothing here: rebuilding anyway closed an open bid profile menu.
    const drawn = JSON.stringify([
      rows.map((item) => [item.key, item.name, profileStatuses.get(item.key)?.state ?? item.c.online, pendingProfiles.has(item.key), links[item.key] ?? null]),
      pickedKey(),
      bidProfiles.map((p) => [p.id, p.name, p.sheet?.country, p.sheet?.role])
    ]);
    if (rows.length && drawn === drawnRows && linkPanel.querySelector(".lp-row")) return drawRuns();
    drawnRows = drawn;
    // A bid profile picked but not saved yet stays picked.
    const unsaved = new Map([...linkSelects].filter(([key, select]) => select.value !== String(links[key] ?? "")).map(([key, select]) => [key, select.value]));
    linkPanel.querySelectorAll(".lp-row").forEach((el) => el.remove());
    linkPanel.querySelectorAll(".hint:not(.lp-token-hint)").forEach((el) => el.remove());
    linkSelects.clear();
    runViews.clear();
    if (!rows.length) {
      const msg = linkMessage("No browser profile has the connector extension paired yet — pair one from the connector-key button.");
      if (head) head.after(msg);
      else linkPanel.prepend(msg);
      return;
    }
    let after = head;
    for (const item of rows) {
      const row = linkRow(item, bidProfiles);
      if (unsaved.has(item.key)) linkSelects.get(item.key).value = unsaved.get(item.key);
      if (after) after.after(row);
      else linkPanel.prepend(row);
      after = row;
    }
    drawRuns();
  }

  // Everything here is fetched before the panel's own DOM is touched: opening
  // it (or refreshing it in the background, e.g. after Octo profiles load)
  // never flashes a spinner over whatever it last showed — the old table
  // stays up, exactly as it was, until a new one is ready to replace it in
  // one go. A fetch failure leaves that old table alone too, rather than
  // wiping a working display over a transient hiccup; only a first-ever
  // load with nothing to show yet says so.
  async function fillLinkPanel() {
    const hadContent = linkPanel.children.length > 0;
    if (!hadContent) linkPanel.replaceChildren(loadingSpinner("Loading browser and bid profiles…"));

    const scan = await ipcRenderer.invoke("app:scan");
    const nextLinks = (await ipcRenderer.invoke("app:links").catch(() => links)) || {};
    const list = await ipcRenderer.invoke("list-profiles").catch(() => []);
    const reply = await ipcRenderer.invoke("app:getProfiles").catch((err) => ({ ok: false, error: err.message }));

    fillChoices(scan.choices, chosen && scan.choices.some((c) => c.id === chosen) ? chosen : scan.choice);
    links = nextLinks;
    for (const p of list) profileStatuses.set(p.id, { ...p, profileId: p.id });

    if (!reply?.ok) {
      if (!hadContent) linkPanel.replaceChildren(linkMessage(`Could not load the bid profiles: ${reply?.error || "no answer"}`));
      return;
    }

    // Every extension install's own Server settings (Backend URL + this
    // token) is what pairs it to this server in the first place — lives
    // here, next to the profiles that pairing is actually for, rather than
    // in the ChatGPT settings popover, which is about the key, not pairing.
    // renderLinkRows (below) redraws the profile list by wiping every
    // .lp-row/.hint and rebuilding them — this row must not match either
    // class, or it gets deleted the moment the list refreshes (which it
    // does right after this, on every fillLinkPanel/app:getProfiles push).
    const tokenRow = document.createElement("div");
    tokenRow.className = "lp-token-row";
    tokenRow.innerHTML = `
      <span class="field-label">Connector token</span>
      <div class="controls">
        <input type="text" readonly class="lp-token mono">
        <button type="button" class="lp-token-copy" title="Copy" aria-label="Copy connector token">Copy</button>
        <button type="button" class="lp-token-rotate" title="Rotate" aria-label="Rotate connector token">Rotate</button>
      </div>`;
    const tokenInput = tokenRow.querySelector(".lp-token");
    ipcRenderer
      .invoke("app:getExtToken")
      .then((r) => (tokenInput.value = r?.ok ? r.token || "" : ""))
      .catch(() => {});
    tokenRow.querySelector(".lp-token-copy").addEventListener("click", async () => {
      if (!tokenInput.value) return;
      try {
        await navigator.clipboard.writeText(tokenInput.value);
      } catch {
        /* clipboard unavailable — nothing to recover to here */
      }
    });
    tokenRow.querySelector(".lp-token-rotate").addEventListener("click", async () => {
      if (!confirm("Rotate the connector token? Every paired extension install will be disconnected until it is given the new one.")) return;
      const r = await ipcRenderer.invoke("app:rotateExtToken").catch(() => null);
      if (r?.ok) tokenInput.value = r.token || "";
    });

    const head = document.createElement("div");
    head.className = "lp-head";
    for (const text of ["Browser profile", "Bid profile"]) {
      const label = document.createElement("span");
      label.className = "field-label";
      label.textContent = text;
      head.append(label);
    }

    const actions = document.createElement("div");
    actions.className = "controls form-actions";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "primary";
    save.textContent = "Save";
    save.addEventListener("click", async () => {
      // Links of profiles not open now are kept.
      const next = { ...links };
      for (const [key, select] of linkSelects) {
        if (select.value) next[key] = Number(select.value);
        else delete next[key];
      }
      links = await ipcRenderer.invoke("app:saveLinks", next);
      profileChanged();
      showLinkPanel(false);
      fillChoices(choices, chosen);
    });
    actions.append(save);

    const summary = document.createElement("div");
    summary.className = "lp-summary";
    summary.setAttribute("role", "status");
    linkPanel.replaceChildren(tokenRow, summary, head);
    renderLinkRows(reply.profiles);
    linkPanel.append(actions);
    checkRuns();
  }

  // Same slide as the extension's own settings panels (sidepanel.js's
  // setPanelVisible, duplicated here since this script and that one never
  // share scope) — linkPanel carries the same .gpt-panel class, and so the
  // same CSS transition, as userPanel/searchPanel.
  function setPanelVisible(el, open) {
    if (open) {
      el.hidden = false;
      el.classList.add("slide-animating");
      el.style.maxHeight = "0px";
      void el.offsetHeight;
      const target = el.scrollHeight;
      el.classList.add("slide-open");
      el.style.maxHeight = `${target}px`;
      el.addEventListener(
        "transitionend",
        () => {
          el.classList.remove("slide-animating");
          el.style.maxHeight = "none";
        },
        { once: true }
      );
    } else {
      if (el.hidden) return;
      el.classList.add("slide-animating");
      el.style.maxHeight = `${el.scrollHeight}px`;
      void el.offsetHeight;
      el.classList.remove("slide-open");
      el.style.maxHeight = "0px";
      el.addEventListener(
        "transitionend",
        () => {
          el.classList.remove("slide-animating");
          el.hidden = true;
          el.style.maxHeight = "";
        },
        { once: true }
      );
    }
  }

  function showLinkPanel(open) {
    linkButton.setAttribute("aria-expanded", String(open));
    if (!open) {
      setPanelVisible(linkPanel, open);
      return;
    }
    for (const [panelId, panelButton] of [["userPanel", "openUserSettings"], ["searchPanel", "openSearch"]]) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.hidden) document.getElementById(panelButton)?.click();
    }
    showOctoPanel(false);
    showServerPanel(false);
    showAiPanel(false);
    linkSelects.clear(); // opened afresh: from what is saved
    fillLinkPanel();
    setPanelVisible(linkPanel, open);
  }

  linkButton.addEventListener("click", () => showLinkPanel(linkPanel.hidden));

  // Kept current by app:octoState, pushed the moment main.js's own refresh —
  // started once at launch, not on each open — actually finishes (see
  // main.js's refreshOctoFoldersAndPush). Connecting an Octo Browser profile
  // is just a button click away in Octo itself; there is nothing here that
  // takes meaningfully long to "load" once that one background refresh has
  // landed, so opening this panel again is never itself a reason to wait.
  let lastOcto = null;
  ipcRenderer.on("app:octoState", (_e, octo) => {
    lastOcto = octo;
    if (!octoPanel.hidden) octoPanel.replaceChildren(octoSettings(octo));
  });

  // draft is only ever passed from an explicit Load profiles/Save click
  // (below) — that one keeps its own request and its own "Loading…" button
  // text, which already says something is happening; a plain open never
  // does, it just shows whatever app:octoState last pushed.
  async function fillOctoPanel(draft) {
    if (draft || !lastOcto) {
      octoPanel.replaceChildren(loadingSpinner("Loading Octo Browser settings…"));
      const octo = await ipcRenderer.invoke("app:octoRefresh");
      octoPanel.replaceChildren(octoSettings(octo, draft));
      return;
    }
    octoPanel.replaceChildren(octoSettings(lastOcto));
  }

  function showOctoPanel(open) {
    octoButton.setAttribute("aria-expanded", String(open));
    if (!open) {
      setPanelVisible(octoPanel, open);
      return;
    }
    for (const [panelId, panelButton] of [["userPanel", "openUserSettings"], ["searchPanel", "openSearch"]]) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.hidden) document.getElementById(panelButton)?.click();
    }
    showLinkPanel(false);
    showServerPanel(false);
    showAiPanel(false);
    fillOctoPanel();
    setPanelVisible(octoPanel, open);
  }

  octoButton.addEventListener("click", () => showOctoPanel(octoPanel.hidden));

  // -------------------------------------------------------------------------
  // Multiple Profiles: one row per profile that is, or could be, connected
  // at once — Connect/Disconnect here only ever touches that one profile's
  // own engine (main.js's connect-profile/disconnect-profile), never the
  // profile picked in the bar above, so both can run side by side.
  // -------------------------------------------------------------------------

  const profileStatuses = new Map(); // profile id -> last app:profileStatus
  const profileLogs = new Map(); // profile id -> { text, at }: its last line about the feed
  const runs = new Map(); // profile id -> its job in hand (see run-state.js)
  const runNotes = new Map(); // profile id -> { text, at }: why a click on its row did nothing
  const actingOn = new Set(); // ids with a Retry/Skip in flight
  let runRecords = []; // the dashboard's newest records
  const pendingProfiles = new Set(); // ids with a connect/disconnect in flight

  // A one-line gloss of a background.js status message — not a copy of the
  // main status line's own, more detailed read of these (see sidepanel.js),
  // just enough to see a second profile's run is doing something.
  function logLineFor(message) {
    if (!message || typeof message !== "object") return null;
    switch (message.type) {
      case "FEED_STATUS":
        return message.status?.error ? `feed: ${message.status.error}` : message.status?.streaming === false ? "feed stopped" : "reading the feed…";
      case "BUILD_STARTED":
        return `building ${message.count} job${message.count === 1 ? "" : "s"}…`;
      case "BATCH_CLEARED":
        return `batch ${message.batch} done (${message.done}/${message.size})`;
      case "FEED_DONE":
        return `feed done — ${message.reason || ""}`.trim();
      case "TERM_STARTED":
        return `searching “${message.term}” (${message.index + 1}/${message.total})`;
      case "RECRUITER_SEND_STATUS":
        return message.stage || null;
      default:
        return null;
    }
  }

  ipcRenderer.on("rt:profileMessage", (_e, { profileId, message }) => {
    const now = Date.now();
    if (message?.type === "DETAIL_STATUS") runs.set(profileId, noteStatus(runs.get(profileId), message.status, now, false));
    const text = logLineFor(message);
    if (text !== null) {
      const over = message.type === "BATCH_CLEARED" || message.type === "FEED_DONE" || message.status?.streaming === false;
      profileLogs.set(profileId, { text, at: now, tone: message.status?.error ? "attention" : over ? "idle" : "working" });
    }
    drawRuns();
  });
  ipcRenderer.on("app:profileStatus", (_e, status) => {
    profileStatuses.set(status.profileId, status);
    pendingProfiles.delete(status.profileId);
    if (!linkPanel.hidden) renderLinkRows();
  });

  // The panel's Recruiter Bid list follows the bid profile.
  const profileChanged = () => window.dispatchEvent(new Event("bidbot-profile-changed"));

  // Search Settings stays in the panel, by the job site menu: still one
  // settings panel at a time.
  const searchPanel = document.getElementById("searchPanel");
  if (searchPanel) {
    new MutationObserver(() => {
      if (!searchPanel.hidden) {
        showLinkPanel(false);
        showOctoPanel(false);
      }
    }).observe(searchPanel, { attributes: true, attributeFilter: ["hidden"] });
  }

  let pickedByHand = false; // a pick made before the first scan has answered
  // Connects whichever profile is picked right now — called right after a
  // pick (below), with no separate Connect click: a circle is clicked to
  // work in that profile, not merely to select it. Every circle is an
  // extension-paired profile (c.debug is always true for one), so this
  // never takes the CDP "turn on debugging" branch in practice — it's the
  // same connectCurrent the rest of the app (Start, reconnection) already
  // calls, just never exercising that branch here.
  async function connectCurrent() {
    const c = choice();
    if (c?.mode === "attach" && !c.debug) {
      const reply = await ipcRenderer.invoke("app:enableDebug");
      if (reply.ok && !reply.already) {
        waitingFor = c.id;
        render({ state: "disconnected" });
        return;
      }
      if (!reply.ok) return render({ state: "disconnected", error: reply.error });
    }
    render({ state: "connecting" });
    const reply = await ipcRenderer.invoke("app:connect");
    if (!reply.ok) render({ state: "disconnected", error: reply.error });
  }

  // Every circle here is a connector-extension-paired profile (profileItems
  // filters to c.ext === true) — there is no "connect" to do: the
  // extension's socket is already live the moment it's paired. Picking one
  // just makes it the profile driving the panel (app:chooseProfile), which
  // also carries over whatever bid profile is linked to it
  // (syncLinkedProfile, main process side). Picking the one already picked
  // again does nothing — there is nothing to disconnect.
  async function pick(key) {
    if (key === pickedKey()) return;
    const [id, dir] = key.split(SEP);
    const c = choices.find((x) => x.id === id);
    if (!c || !c.ext) return;
    pickedByHand = true;
    const profile = c.profiles.find((p) => p.dir === dir);
    fillChoices(choices.map((x) => (x === c ? { ...x, profile } : x)), id);
    render({ ...last, error: null });
    const reply = await ipcRenderer.invoke("app:chooseProfile", id, dir);
    if (reply.ok) fillChoices(reply.choices, reply.choice);
    else {
      render({ ...last, error: reply.error });
      profileChanged();
      return;
    }
    profileChanged();
    // The Browser Profile panel's own "In use" button otherwise only
    // catches up with a pick made here once some other status event
    // happens to fire — immediate, rather than "eventually".
    if (!linkPanel.hidden) renderLinkRows();
    await connectCurrent();
    checkPickedProfileReadiness(profile?.name || c.browser);
  }

  // The same settings gate the splash runs at launch, run again for
  // whichever profile was just picked — its extension connection and its
  // saved settings are both different from whatever the previous profile
  // had, so a "ready" from before is no reason to assume this one is too.
  // Without this, Generate on a freshly-picked, still-reconnecting profile
  // just failed with "timed out waiting for the extension" and nothing on
  // screen to explain why.
  async function checkPickedProfileReadiness(name) {
    openSplashGate({
      progressChannel: "app:profileLoadProgress",
      readinessChannel: "app:profileReadiness",
      title: `Checking ${name || "this profile"}…`,
      fallbackMs: 60000
    });
    ipcRenderer.invoke("app:checkProfileReadiness").catch(() => {});
  }

  // The circle list refreshes itself — no Refresh button. A newly opened
  // or closed profile shows up within a few seconds; a pick in progress
  // (fillChoices/render above) is never clobbered, same as app:choices.
  function applyChoices(s) {
    const keep = chosen && s.choices.some((c) => c.id === chosen) ? chosen : s.choice;
    fillChoices(s.choices, keep);
    // fillChoices only redraws the bar's own circles — the Browser Profile
    // panel's list (renderLinkRows) otherwise went stale the instant it was
    // left open across a reconnect: the bar would show a profile green and
    // connected while the panel below it still said "nothing paired yet"
    // from whenever it was last drawn.
    if (!linkPanel.hidden) renderLinkRows();
  }
  setInterval(() => {
    ipcRenderer.invoke("app:scan").then(applyChoices);
  }, 8000);

  ipcRenderer.on("app:status", (_e, s) => {
    if (s.state !== "disconnected") waitingFor = null;
    render(s);
  });
  ipcRenderer.on("app:choices", (_e, s) => applyChoices(s));

  // The first scan takes a second or two. A browser picked meanwhile stays
  // picked; the scan only fills in the list around it.
  ipcRenderer.invoke("app:state").then(async (s) => {
    last = s;
    links = (await ipcRenderer.invoke("app:links")) || {};
    if (pickedByHand && chosen && s.choices.some((c) => c.id === chosen)) {
      await ipcRenderer.invoke("app:choose", chosen);
      fillChoices(s.choices, chosen);
    } else {
      fillChoices(s.choices, s.choice);
    }
  });
}

// Finished actions, told to the main process so it can pop a notification up
// above the tray icon. The panel already reports each one in a status line;
// these are the lines and the states that mean "done" rather than "working"
// or "went wrong":
//   #status       the run: a batch done, every search term done, the feed
//                 done (plain, or "live" for a batch done mid-run)
//   #manualStatus Generate → Manual: the resume saved ("saved")
//   #rbStatus     Recruiter Bid: the email sent ("success")
function watchFinishedActions() {
  const done = {
    status: (el, text) => {
      const kind = el.className.trim();
      if (kind === "live") return /^Batch \d+ done\b/.test(text);
      return kind === "" && /\bdone\b/i.test(text);
    },
    manualStatus: (el) => el.classList.contains("saved"),
    rbStatus: (el) => el.classList.contains("success")
  };
  const last = {};
  for (const [id, isDone] of Object.entries(done)) {
    const el = document.getElementById(id);
    if (!el) continue;
    last[id] = el.textContent.trim();
    new MutationObserver(() => {
      const text = el.textContent.trim();
      if (el.hidden || !text) { last[id] = ""; return; }
      if (text === last[id]) return;
      last[id] = text;
      if (isDone(el, text)) ipcRenderer.send("app:actionDone", text);
    }).observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
  }
}

// Shown the instant the panel loads, over whatever half-populated state the
// page is in until its one startup round trip (app:state, see main.js) has
// actually finished: a browser scan, the collector's bid profiles, which bid
// profile is linked to which browser profile, Octo Browser's folders, the
// picked profile's extension actually connecting, and one automated ChatGPT
// test run with whatever key is already saved. Nothing here needs a person
// to type something in first — a missing key just skips that last step
// rather than waiting on one — so nothing here can wait forever on its own;
// the fallback below is only for the case something else goes wrong.
//
// The same gate (openSplashGate, below) is shown again, shorter, whenever a
// different browser profile is picked in the bar — a different profile
// means a different extension connection and different saved settings
// underneath, so whatever the splash last found "ready" doesn't carry over.
// Without this, picking a profile that was still mid-handshake just sent
// Generate straight into "timed out waiting for the extension" with nothing
// on screen explaining why (see pick(), below).
function injectSplashStyle() {
  if (document.getElementById("bb-splash-style")) return;
  const style = document.createElement("style");
  style.id = "bb-splash-style";
  style.textContent = `
.bb-splash-shell {
  position: fixed; inset: 0; z-index: 2147483000;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 14px;
  background: linear-gradient(180deg, #ffffff 0%, #f3f1fc 100%);
  transition: opacity 0.35s ease;
}
.bb-splash-shell.bb-splash-gone { opacity: 0; pointer-events: none; }
.bb-splash-shell .bb-splash-logo { width: 64px; height: 64px; filter: drop-shadow(0 2px 10px rgba(106, 95, 219, 0.25)); }
.bb-splash-shell .bb-splash-name { font: 700 15px/1.2 "Segoe UI", sans-serif; color: #2c2c3a; letter-spacing: 0.2px; }
.bb-splash-shell .bb-splash-name b { color: var(--accent, #6a5fdb); }
.bb-splash-shell .bb-splash-track {
  width: 190px; height: 5px; border-radius: 3px; overflow: hidden;
  background: var(--sunken, #eef0f5); border: 1px solid var(--line, #dcdce6);
}
.bb-splash-shell .bb-splash-fill {
  height: 100%; width: 0%; border-radius: inherit;
  background: linear-gradient(90deg, #8a7ffb, var(--accent, #6a5fdb));
  transition: width 0.3s ease;
}
.bb-splash-shell.bb-splash-stuck .bb-splash-fill { background: linear-gradient(90deg, #f0a34a, #e2763f); animation: bb-splash-pulse 1.1s ease-in-out infinite; }
@keyframes bb-splash-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
.bb-splash-shell .bb-splash-pct { font: 600 11.5px/1 "Segoe UI", sans-serif; color: var(--accent, #6a5fdb); font-variant-numeric: tabular-nums; }
.bb-splash-shell.bb-splash-stuck .bb-splash-pct { color: #c76a1f; }
.bb-splash-shell .bb-splash-label { font: 500 11px/1.3 "Segoe UI", sans-serif; color: var(--muted, #767685); min-height: 14px; }
.bb-splash-shell .bb-splash-alert {
  width: 230px; display: none; align-items: flex-start; gap: 7px; text-align: left;
  border: 1px solid #f0c48c; background: #fff6ea; border-radius: 8px; padding: 8px 10px;
  font: 500 11px/1.4 "Segoe UI", sans-serif; color: #9a5c1a;
}
.bb-splash-shell.bb-splash-stuck .bb-splash-alert { display: flex; }
.bb-splash-shell .bb-splash-alert-dot { flex: none; width: 7px; height: 7px; margin-top: 4px; border-radius: 50%; background: #e2763f; }
.bb-splash-shell .bb-splash-needs {
  width: 230px; display: flex; flex-direction: column; gap: 10px; align-items: stretch;
}
.bb-splash-shell .bb-splash-needs-title { font: 600 12.5px/1.3 "Segoe UI", sans-serif; color: #2c2c3a; text-align: center; }
.bb-splash-shell .bb-splash-need {
  display: flex; align-items: center; gap: 8px; width: 100%;
  border: 1px solid var(--line, #dcdce6); background: #fff; border-radius: 8px;
  padding: 8px 10px; cursor: pointer; text-align: left; font: inherit;
}
.bb-splash-shell .bb-splash-need:hover { border-color: var(--accent, #6a5fdb); background: #faf9ff; }
.bb-splash-shell .bb-splash-need-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #e2963f; }
.bb-splash-shell .bb-splash-need-text { min-width: 0; flex: 1; }
.bb-splash-shell .bb-splash-need-label { font: 600 12px/1.3 "Segoe UI", sans-serif; color: #2c2c3a; }
.bb-splash-shell .bb-splash-need-detail { font: 500 11px/1.3 "Segoe UI", sans-serif; color: var(--muted, #767685); }
.bb-splash-shell .bb-splash-need-arrow { flex: none; color: var(--muted, #767685); }
.bb-splash-shell .bb-splash-continue {
  margin-top: 2px; align-self: center; border: 0; background: transparent; color: var(--muted, #767685);
  font: 500 11.5px/1.3 "Segoe UI", sans-serif; cursor: pointer; text-decoration: underline;
}
`;
  document.head.appendChild(style);
}

// What each readiness key opens, in the bar built by buildBar() (always run
// before either gate can show — see onPanelReady and pick(), below).
const READINESS_OPEN_FOR = { user: ".bb-user", link: ".bb-link", extension: ".bb-link" };

// One splash shell, driven by whichever progress/readiness channel names are
// passed in — loadProgress/readiness for the startup gate (app:state), or
// profileLoadProgress/profileReadiness for the one shown again on a profile
// switch (app:checkProfileReadiness). title lets the profile-switch one say
// whose settings it's checking, rather than the generic startup banner.
function openSplashGate({ progressChannel, readinessChannel, title, fallbackMs = 25000 }) {
  injectSplashStyle();

  const splash = document.createElement("div");
  splash.className = "bb-splash-shell";
  splash.setAttribute("role", "status");
  splash.setAttribute("aria-label", "Loading your configuration");
  splash.innerHTML = `
    <img class="bb-splash-logo" alt="" src="${LOGO}">
    <span class="bb-splash-name">${title}</span>
    <div class="bb-splash-track"><div class="bb-splash-fill"></div></div>
    <span class="bb-splash-pct">0%</span>
    <span class="bb-splash-label">Loading your configuration…</span>
    <div class="bb-splash-alert"><span class="bb-splash-alert-dot"></span><span class="bb-splash-alert-text"></span></div>`;
  document.body.prepend(splash);

  const fillEl = splash.querySelector(".bb-splash-fill");
  const pctEl = splash.querySelector(".bb-splash-pct");
  const labelEl = splash.querySelector(".bb-splash-label");
  const alertTextEl = splash.querySelector(".bb-splash-alert-text");
  let done = false;
  let lastPct = 0;

  function dismiss() {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    offProgress();
    offReadiness();
    splash.classList.add("bb-splash-gone");
    setTimeout(() => splash.remove(), 400);
  }

  // Settings are incomplete: say exactly which ones, plainly, rather than
  // letting the person land on a half-working main interface and guess why.
  // Each row is also the fix — clicking it takes them straight to that
  // panel and lets them through, instead of trapping them behind the splash
  // with no way to reach the very settings that would clear it.
  function showNeeds(items) {
    clearTimeout(fallback);
    const missing = items.filter((i) => !i.ok);
    splash.classList.remove("bb-splash-stuck");
    splash.innerHTML = `
      <img class="bb-splash-logo" alt="" src="${LOGO}">
      <span class="bb-splash-name">${title}</span>
      <div class="bb-splash-needs">
        <span class="bb-splash-needs-title">A few things still need setting up:</span>
      </div>`;
    const needs = splash.querySelector(".bb-splash-needs");
    for (const item of missing) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "bb-splash-need";
      row.innerHTML = `
        <span class="bb-splash-need-dot"></span>
        <span class="bb-splash-need-text">
          <span class="bb-splash-need-label">${item.label}</span><br>
          <span class="bb-splash-need-detail">${item.detail}</span>
        </span>
        <span class="bb-splash-need-arrow">›</span>`;
      row.addEventListener("click", () => {
        dismiss();
        const sel = READINESS_OPEN_FOR[item.key];
        if (sel) document.querySelector(sel)?.click();
      });
      needs.appendChild(row);
    }
    const cont = document.createElement("button");
    cont.type = "button";
    cont.className = "bb-splash-continue";
    cont.textContent = "Continue without finishing these";
    cont.addEventListener("click", dismiss);
    needs.appendChild(cont);
  }

  let reachedTotal = false;
  let readiness = null;
  function maybeFinish() {
    if (!reachedTotal || readiness === null) return;
    if (readiness.ready) dismiss();
    else showNeeds(readiness.items);
  }

  function onProgress(_e, { step, total, label, stuck }) {
    // A "stuck" tick (same step as before — the extension still isn't
    // connected) keeps the bar at whatever percent it already reached
    // instead of snapping back toward 0, and switches to the alert style
    // instead of pretending progress is still happening.
    const pct = Math.max(lastPct, Math.round((step / total) * 100));
    lastPct = pct;
    fillEl.style.width = `${pct}%`;
    pctEl.textContent = `${pct}%`;
    labelEl.textContent = label;
    splash.classList.toggle("bb-splash-stuck", !!stuck);
    alertTextEl.textContent = stuck ? label : "";
    if (step >= total && !stuck) {
      reachedTotal = true;
      maybeFinish();
    }
  }
  function onReadiness(_e, data) {
    readiness = data;
    maybeFinish();
  }
  ipcRenderer.on(progressChannel, onProgress);
  ipcRenderer.on(readinessChannel, onReadiness);
  function offProgress() { ipcRenderer.removeListener(progressChannel, onProgress); }
  function offReadiness() { ipcRenderer.removeListener(readinessChannel, onReadiness); }

  // Only a safety net. Longer than a plain network wait would need, since
  // the last couple of steps wait on a real extension handshake and a real
  // ChatGPT round trip, each with its own bound server-side — this is only
  // for the case something else goes wrong and readiness itself never
  // arrives; it still lets the person in rather than leaving them stuck
  // behind a splash forever.
  const fallback = setTimeout(dismiss, fallbackMs);
}

function onPanelReady() {
  openSplashGate({
    progressChannel: "app:loadProgress",
    readinessChannel: "app:readiness",
    title: "<b>Valiant Sisu</b> Bid Bot"
  });
  buildBar();
  watchFinishedActions();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", onPanelReady);
} else {
  onPanelReady();
}
