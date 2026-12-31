// Bid Bot for Windows.
//
// One always-on-top, resizable window, shown from a tray icon, running the
// extension's own side panel page. Every browser profile this app drives is
// a real, installed copy of the extension, paired with the backend server
// (see backend/src/ext-link-server.js) — this app never opens a browser
// connection of its own; it only ever drives an already-paired extension
// through the backend's own control-relay endpoint (see server-ext-link.js).
// The bar along the top of the window lists every profile paired that way
// and picks which one is driving the panel.

const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { execFile } = require("node:child_process");
const { app, BrowserWindow, ipcMain, protocol, net, shell, safeStorage, screen, Tray, Menu, nativeImage } = require("electron");
const { createServerExtEngineInstance } = require("./engine");
const bidProfiles = require("./bid-profiles");
const { listOctoProfiles, listFolderProfiles, listAllFolders } = require("./octo-profiles");
const { pinToAllVirtualDesktops } = require("./virtual-desktop");

// The extension sits beside this app in the repo; a packaged build carries a
// copy under resources/extension.
const EXTENSION_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "extension")
  : path.resolve(__dirname, "..", "..", "jobright-monitor");

const DATA_DIR = app.getPath("userData");
const SETTINGS_FILE = path.join(DATA_DIR, "app-settings.json");
const LOG_FILE = path.join(DATA_DIR, "app.log");

// The panel page is served from this origin (see protocol.handle("app", ...)
// below), rather than file://.
const EXT_ORIGIN = "app://ext/";

// Everything the main process prints — background.js logs every OpenAI
// request — goes to a file, never to stdout. A window app launched from a
// pipe nobody reads any more would otherwise block on its first console.log
// and freeze.
function installFileLog() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // One run's worth: the previous run's log is kept as app.old.log.
  try {
    fs.renameSync(LOG_FILE, path.join(DATA_DIR, "app.old.log"));
  } catch {}
  const out = fs.createWriteStream(LOG_FILE, { flags: "a" });
  const { format } = require("node:util");
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    console[level] = (...args) => out.write(`${new Date().toISOString()} ${level.toUpperCase()} ${format(...args)}\n`);
  }
}

// Every profile this app can drive is an "extsrv:" choice (see extChoice()
// below) — paired with the backend, not with this app directly.
function isExtChoiceId(choiceId) {
  return typeof choiceId === "string" && choiceId.startsWith("extsrv:");
}

// Only one copy: a second launch brings the first one forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
installFileLog();

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } }
]);

// ---------------------------------------------------------------------------
// App settings: which browser, always on top, where the window was
// ---------------------------------------------------------------------------

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {};
  }
}

let settings = { alwaysOnTop: true, ...readSettings() };
// Multiple profiles can be connected at once now; activeProfiles lists which
// ones should come back connected across a restart. A settings file saved
// before this existed only ever had one profile connected at a time
// (settings.browserId), so that one becomes the migrated starting point.
if (!Array.isArray(settings.activeProfiles)) {
  settings.activeProfiles = settings.browserId ? [settings.browserId] : [];
}

function saveSettings(patch) {
  settings = { ...settings, ...patch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

let pushChoicesIfReady = () => {}; // reassigned once pushChoices() exists, inside app.whenReady

// The backend server's own URL/admin key -- what pollServerRoster() and
// createServerExtEngineInstance use to reach and control any extsrv:
// profile.
function serverAdminKey() {
  try {
    return settings.serverAdminKey ? safeStorage.decryptString(Buffer.from(settings.serverAdminKey, "base64")) : "";
  } catch {
    return "";
  }
}
function serverHeaders() {
  const key = serverAdminKey();
  return key ? { "x-api-key": key } : {};
}
let serverRosterLive = new Map(); // installId -> { installId, name, connectedAt }
// The Server popover's own "is this actually working" line — pollServerRoster
// used to fail completely silently (a wrong admin key or an unreachable URL
// looked identical to "nothing paired yet"), which made the one setting most
// likely to be typo'd the hardest to debug. null once a poll succeeds.
let serverRosterError = null;
async function pollServerRoster() {
  const url = String(settings.serverUrl || "").trim().replace(/\/+$/, "");
  if (!url) {
    serverRosterError = null;
    if (serverRosterLive.size) {
      serverRosterLive = new Map();
      pushChoicesIfReady();
    }
    return;
  }
  try {
    const res = await fetch(`${url}/api/admin/extensions`, { headers: serverHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!data?.ok) {
      serverRosterError = res.status === 401 ? "the admin key does not match the server" : data?.error || `HTTP ${res.status}`;
      return;
    }
    serverRosterError = null;
    const known = { ...(settings.serverPairedProfiles || {}) };
    for (const e of data.extensions || []) known[e.installId] = { name: e.name };
    saveSettings({ serverPairedProfiles: known });
    serverRosterLive = new Map((data.extensions || []).map((e) => [e.installId, e]));
    pushChoicesIfReady();
  } catch (err) {
    // Server unreachable right now -- already-known pairings
    // (settings.serverPairedProfiles) still show in the bar, same as any
    // other profile whose connection happens to be down.
    serverRosterError = `could not reach ${url} — ${err?.message || err}`;
  }
}
setInterval(() => pollServerRoster(), 5000);
pollServerRoster().catch(() => {});

let octoProfiles = []; // Octo Browser profiles running now
let octoReady = null; // the profiles in the folders named; null: none are named
let scanning = null;

// Refreshes what Octo Browser has open right now, for extChoice()'s own
// Octo-name matching below. Never connects anything by itself.
function scanRunning() {
  if (!scanning) {
    scanning = listOctoProfiles()
      .then((octo) => {
        octoProfiles = octo;
        return octo;
      })
      .catch(() => octoProfiles)
      .finally(() => (scanning = null));
  }
  return scanning;
}

// The Octo API token is kept encrypted on disk. The panel shows it in a
// password field, as it does the GPT key.
function octoToken() {
  try {
    return settings.octoToken ? safeStorage.decryptString(Buffer.from(settings.octoToken, "base64")) : "";
  } catch {
    return "";
  }
}

// Reads Octo's list again, for the folders named in the panel — and, while
// a token is set, the full list of folders Octo actually has, so the panel
// can offer them to pick from rather than have their names typed by hand.
async function refreshOctoFolders() {
  const token = octoToken();
  const folders = String(settings.octoFolders || "").split(",").map((f) => f.trim()).filter(Boolean);
  const state = { ok: true, token, folders: settings.octoFolders || "", count: null, missing: [], allFolders: [] };
  if (!token) {
    octoReady = null;
    return state;
  }
  state.allFolders = await listAllFolders({ token }).catch(() => []);
  if (!folders.length) {
    octoReady = null;
    return state;
  }
  try {
    const { profiles, missing } = await listFolderProfiles({ token, folders });
    octoReady = profiles;
    return { ...state, count: profiles.length, missing };
  } catch (err) {
    return { ...state, ok: false, error: err.message };
  }
}

function normalizedName(name) {
  return String(name || "").trim().toLowerCase();
}

// One connected extension-mode profile, as a UI "choice".
function extChoice({ installId, name, online }) {
  const profile = { dir: installId, name, open: true };
  // A connector-paired profile carries no word of which real browser it's
  // running in. The best signal available is Octo Browser's own live
  // profile list (scanRunning() above): if a currently-open Octo profile has
  // this exact name, this is almost certainly that same profile, reached
  // through its installed extension — an Octo profile still has Octo
  // Browser's own limits (no Auto, Catch Job only) regardless of which
  // transport reaches it.
  const octo = octoProfiles.some((p) => normalizedName(p.name) === normalizedName(name)) || /octo/i.test(name);
  return {
    id: `extsrv:${installId}`,
    group: "running",
    label: `Extension · ${name}`,
    detail: online ? `connected through the backend server · ${installId}` : `paired, not connected right now · ${installId}`,
    mode: "attach",
    ext: true,
    online,
    octo,
    browser: "Extension",
    profiles: [profile],
    openProfiles: [name],
    debug: true,
    profile
  };
}

// Every profile the backend server knows about (settings.serverPairedProfiles),
// not just the ones its own roster currently reports connected — a profile's
// circle must never disappear from the bar just because its connection
// happens to be down right now. `known` decides the order (first paired,
// first shown); a brand-new pairing is appended after every already-known
// one, in the order it showed up.
function extChoices() {
  const known = settings.serverPairedProfiles || {};
  const ids = new Set([...Object.keys(known), ...serverRosterLive.keys()]);
  return [...ids].map((installId) => {
    const r = serverRosterLive.get(installId);
    return extChoice({ installId, name: r?.name || known[installId]?.name || installId, online: !!r });
  });
}

function browserChoices() {
  return extChoices();
}

// The choice still offered under the saved id; a pairing that has since been
// removed falls back to the first offered.
function currentChoice() {
  const choices = browserChoices();
  return choices.find((c) => c.id === settings.browserId) || choices[0];
}

// A profile's full identity for connect-profile/disconnect-profile and the
// engines Map: a key is "<choice id>\u0001<profile dir>" when a second
// profile is connected alongside the one picked in the bar (see preload.js's
// keyOf); the bar itself still only ever passes the bare choice id, which
// resolves to whatever profile it has picked, exactly as before.
const PROFILE_SEP = "\u0001";
function parseProfileKey(key) {
  const i = String(key).indexOf(PROFILE_SEP);
  return i === -1 ? { choiceId: key, dir: null } : { choiceId: key.slice(0, i), dir: key.slice(i + 1) || null };
}
function resolveProfile(key) {
  const { choiceId, dir } = parseProfileKey(key);
  const choice = browserChoices().find((c) => c.id === choiceId);
  if (!choice) return { choice: null, profile: null };
  const profile = dir ? (choice.profiles || []).find((p) => p.dir === dir) || null : choice.profile || null;
  return { choice, profile };
}

// The bar's own pick (currentEngine(), connectChosen) resolves to this same
// key a multi-profile panel connection for that exact profile would use —
// so picking, in the bar, a profile already connected via the panel (or
// vice versa) reuses that one engine instead of opening a second, redundant
// connection to the same profile.
function primaryEngineKey() {
  const c = currentChoice();
  if (!c) return null;
  return c.mode === "attach" && c.profile ? `${c.id}${PROFILE_SEP}${c.profile.dir}` : c.id;
}

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

let win = null;
// One engine instance per connected profile. Most of the app still only ever
// talks to "the" engine: whichever profile is picked in the bar
// (currentEngine()), kept for back-compat with the single-profile flow.
// connect-profile / disconnect-profile (below) can also bring up or tear
// down any other profile's engine independently, so several can be
// connected at once.
const engines = new Map();

function wireEngine(eng) {
  eng.browser.on("status", () => pushStatus(eng.id));
  eng.browser.on("updated", (id, changes, tab) => sendToWindow("tabs:updated", id, changes, tab, eng.id));
  eng.browser.on("activated", (info) => sendToWindow("tabs:activated", info, eng.id));
  return eng;
}

// Before anything is paired with the server (a fresh install, or the server
// settings not filled in yet), browserChoices() is empty, so there is no id
// for currentEngine()/startup to resolve to — this stands in rather than
// letting every caller that expects "an engine" crash on a null id.
function nullEngine() {
  return {
    id: null,
    browser: {
      state: "disconnected",
      status: () => ({ state: "disconnected", error: "no extension is paired with the server yet", tabs: [], browser: null, profile: null, octo: false }),
      on: () => {},
      connect: async () => {
        throw new Error("no extension is paired with the server yet — pair one from its side panel, then pick it in the bar");
      },
      disconnect: async () => {},
      retarget: async () => ({})
    },
    api: {
      chrome: { storage: { local: null } },
      fromPanel: async () => {
        throw new Error("no extension is paired with the server yet — pair one from its side panel, then pick it in the bar");
      },
      toBrowserUrl: (url) => url
    },
    context: null,
    dispose: () => Promise.resolve()
  };
}

function ensureEngine(id) {
  if (id == null) return nullEngine();
  if (!engines.has(id)) {
    // Mutable, not the `id` parameter directly: renameEngineKey (below)
    // changes which key this engine is known by — when the bar switches to
    // a different profile of the SAME running browser, its connection is
    // retargeted in place rather than torn down and reopened (see
    // app:chooseProfile), so the engine this closure belongs to keeps
    // running under a new key. Every callback here needs to see that new
    // key too, not the one it was first created with.
    let currentId = id;
    const toPanel = async (message, sender) => {
      // rt:message is only ever the profile picked in the bar's own feed —
      // sidepanel.js's Auto/Manual/Recruiter Bid state is built from it, so
      // a second profile's messages must not land there too. Every
      // profile's messages (primary included) also go out on
      // rt:profileMessage, with the id, for the multi-profile panel's own
      // per-profile log.
      sendToWindow("rt:profileMessage", { profileId: currentId, message, sender });
      return currentId === primaryEngineKey() ? sendToWindow("rt:message", message, sender) : true;
    };

    const { choiceId } = parseProfileKey(id);
    if (!choiceId.startsWith("extsrv:")) throw new Error(`unknown profile kind: ${choiceId}`);
    const eng = createServerExtEngineInstance({
      id,
      serverUrl: settings.serverUrl,
      adminKey: serverAdminKey(),
      installId: choiceId.slice("extsrv:".length),
      label: resolveProfile(id).profile?.name || choiceId,
      // A live getter, not a value computed once here: this engine is
      // created once and kept (ensureEngine never recreates an existing
      // key), but whether this profile counts as Octo can depend on Octo
      // Browser's own live profile list, which this engine's own status()
      // is asked about on every status push, not just at creation — a value
      // frozen at creation time could disagree with the bar's own (always
      // freshly computed) icon forever after.
      getOcto: () => !!resolveProfile(currentId).choice?.octo,
      toPanel
    });
    eng.setKey = (newId) => {
      currentId = newId;
      eng.id = newId;
    };
    engines.set(id, wireEngine(eng));
  }
  return engines.get(id);
}

// Moves an already-connected engine to a new Map key, in place — used when
// the bar switches to a different profile of the browser it is already
// connected to (see app:chooseProfile). Without this, every callback the
// engine was built with (toPanel, onBadge — see ensureEngine) would keep
// answering to its old key forever.
function renameEngineKey(oldKey, newKey) {
  const eng = engines.get(oldKey);
  if (!eng || oldKey === newKey) return eng;
  engines.delete(oldKey);
  eng.setKey(newKey);
  engines.set(newKey, eng);
  return eng;
}

// The profile picked in the bar — what the existing single-profile UI and
// IPC handlers act on, whether or not other profiles also have an engine
// connected alongside it.
function currentEngine() {
  return ensureEngine(primaryEngineKey());
}

function createWindow() {
  const bounds = settings.bounds || {};
  win = new BrowserWindow({
    width: bounds.width || 440,
    height: bounds.height || 860,
    // Hidden at start: the bot lives in the tray and slides out of its icon
    // (see the tray section below), so it has no taskbar button of its own.
    show: false,
    skipTaskbar: true,
    minWidth: 340,
    minHeight: 420,
    resizable: true,
    alwaysOnTop: settings.alwaysOnTop !== false,
    title: "Valiant Sisu Bid Bot",
    icon: path.join(__dirname, "..", "assets", "logo.png"),
    // No Windows title bar: the panel draws its own, with the logo and the
    // minimize, maximize and close buttons (see preload.js).
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: "#f6f6fa",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      // The page is the extension's own panel; the preload gives it a chrome
      // object on its window, which context isolation would hide from it.
      contextIsolation: false,
      sandbox: false,
      nodeIntegration: false
    }
  });
  // The window keeps the app's own title; the panel page's <title> would
  // otherwise replace it.
  win.on("page-title-updated", (e) => e.preventDefault());
  // "floating" sits above ordinary windows but can still lose out to another
  // app that also asks to stay on top (e.g. Octo Browser) -- "screen-saver"
  // is the highest level Electron exposes, same band ensureNotice()'s alert
  // card already uses, so nothing short of an actual system dialog can cover
  // it.
  if (settings.alwaysOnTop !== false) win.setAlwaysOnTop(true, "screen-saver");
  // Confirmed live: clicking another window (e.g. File Explorer) could still
  // bring that window above this one, even with alwaysOnTop set -- Windows
  // still visible (IsWindowVisible stays true; it isn't the same as
  // collapseToTray's win.hide()), just covered by whatever was just
  // activated, which reads to the person using it as the app vanishing.
  // reassertOnTop() (defined below, with startKeepOnTop) is what actually
  // forces it back above whatever just took focus.
  win.on("blur", () => reassertOnTop());

  // Kept on every virtual desktop (Windows' "Task View"), not only the one
  // it opened on — alwaysOnTop alone only keeps it above other windows on
  // whichever desktop it is on. Tried once the window has actually painted
  // (the shell has no view to pin before then), and again whenever it comes
  // back from being minimized, since Windows has been seen to drop a pin
  // across that. See virtual-desktop.js for what this does and why it can
  // fail: the pin is best-effort, so a failure here only means the window
  // behaves as it always has (pinned to the desktop it opened on) — logged,
  // not surfaced to the person using the app.
  const pinAcrossDesktops = () => {
    if (!win) return;
    pinToAllVirtualDesktops(win).catch((err) => console.error(`[virtual-desktop] could not pin across desktops: ${err.message}`));
  };
  win.once("ready-to-show", pinAcrossDesktops);
  win.on("restore", pinAcrossDesktops);

  // Only the size is remembered: the position always comes from the tray icon.
  const remember = () => {
    if (!win || win.isMinimized() || win.isMaximized() || animating) return;
    const { width, height } = win.getBounds();
    saveSettings({ bounds: { width, height } });
  };
  win.on("resized", remember);
  // Closing (title bar ×, Alt+F4) folds the bot back into the tray; only
  // Quit in the tray menu ends the app.
  win.on("close", (e) => {
    remember();
    if (quitting) return;
    e.preventDefault();
    collapseToTray();
  });
  // The title bar's maximize button shows restore while maximized.
  const sendMaximized = () => win?.webContents.send("win:maximized", win.isMaximized());
  win.on("maximize", sendMaximized);
  win.on("unmaximize", sendMaximized);

  // Links in the panel open in the user's default browser, not in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  win.loadURL(`${EXT_ORIGIN}sidepanel.html`);
  win.on("closed", () => (win = null));
}

// ---------------------------------------------------------------------------
// The tray icon: the window expands out of it and collapses back into it
// ---------------------------------------------------------------------------

let tray = null;
let quitting = false;
let animating = false;
let animTimer = null;
let shown = false;
const ANIM_MS = 220;

// A blur-triggered moveTop() (below) turned out not to be enough on its own:
// a page the bot is automating can keep pulling Windows' foreground privilege
// back to its own browser tab for seconds at a stretch (typing an answer,
// clicking through a multi-step form), which the single blur that started
// that run never gets a second chance to react to. Polling the whole time
// the window is shown covers that.
//
// moveTop() alone (confirmed live) was not enough either: another window can
// still end up drawn above an always-on-top Electron window on Windows, and
// moveTop() only reorders within whatever z-band the window manager already
// has it in -- it does not re-send the topmost flag itself. Dropping
// setAlwaysOnTop(false) then re-setting it true forces Electron to actually
// re-issue the SetWindowPos(HWND_TOPMOST) call (setAlwaysOnTop with the same
// value it already has recorded is a no-op, same issue as the single
// blur-triggered call before this), which is what reliably wins back the
// top spot.
let keepOnTopTimer = null;
function reassertOnTop() {
  if (!win || settings.alwaysOnTop === false) return;
  win.setAlwaysOnTop(false);
  win.setAlwaysOnTop(true, "screen-saver");
  win.moveTop();
}
function startKeepOnTop() {
  clearInterval(keepOnTopTimer);
  keepOnTopTimer = setInterval(() => {
    if (shown) reassertOnTop();
  }, 500);
}
function stopKeepOnTop() {
  clearInterval(keepOnTopTimer);
  keepOnTopTimer = null;
}

// Where the window sits when shown, and the direction it travels from the
// icon: away from the taskbar, whichever screen edge that is on.
function anchorFor(size) {
  const iconB = tray?.getBounds() || { x: 0, y: 0, width: 0, height: 0 };
  const iconKnown = iconB.width > 0 && iconB.height > 0;
  const point = iconKnown ? { x: iconB.x + iconB.width / 2, y: iconB.y + iconB.height / 2 } : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const wa = display.workArea, db = display.bounds;
  let edge = "bottom";
  if (wa.y > db.y) edge = "top";
  else if (wa.x > db.x) edge = "left";
  else if (wa.x + wa.width < db.x + db.width) edge = "right";
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  const { width: w, height: h } = size;
  let x, y, dx = 0, dy = 0;
  if (edge === "bottom" || edge === "top") {
    x = clamp(Math.round(point.x - w / 2), wa.x, wa.x + wa.width - w);
    y = edge === "bottom" ? wa.y + wa.height - h : wa.y;
    dy = edge === "bottom" ? h : -h;
  } else {
    y = clamp(Math.round(point.y - h / 2), wa.y, wa.y + wa.height - h);
    x = edge === "right" ? wa.x + wa.width - w : wa.x;
    dx = edge === "right" ? w : -w;
  }
  // The trip out is the window's own height (its width for a side taskbar,
  // which is the extent it travels along).
  return { x, y, dx, dy };
}

const ease = (t) => 1 - Math.pow(1 - t, 3);

function animate(from, to, opFrom, opTo, done) {
  clearInterval(animTimer);
  animating = true;
  const t0 = Date.now();
  const step = () => {
    if (!win || win.isDestroyed()) { clearInterval(animTimer); animating = false; return; }
    const t = Math.min(1, (Date.now() - t0) / ANIM_MS), k = ease(t);
    win.setBounds({ x: Math.round(from.x + (to.x - from.x) * k), y: Math.round(from.y + (to.y - from.y) * k), width: to.width, height: to.height });
    win.setOpacity(opFrom + (opTo - opFrom) * k);
    if (t >= 1) { clearInterval(animTimer); animating = false; done?.(); }
  };
  animTimer = setInterval(step, 10);
  step();
}

// Gate on `shown`, not win.isVisible(): win.show() happens synchronously at
// the very start of expandFromTray(), well before the fold/unfold animation
// finishes, so isVisible() reads true for the whole ~220ms a collapse is
// still animating toward hidden -- a guard against win.isVisible() would
// wrongly no-op a tray click that arrives in that window (confirmed live:
// it left the window stuck fully off-screen, `shown` permanently false,
// because the very call that should have taken over and re-shown it
// no-op'd instead). `shown` is set synchronously by each of these two
// functions, so it can never itself be stale mid-click the way the OS
// state can. The watchdog below (reconcileVisibility) is what actually
// protects against `shown` and the OS state disagreeing after the fact.
function expandFromTray() {
  if (!win || shown) return;
  if (win.isMaximized()) win.unmaximize();
  const { width, height } = win.getBounds();
  const a = anchorFor({ width, height });
  const end = { x: a.x, y: a.y, width, height };
  const start = { x: a.x + a.dx, y: a.y + a.dy, width, height };
  shown = true;
  hideNotice();
  win.setOpacity(0);
  win.setBounds(start);
  win.show();
  win.focus();
  animate(start, end, 0, 1);
  startKeepOnTop();
}

function collapseToTray() {
  if (!win || !shown) return;
  shown = false;
  stopKeepOnTop();
  const b = win.getBounds();
  const a = anchorFor(b);
  animate(b, { x: b.x + a.dx, y: b.y + a.dy, width: b.width, height: b.height }, win.getOpacity(), 0, () => {
    if (win && !shown) { win.hide(); win.setOpacity(1); }
  });
}

// Belt-and-suspenders against the class of bug above: no matter how a
// mismatch between `shown` and the window's actual on-screen state comes
// about (a rapid-fire sequence of clicks was one concrete way, confirmed
// live, but the point of this is to not depend on having found every way),
// this notices and corrects it within a second, rather than leaving the
// window permanently stuck -- invisible-but-marked-shown, or
// visible-off-screen-but-marked-hidden -- until the app is restarted.
function reconcileVisibility() {
  if (!win || win.isDestroyed() || animating) return;
  if (shown) {
    if (!win.isVisible() || win.getOpacity() < 0.99) {
      const { width, height } = win.getBounds();
      const a = anchorFor({ width, height });
      win.setBounds({ x: a.x, y: a.y, width, height });
      win.setOpacity(1);
      if (!win.isVisible()) win.show();
    }
  } else if (win.isVisible()) {
    win.hide();
    win.setOpacity(1);
  }
}
setInterval(reconcileVisibility, 500);

// Restored to a plain show/hide toggle: the × (win:close, below) still
// folds it away too, but the tray icon doing the same thing when the window
// is already shown is also the only way to recover if the window ever ends
// up visually stuck -- e.g. opacity 0 at its folded-away position with
// `shown` stuck true, which a bare win.focus() can't fix but a full
// collapse-then-expand cycle (one click each) always can, since both halves
// always finish by snapping bounds/opacity to a freshly computed value.
// lastBlurFold is kept at 0 forever, so the "just folded from a blur" guard
// below is permanently false, which is fine: there is no blur-fold left for
// a tray click to be mistaken for.
let lastBlurFold = 0;

const toggleFromTray = () => {
  if (shown) return collapseToTray();
  if (Date.now() - lastBlurFold < 400) return;
  expandFromTray();
};

// Windows gives every tray icon the same small slot, so the logo is cropped
// to the lion's face to fill as much of the
// slot as it can, and handed over at 32px so high-DPI screens get it sharp.
function trayImage() {
  const logo = nativeImage.createFromPath(path.join(__dirname, "..", "assets", "logo.png"));
  const { width, height } = logo.getSize();
  // Zoomed in on the lion's face (a 170px square of the 256px logo; the horn
  // tip and outer mane fall outside) so it reads big in the small slot.
  const s = width / 256;
  const side = Math.round(170 * s);
  const x = Math.max(0, Math.min(Math.round(24 * s), width - side));
  const y = Math.max(0, Math.min(Math.round(58 * s), height - side));
  const small = logo.crop({ x, y, width: side, height: side }).resize({ width: 32, height: 32, quality: "best" });
  // The thin lines wash out at this size: in the logo's own color, with its
  // faint edge pixels made solid so they stand out on the taskbar.
  const px = small.toBitmap(); // BGRA, premultiplied
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a <= 40) continue;
    const na = Math.min(255, Math.round(a * 1.6));
    for (let c = 0; c < 3; c++) px[i + c] = Math.min(na, Math.round((px[i + c] * na) / a));
    px[i + 3] = na;
  }
  return nativeImage.createFromBitmap(px, { width: 32, height: 32 });
}

// ---------------------------------------------------------------------------
// The notification above the tray icon: a small tooltip-style card that says
// an action is done, then fades. Shown only while the bot's window is folded
// away (open, the window says so itself). Clicking it opens the bot.
// ---------------------------------------------------------------------------

let notice = null;
let noticeTimer = null;
const NOTICE_MS = 5000;
const NOTICE_W = 400, NOTICE_H = 130;

// Animated after the notifications-toasts guidance: it rises out of the icon
// with a slight overshoot and lands with a small squash (enter 300ms), the
// tick draws itself once the card has landed (follow-through), a progress bar
// shows the time left (scaleX, not width), hovering holds it, and before it
// goes it dips to 95% for 100ms (anticipation), then drops back toward the
// icon with an ease-in (exit 200ms). The page runs its own timing and tells
// the main process when it is gone.
const noticeHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;font:16px/1.35 "Segoe UI",sans-serif;overflow:hidden;user-select:none;cursor:pointer}
.card{position:absolute;inset:16px 14px 22px 14px;background:#1f2430;color:#fff;border-radius:10px;
  box-shadow:0 4px 14px rgba(0,0,0,.35);padding:14px 16px 16px;box-sizing:border-box;display:flex;gap:12px;align-items:flex-start;
  opacity:0;transform-origin:var(--tip,50%) 100%}
body.below .card{inset:22px 14px 14px 14px;transform-origin:var(--tip,50%) 0}
.card:after{content:"";position:absolute;bottom:-7px;left:calc(var(--tip,50%) - 10px);margin-left:-7px;border:7px solid transparent;border-bottom:0;border-top-color:#1f2430}
body.below .card:after{bottom:auto;top:-7px;border-top:0;border-bottom:7px solid #1f2430;border-left-color:transparent;border-right-color:transparent}
.card.enter{animation:enter 300ms cubic-bezier(.34,1.56,.64,1) forwards}
.card.shown{opacity:1}
.card.dip{opacity:1;transform:scale(.95);transition:transform 100ms ease-out}
.card.exit{animation:exit 200ms ease-in forwards}
@keyframes enter{0%{opacity:0;transform:translateY(var(--from)) scale(.9)}
  70%{opacity:1;transform:translateY(0) scale(1.02,.97)}
  100%{opacity:1;transform:none}}
@keyframes exit{from{opacity:1;transform:scale(.95)}to{opacity:0;transform:translateY(var(--from)) scale(.85)}}
.tick{flex:none;width:26px;height:26px;border-radius:50%;background:#2fb67c;margin-top:1px;transform:scale(0)}
.card.enter .tick,.card.shown .tick,.card.dip .tick{animation:pop 200ms 180ms cubic-bezier(.34,1.56,.64,1) forwards}
.tick path{fill:none;stroke:#fff;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:14;stroke-dashoffset:14}
.card.enter .tick path,.card.shown .tick path,.card.dip .tick path{animation:draw 300ms 300ms ease-out forwards}
@keyframes pop{to{transform:scale(1)}}
@keyframes draw{to{stroke-dashoffset:0}}
.t{font-weight:600;font-size:14px;opacity:.75;margin-bottom:3px}
.m{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bar{position:absolute;left:10px;right:10px;bottom:6px;height:3px;border-radius:3px;background:#2fb67c;opacity:.8;transform-origin:left;transform:scaleX(1)}
.card.paused .bar{animation-play-state:paused!important}
</style></head><body><div class="card" id="c"><svg class="tick" viewBox="0 0 20 20"><path d="M5.5 10.5l3 3 6-6.5"/></svg>
<div><div class="t">Bid Bot</div><div class="m" id="m"></div></div><div class="bar" id="b"></div></div>
<script>
const { ipcRenderer } = require("electron");
const c = document.getElementById("c"), bar = document.getElementById("b");
let left = 0, started = 0, timer = null, leaving = false;
const set = (cls) => { c.className = "card " + cls; };
function arm(ms) { clearTimeout(timer); started = Date.now(); left = ms; timer = setTimeout(leave, ms); }
function leave() {
  if (leaving) return; leaving = true; clearTimeout(timer);
  set("dip");
  setTimeout(() => { set("exit"); setTimeout(() => ipcRenderer.send("notice:gone"), 200); }, 100);
}
ipcRenderer.on("notice", (_e, { text, tip, below, ms }) => {
  leaving = false;
  document.getElementById("m").textContent = text;
  document.body.classList.toggle("below", !!below);
  c.style.setProperty("--tip", tip + "px");
  c.style.setProperty("--from", below ? "-24px" : "24px");
  set(""); void c.offsetWidth; set("enter");
  setTimeout(() => { if (!leaving) set("shown"); }, 320);
  bar.style.animation = "none"; void bar.offsetWidth;
  bar.style.animation = "bar " + ms + "ms linear 300ms forwards";
  arm(ms + 300);
});
ipcRenderer.on("notice:hide", leave);
c.addEventListener("mouseenter", () => { if (leaving) return; clearTimeout(timer); left -= Date.now() - started; c.classList.add("paused"); });
c.addEventListener("mouseleave", () => { if (leaving) return; c.classList.remove("paused"); arm(Math.max(600, left)); });
document.addEventListener("click", () => ipcRenderer.send("notice:click"));
const st = document.createElement("style"); st.textContent = "@keyframes bar{to{transform:scaleX(0)}}"; document.head.appendChild(st);
</script></body></html>`;

function ensureNotice() {
  if (notice && !notice.isDestroyed()) return notice;
  notice = new BrowserWindow({
    width: NOTICE_W, height: NOTICE_H, show: false, frame: false, transparent: true,
    resizable: false, movable: false, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
  });
  notice.setAlwaysOnTop(true, "screen-saver");
  notice.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(noticeHtml));
  notice.on("closed", () => (notice = null));
  return notice;
}

ipcMain.on("notice:click", () => {
  hideNotice();
  if (!shown) expandFromTray();
});

// The card plays its own exit and says when it is gone; the timer is only
// a fallback in case it never does.
ipcMain.on("notice:gone", () => {
  clearTimeout(noticeTimer);
  notice?.hide();
});

function hideNotice() {
  if (!notice || notice.isDestroyed() || !notice.isVisible()) return;
  notice.webContents.send("notice:hide");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => notice?.hide(), 600);
}

// Places the card just off the tray icon on the taskbar's side, its arrow
// pointing at the icon.
function showNotice(text) {
  if (!text || shown || !tray) return;
  const n = ensureNotice();
  const iconB = tray.getBounds();
  const point = iconB.width ? { x: iconB.x + iconB.width / 2, y: iconB.y + iconB.height / 2 } : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const wa = display.workArea;
  const below = wa.y > display.bounds.y; // taskbar along the top
  const x = Math.max(wa.x, Math.min(Math.round(point.x - NOTICE_W / 2), wa.x + wa.width - NOTICE_W));
  const y = below ? wa.y : wa.y + wa.height - NOTICE_H;
  const tip = Math.max(20, Math.min(Math.round(point.x - x), NOTICE_W - 20));
  const send = () => {
    n.setBounds({ x, y, width: NOTICE_W, height: NOTICE_H });
    n.showInactive();
    clearTimeout(noticeTimer);
    n.webContents.send("notice", { text, tip, below, ms: NOTICE_MS });
  };
  if (n.webContents.isLoading()) n.webContents.once("did-finish-load", send);
  else send();
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip("Valiant Sisu Bid Bot");
  keepTrayIconOnTaskbar();
  tray.on("click", toggleFromTray);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show / Hide", click: toggleFromTray },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } }
  ]));
}

// Windows 11 puts a new tray icon in the "^" overflow. Explorer records each
// app's icon under HKCU\Control Panel\NotifyIconSettings, keyed by an id it
// picks, with the exe's path; IsPromoted=1 on that entry is what Settings >
// Personalization > Taskbar > "Other system tray icons" sets to keep the icon
// on the taskbar. This sets it for the app's own entry (Explorer writes the
// entry a moment after the icon first appears, so it looks a few times).
// Explorer reads the flag when it starts; while it is running only that
// Settings switch, or dragging the icon out of "^", moves the icon.
// Best-effort: on failure the icon stays where Windows put it.
function keepTrayIconOnTaskbar(triesLeft = 5) {
  if (process.platform !== "win32") return;
  const exe = process.execPath.replace(/'/g, "''");
  const ps = [
    "$n=0",
    "Get-ChildItem 'HKCU:\\Control Panel\\NotifyIconSettings' -EA 0 | % {",
    "  $p = Get-ItemProperty $_.PSPath",
    `  if ($p.ExecutablePath -eq '${exe}') { $n++; if ($p.IsPromoted -ne 1) { Set-ItemProperty $_.PSPath IsPromoted 1 -Type DWord } }`,
    "}",
    "exit ([int]($n -eq 0))"
  ].join("\n");
  execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true }, (err) => {
    if (err && triesLeft > 1) setTimeout(() => keepTrayIconOnTaskbar(triesLeft - 1), 3000);
    else if (err) console.error("[tray] could not keep the icon on the taskbar");
  });
}

const sendToWindow = (channel, ...args) => {
  if (!win || win.isDestroyed()) return false;
  win.webContents.send(channel, ...args);
  return true;
};

function pushStatus(id) {
  const eng = engines.get(id);
  if (!eng) return;
  const status = eng.browser.status();
  // Every connected profile's own status, for a multi-profile status/log
  // view; harmless to a renderer that has not been updated to read it.
  sendToWindow("app:profileStatus", { profileId: id, ...status });
  // The bar's single status line still only ever shows the picked profile.
  if (id === primaryEngineKey()) {
    sendToWindow("app:status", { ...status, note: importNote, choice: currentChoice()?.id ?? null, alwaysOnTop: settings.alwaysOnTop !== false });
  }
}

let importNote = null; // kept for the renderer's existing status shape; nothing sets it anymore

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------

app.on("second-instance", () => {
  if (!win) return;
  if (!shown) expandFromTray();
  else win.focus();
});

app.whenReady().then(async () => {
  // This app never needs the camera or microphone — deny any such request
  // outright instead of leaving Electron's default (which can silently grant).
  const { session } = require("electron");
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission !== "media" && permission !== "camera" && permission !== "microphone");
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return permission !== "media" && permission !== "camera" && permission !== "microphone";
  });

  // app://ext/<path> is a file of the extension folder, and nothing outside it.
  protocol.handle("app", (request) => {
    const url = new URL(request.url);
    const file = path.resolve(EXTENSION_DIR, decodeURIComponent(url.pathname).replace(/^\/+/, ""));
    if (url.host !== "ext" || !file.startsWith(path.resolve(EXTENSION_DIR) + path.sep)) {
      return new Response("not found", { status: 404 });
    }
    return net.fetch(pathToFileURL(file).href);
  });

  ensureEngine(primaryEngineKey());

  async function connectChosen() {
    return connectProfile(primaryEngineKey());
  }

  // Connects one profile's engine, by id — the one picked in the bar
  // (connectChosen, above) or, for a second/third profile connected
  // alongside it, whichever id connect-profile was given. Independent of
  // whatever else is connected: creating the engine (ensureEngine) gives it
  // its own ServerExtLink, so one profile connecting, failing, or later
  // crashing never touches another.
  async function connectProfile(id) {
    const eng = ensureEngine(id);
    // Already connected or connecting — e.g. the bar just picked a profile
    // the multi-profile panel already has running, or vice versa. Reuse it
    // rather than opening a second, redundant connection to the same
    // profile.
    if (eng.browser.state === "connected" || eng.browser.state === "connecting") {
      // Nothing to (re)connect, but the bar/panel still need telling — this
      // engine's own browser only ever emits "status" from inside
      // connect()/disconnect(), neither of which this fast path calls, so
      // without this the renderer is left showing whatever it rendered
      // right before this call (typically "connecting", from the circle
      // click that led here) forever: nothing else was ever going to update
      // it. This is exactly the case of picking a profile that was already
      // connected before — the common case for any profile picked more than
      // once in a session, including the one restored at startup.
      pushStatus(id);
      return eng.browser.status();
    }
    const { choice, profile } = resolveProfile(id);
    if (!choice) throw new Error("that profile is no longer offered");
    // Not awaited — see the identical note in app:chooseProfile: this is a
    // storage round trip to the profile actually being connected right now,
    // so it is exactly the one most likely to still be mid-reconnect (the
    // retry loop just below exists for that same reason), and waiting on it
    // here would add that same delay to every single connect, not just a
    // rare slow one.
    if (id === primaryEngineKey()) syncLinkedProfile().catch(() => {});
    // This profile's connection can be mid-reconnect for a moment even while
    // the Browser Profile panel still shows it "connected" (that reads the
    // roster a beat earlier/later than this exact instant) — give it a few
    // retries before actually giving up.
    const until = Date.now() + 5000;
    let status;
    for (;;) {
      try {
        status = await eng.browser.connect();
        break;
      } catch (err) {
        if (Date.now() >= until) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    saveSettings({ activeProfiles: [...new Set([...(settings.activeProfiles || []), id])] });
    return status;
  }

  // No profile — linked, paired, or otherwise — connects itself. The app
  // never opens a connection except as the direct result of a user action
  // (a bar pick, Start, or Select in the paired-profiles panel): launching
  // the app, a profile opening, or a profile linking are none of them a
  // reason to connect on their own. A profile paired with the backend shows
  // ready in the bar the instant it's reachable there — but it only starts
  // driving anything once the user actually picks it, same as any other
  // profile.
  scanRunning(); // just refreshes the Octo-name match list, nothing more

  async function disconnectProfile(id) {
    const eng = engines.get(id);
    if (!eng) return { state: "disconnected" };
    // Whatever a run had in flight stops first, so it does not reconnect —
    // the extension's own run (fromPanel STOP, which also covers its own
    // OpenAI/ChatGPT-tab call).
    await eng.api.fromPanel({ type: "STOP" }).catch(() => {});
    await eng.browser.disconnect();
    saveSettings({ activeProfiles: (settings.activeProfiles || []).filter((x) => x !== id) });
    return eng.browser.status();
  }

  // The bid profile linked to the browser profile being worked in, told to
  // the extension's code, which then uses it alone for the whole run.
  // settings.profileLinks: "<browser id>\u0001<profile folder>" -> bid profile id.
  async function syncLinkedProfile() {
    const c = currentChoice();
    const key = c?.mode === "attach" && c.profile ? `${c.id}\u0001${c.profile.dir}` : null;
    // A profile's storage.set is a round trip over its own connection — if
    // that profile isn't live right this instant (its MV3 service worker
    // momentarily asleep, say), it rejects immediately. This sync is a
    // nice-to-have, not something picking/connecting/disconnecting a
    // profile should ever be blocked or broken by: every caller of this
    // function awaits it unguarded, so one profile's storage hiccup must
    // never take down the whole app:chooseProfile/app:choose/connectProfile
    // call it's part of.
    try {
      await currentEngine().api.chrome.storage.local.set({ linkedBidProfile: (key && settings.profileLinks?.[key]) ?? null });
    } catch (err) {
      console.warn("[syncLinkedProfile]", err?.message || err);
    }
  }

  const pushChoices = () => sendToWindow("app:choices", { choices: browserChoices(), choice: currentChoice()?.id ?? null });
  pushChoicesIfReady = pushChoices;

  // Coming back to the window finds what Octo Browser has open now.
  const rescan = () => scanRunning().then(pushChoices);

  // --- the panel's chrome.runtime / chrome.tabs / chrome.scripting ---------
  // Always the profile picked in the bar — a second profile connected via
  // connect-profile runs its own background.js (its own run of Auto/Manual)
  // but has no panel of its own yet, so the one window still only ever
  // drives the picked profile this way.
  // A profile just picked in the bar can still be mid-handshake for a
  // moment (app:chooseProfile resolves before the extension's own "connect"
  // settles) — without this, the panel's very first GET_STATE on open hit
  // that gap and showed a raw "not connected yet" straight through, even
  // though the same profile would answer fine a few hundred ms later. Give
  // it a short grace window to come up before giving up.
  ipcMain.handle("rt:send", async (_e, message) => {
    const eng = currentEngine();
    if (eng.browser.state !== "connected" && isExtChoiceId(parseProfileKey(eng.id).choiceId)) {
      const until = Date.now() + 3000;
      while (Date.now() < until && eng.browser.state !== "connected") {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // A connection test goes panel -> extension -> back to this app, whose
    // own test waits for the real answer rather than a fixed cutoff (see
    // bid-profiles.js's TEST_TIMEOUT_MS) — this just needs to outlast that
    // with margin, not impose a shorter limit of its own.
    const slow =
      message?.type === "TEST_CONNECTION" ||
      message?.type === "LIST_MODELS" ||
      message?.type === "PREFLIGHT" ||
      message?.type === "START" ||
      // Manual's own Generate: a real ChatGPT call, end to end, blocking on
      // the one request that started it — easily past 15s, same reasoning
      // as TEST_CONNECTION above.
      message?.type === "GENERATE_MANUAL";
    return eng.api.fromPanel(message, slow ? { timeoutMs: 11 * 60 * 1000 } : undefined);
  });
  // GET_PROFILES (and anything else that only reads shared, profile-agnostic
  // state off the collector) doesn't need to go through whichever profile
  // happens to be picked in the bar — that one may never have been opened
  // yet, or may still be waking its service worker back up. Any
  // currently-connected profile can answer it just as well, with a couple
  // of quick retries for that same wake-up gap.
  async function sendToAnyProfile(message) {
    const candidates = [];
    if (currentEngine().browser.state === "connected") candidates.push(currentEngine());
    for (const installId of serverRosterLive.keys()) {
      // Every other place this key is built includes the PROFILE_SEP+dir
      // suffix (see primaryEngineKey/resolveProfile) — missing it here meant
      // this always created a brand-new, never-reused engine for a key no
      // other code path ever looks up again, on every single call, instead
      // of reusing whatever engine (if any) the bar had already connected
      // for that profile.
      const eng = ensureEngine(`extsrv:${installId}${PROFILE_SEP}${installId}`);
      if (eng.browser.state === "connected" && !candidates.includes(eng)) candidates.push(eng);
    }
    if (!candidates.includes(currentEngine())) candidates.push(currentEngine());
    const tried = new Set();
    let lastErr = null;
    for (const eng of candidates) {
      if (tried.has(eng)) continue;
      tried.add(eng);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // Short, not the 15s default: a profile can look "connected" for a
          // little while after its real connection actually drops, so with
          // several profiles paired, trying each one at the full default in
          // turn could tie this up for minutes before ever reaching one
          // that's genuinely still there. This is asking several candidates
          // on purpose; let a truly dead one fail fast rather than hold up
          // every other one behind it.
          return await eng.api.fromPanel(message, { timeoutMs: 3000 });
        } catch (err) {
          lastErr = err;
        }
      }
    }
    throw lastErr || new Error("no connected profile to ask");
  }
  ipcMain.handle("rt:sendAny", (_e, message) => sendToAnyProfile(message));
  // GET_PROFILES answered straight from the collector, with no browser
  // involved at all — bidProfiles.listProfiles() is a plain Node fetch, and
  // the profile list itself is exactly as profile-agnostic as rt:sendAny's
  // own comment already says. Custom resume styles still live in whichever
  // browser profile's own storage added them, so those are still asked for
  // over sendToAnyProfile — but best-effort: with nothing reachable, the
  // Country/Role list this answers populates anyway, just with no custom
  // styles offered until a profile is.
  ipcMain.handle("app:getProfiles", async () => {
    const list = await bidProfiles.listProfiles({ serverUrl: settings.serverUrl, adminKey: serverAdminKey() });
    if (!list.ok) return list;
    let styles = {};
    try {
      // sendToAnyProfile's own retry loop, across every paired profile, can
      // still add up to a long wait when none of them are actually live
      // (each one still gets its fair 3s×2 try) — fine for an action that
      // needs a real browser, but this whole call's own point is to answer
      // instantly without one, so custom styles are worth a few seconds at
      // most, not whatever the full loop would otherwise take.
      const withStyles = await Promise.race([
        sendToAnyProfile({ type: "GET_PROFILES" }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("no live profile answered in time")), 4000))
      ]);
      styles = withStyles?.styles || {};
    } catch {
      /* no live profile to ask for custom styles — the list stands without them */
    }
    return { ...list, styles };
  });
  ipcMain.handle("tabs:query", (_e, info) => currentEngine().api.chrome.tabs.query(info));
  ipcMain.handle("tabs:create", (_e, props) => currentEngine().api.chrome.tabs.create(props));
  ipcMain.handle("scripting:exec", (_e, details) => currentEngine().api.chrome.scripting.executeScript(details));

  // --- the browser bar ------------------------------------------------------
  // app:state is asked exactly once, right as the panel loads (see preload.js)
  // — so this doubles as the one place the startup splash's progress comes
  // from: each step here is a real, already-stored load (an Octo Browser
  // scan, the collector's bid profiles, a browser-profile link, Octo's
  // folders) rather than anything a splash step could get stuck forever
  // waiting on a person to type in (an API key, say) — none of those are
  // asked for here.
  const STARTUP_STEPS = 5;
  const sendStartupProgress = (step, label) => win?.webContents.send("app:loadProgress", { step, total: STARTUP_STEPS, label });

  // A profile picked in the bar can still be mid-handshake right after
  // launch, or right after being picked (see the identical wait in rt:send,
  // above) — give it a bounded window so the splash's own "ready" means
  // actually connected, not "about to be". onStuck, when given, is called
  // every tick once waiting is taking a while — the profile-switch gate
  // uses it to keep its splash on screen with an alert rather than silently
  // timing out.
  async function waitForExtensionConnection(timeoutMs = 8000, onStuck) {
    if (!isExtChoiceId(parseProfileKey(currentEngine().id).choiceId)) return true;
    const until = Date.now() + timeoutMs;
    const stuckAfter = Date.now() + 2500;
    while (Date.now() < until && currentEngine().browser.state !== "connected") {
      if (onStuck && Date.now() > stuckAfter) onStuck();
      await new Promise((r) => setTimeout(r, 300));
    }
    return currentEngine().browser.state === "connected";
  }

  // Testing a profile's own ChatGPT key on startup used to live here — the
  // key is server-owned now (see the bot app's ChatGPT & extensions
  // settings), not read from any profile's own storage, so there is nothing
  // local left for this to test.
  // What "ready to run" means: the three things a person sets up in the
  // bar's own icons (User Settings, ChatGPT Settings, the link to a bid
  // profile), read from wherever each already lives rather than asked for
  // fresh here — the picked profile's own storage, or the app's own
  // settings. Octo Browser isn't included: it's only needed by someone who
  // picks Octo as their browser, not by every profile.
  async function computeSettingsReadiness() {
    const eng = currentEngine();
    let profile = {};
    if (eng.browser.state === "connected") {
      try {
        ({ profile = {} } = await eng.api.chrome.storage.local.get("profile"));
      } catch {
        /* nothing read — reported as incomplete below, same as if it were empty */
      }
    }
    const country = String(profile.country || "").trim();
    const role = String(profile.role || "").trim();
    const userOk = !!(country && role);
    const linked = !!settings.profileLinks?.[eng.id];
    const extOk = eng.browser.state === "connected";
    return [
      {
        key: "extension",
        label: "Browser extension",
        ok: extOk,
        detail: extOk ? "Connected" : "Not connected yet — pick this profile again, or Connect in the bar"
      },
      {
        key: "user",
        label: "User Settings",
        ok: userOk,
        detail: userOk ? `${country} · ${role}` : "Country and role aren't set yet"
      },
      // ChatGPT readiness used to be its own check here, read from the
      // picked profile's own local storage — removed along with the
      // extension's old per-install ChatGPT Settings panel that set those
      // fields; the key is server-owned now (see the bot app's own ChatGPT
      // & extensions settings) and isn't something this profile's storage
      // can answer for.
      {
        key: "link",
        label: "Browser profile link",
        ok: linked,
        detail: linked ? "Linked to a bid profile" : "This browser profile isn't linked to a bid profile yet"
      }
    ];
  }
  // The one place the panel's Octo Settings button should ever have to show
  // a spinner is the first time it is ever opened, before this has run even
  // once — every other open reads whatever this last pushed, live, so
  // opening the panel is never itself the thing waiting on a network call.
  async function refreshOctoFoldersAndPush() {
    const octo = await refreshOctoFolders();
    win?.webContents.send("app:octoState", octo);
    return octo;
  }
  ipcMain.handle("app:state", async () => {
    await scanRunning();
    sendStartupProgress(1, "Checking Octo Browser profiles…");
    await bidProfiles.listProfiles({ serverUrl: settings.serverUrl, adminKey: serverAdminKey() }).catch(() => {});
    sendStartupProgress(2, "Loading bid profiles…");
    await syncLinkedProfile();
    sendStartupProgress(3, "Linking browser profiles…");
    await refreshOctoFoldersAndPush().then(pushChoices);
    sendStartupProgress(4, "Checking Octo Browser folders…");
    await waitForExtensionConnection();
    sendStartupProgress(5, "Connecting to the browser extension…");
    const readinessItems = await computeSettingsReadiness();
    win?.webContents.send("app:readiness", { items: readinessItems, ready: readinessItems.every((i) => i.ok) });
    return {
      note: importNote,
      choices: browserChoices(),
      choice: currentChoice()?.id ?? null,
      alwaysOnTop: settings.alwaysOnTop !== false,
      ...currentEngine().browser.status()
    };
  });

  // The same gate app:state runs at launch (connect, then one automated
  // ChatGPT test, then the same settings checklist), run again for whichever
  // profile the bar just picked (see preload.js's pick()). Its own progress
  // channel is a separate pair (app:profileLoadProgress/app:profileReadiness)
  // so this never collides with a startup splash that might still be
  // finishing.
  const PROFILE_CHECK_STEPS = 1;
  ipcMain.handle("app:checkProfileReadiness", async () => {
    const send = (step, label, stuck) =>
      win?.webContents.send("app:profileLoadProgress", { step, total: PROFILE_CHECK_STEPS, label, stuck });
    send(0, "Connecting to the browser extension…");
    await waitForExtensionConnection(45000, () =>
      send(0, "Still waiting for the browser extension to connect…", true)
    );
    send(1, "Ready.");
    const items = await computeSettingsReadiness();
    win?.webContents.send("app:profileReadiness", { items, ready: items.every((i) => i.ok) });
  });

  // The browser, as the panel's checks before a run see it: connected, or
  // not paired at all — or what is in the way.
  ipcMain.handle("app:checkBrowser", async () => {
    const label = "Browser";
    const c = currentChoice();
    if (!c) return { key: "browser", label, state: "fail", detail: "no extension paired with the server yet — see the Server settings" };
    if (c.octo && currentEngine().browser.state !== "connected") {
      return { key: "browser", label, state: "fail", detail: "Octo Browser works in Manual, with Catch Job — connect its extension first" };
    }
    const s = currentEngine().browser.status();
    if (s.state === "connected") return { key: "browser", label, state: "ok", detail: `connected through the backend server · ${c.profile?.name || c.id}` };
    if (s.state === "connecting") return { key: "browser", label, state: "ok", detail: "connecting…" };
    return { key: "browser", label, state: "fail", detail: "not connected — pair this profile's extension with the server, then pick it in the bar" };
  });
  ipcMain.handle("app:catchJob", async () => {
    const browser = currentEngine().browser;
    const s = browser.status();
    if (s.state !== "connected" || !s.octo) return { ok: false, error: "Connect to an Octo Browser profile first." };
    try {
      return { ok: true, job: await browser.catchJob() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle("app:scan", async () => {
    await scanRunning();
    return { choices: browserChoices(), choice: currentChoice()?.id ?? null };
  });

  // What every paired profile is doing right now, for the Browser Profile
  // rows — asked of each extension, with the newest records beside it so a
  // job that is already filed is never shown as still going (run-state.js).
  // A profile that does not answer is left out: its row goes by what it last
  // heard, and says so once that is old.
  let recentRecords = { at: 0, records: [] };
  async function loadRecentRecords() {
    const url = String(settings.serverUrl || "").trim().replace(/\/+$/, "");
    if (!url || Date.now() - recentRecords.at < 30000) return recentRecords.records;
    try {
      const res = await fetch(`${url}/api/records?limit=300`, { headers: serverHeaders(), signal: AbortSignal.timeout(8000) });
      const data = await res.json();
      if (res.ok && Array.isArray(data?.records)) {
        const records = data.records.map(({ id, user_id, company, job_title, status, created_at }) => ({ id, user_id, company, job_title, status, created_at }));
        recentRecords = { at: Date.now(), records };
      }
    } catch {
      /* the last list stands until the server answers again */
    }
    return recentRecords.records;
  }
  const extEngineOf = (installId) => ensureEngine(`extsrv:${installId}${PROFILE_SEP}${installId}`);
  ipcMain.handle("app:runStates", async () => {
    const states = {};
    const [records] = await Promise.all([
      loadRecentRecords(),
      ...[...serverRosterLive.keys()].map(async (installId) => {
        const eng = extEngineOf(installId);
        const reply = await eng.api
          .fromPanel({ type: "GET_RUN_STATE" }, { timeoutMs: 5000, signal: AbortSignal.timeout(7000) })
          .catch(() => null);
        if (reply?.ok && reply.status) states[eng.id] = reply.status;
      })
    ]);
    return { states, records };
  });
  ipcMain.handle("app:runAction", async (_e, key, action, id) => {
    const type = { skip: "SKIP_JOB", retry: "RETRY_JOB" }[action];
    const eng = engines.get(key);
    if (!type || !eng) return { ok: false, error: "that profile is not connected" };
    try {
      return (await eng.api.fromPanel({ type, id }, { timeoutMs: 10000 })) || { ok: false, error: "no answer" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle("app:links", () => settings.profileLinks || {});
  ipcMain.handle("app:octoRefresh", () => refreshOctoFoldersAndPush());
  // Saved only: Load profiles reads the list with what is saved. A blank
  // token removes the one saved.
  ipcMain.handle("app:saveOcto", async (_e, { token, folders }) => {
    if (token && !safeStorage.isEncryptionAvailable()) return { ok: false, error: "Windows could not protect the token, so it was not saved" };
    saveSettings({ octoToken: token ? safeStorage.encryptString(token).toString("base64") : "", octoFolders: folders });
    return { ok: true, token: octoToken(), folders: settings.octoFolders };
  });
  // The backend server's own URL/admin key -- what pollServerRoster() and
  // createServerExtEngineInstance use to reach and control any extsrv:
  // profile. Saved only; read back with the key never decrypted to the
  // renderer, same shape as app:saveOcto/octoToken above.
  ipcMain.handle("app:getServer", () => ({
    serverUrl: settings.serverUrl || "",
    adminKeySet: Boolean(settings.serverAdminKey),
    error: serverRosterError
  }));
  ipcMain.handle("app:saveServer", async (_e, { serverUrl, adminKey }) => {
    if (adminKey && !safeStorage.isEncryptionAvailable()) return { ok: false, error: "Windows could not protect the key, so it was not saved" };
    const patch = { serverUrl: String(serverUrl || "").trim() };
    // A blank field means "leave the saved key alone" (the popover's own
    // placeholder promises this) — adminKey is `undefined` for that case,
    // never an empty string, so there is no way left to clear a saved key
    // from here by mistake. That used to be exactly how one went missing:
    // reopening the popover and saving again with nothing retyped wiped it
    // to "" every time.
    if (adminKey) patch.serverAdminKey = safeStorage.encryptString(adminKey).toString("base64");
    saveSettings(patch);
    await pollServerRoster().catch(() => {});
    return { ok: true, serverUrl: settings.serverUrl || "", adminKeySet: Boolean(settings.serverAdminKey), error: serverRosterError };
  });

  // The ChatGPT key/model/method and the connector token used to have their
  // own panel on the frontend dashboard — moved here instead, since every
  // other piece of "which server, which key" already lives in this app's own
  // Server settings, and the dashboard is meant for bid-profile data, not
  // server admin. These just proxy the same backend admin endpoints the old
  // dashboard panel called, over the same serverUrl/serverAdminKey this
  // app's Server popover already manages.
  async function serverAdminFetch(path, { method = "GET", body } = {}) {
    const url = String(settings.serverUrl || "").trim().replace(/\/+$/, "");
    if (!url) return { ok: false, error: "set the backend URL first, under Server settings" };
    try {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...serverHeaders() },
        body: body ? JSON.stringify(body) : undefined
      });
      const data = await res.json().catch(() => ({}));
      if (!data?.ok) {
        return { ok: false, error: res.status === 401 ? "the admin key does not match the server" : data?.error || `HTTP ${res.status}` };
      }
      return data;
    } catch (err) {
      return { ok: false, error: `could not reach ${url} — ${err?.message || err}` };
    }
  }

  ipcMain.handle("app:getAiSettings", () => serverAdminFetch("/api/admin/ai-settings"));
  ipcMain.handle("app:saveAiSettings", (_e, patch) => serverAdminFetch("/api/admin/ai-settings", { method: "PATCH", body: patch }));
  ipcMain.handle("app:testAiSettings", (_e, body) => serverAdminFetch("/api/admin/ai-settings/test", { method: "POST", body: body || {} }));
  ipcMain.handle("app:revealAiApiKey", () => serverAdminFetch("/api/admin/ai-settings/reveal"));
  ipcMain.handle("app:listChatGptModels", () => serverAdminFetch("/api/admin/ai-settings/chatgpt-models"));
  ipcMain.handle("app:listOpenAiModels", (_e, body) => serverAdminFetch("/api/admin/ai-settings/openai-models", { method: "POST", body: body || {} }));
  // Same on-demand reveal as Octo's token field (app:saveOcto already
  // returns its real token every time) — the Server admin key just never
  // had an equivalent, so its own field could only ever show the saved-dots
  // placeholder.
  ipcMain.handle("app:revealServerAdminKey", () => ({ ok: true, adminKey: serverAdminKey() }));
  ipcMain.handle("app:getExtToken", () => serverAdminFetch("/api/admin/ext-token"));
  ipcMain.handle("app:rotateExtToken", () => serverAdminFetch("/api/admin/ext-token/rotate", { method: "POST" }));

  ipcMain.handle("app:saveLinks", async (_e, links) => {
    saveSettings({ profileLinks: links || {} });
    await syncLinkedProfile();
    return settings.profileLinks;
  });

  ipcMain.handle("app:choose", async (_e, id) => {
    saveSettings({ browserId: id });
    await syncLinkedProfile();
    pushStatus(id);
    return currentChoice();
  });

  // One profile — the only one the bar's own flow works in. Every profile's
  // own connection is entirely independent of whatever else the bar
  // currently has — picking one never conflicts with anything else already
  // connected, so there is no "disconnect first" guard here.
  ipcMain.handle("app:chooseProfile", async (_e, id, dir) => {
    const prevKey = primaryEngineKey();
    const prevEngine = prevKey ? engines.get(prevKey) : null;

    // Already connected as its own engine — the multi-profile panel's own
    // row, or a previous bar pick that moved there. Becoming the bar's pick
    // just points the bar at that already-running engine; nothing to
    // disconnect or reconnect.
    const targetKey = dir ? `${id}${PROFILE_SEP}${dir}` : id;

    // Moving the bar off a profile fully cancels whatever it had in flight —
    // picking a different one is "I'm done here for now", not "keep that
    // running in the background too" (several profiles running at once is
    // still possible, but only through connect-profile/the multi-profile
    // panel, never as a side effect of the single bar pick moving on). Not
    // awaited: the switch itself must happen right away, not wait on however
    // long the old profile takes to wind down (a batch mid-flight, a slow
    // page) — its STOP, and whatever cleanup that triggers, finishes on its
    // own in the background while the new profile is already live.
    if (prevEngine && prevKey !== targetKey) {
      prevEngine.api.fromPanel({ type: "STOP" }).catch(() => {});
    }

    saveSettings({ browserId: id, profiles: { ...(settings.profiles || {}), [id]: dir } });
    // Not awaited, same reason as the STOP above: syncLinkedProfile's own
    // comment already says this storage write must never block or break a
    // pick — awaiting it here did neither, exactly, but it did make every
    // pick wait out however long that round trip to the (possibly
    // momentarily stale) profile's storage took, which is exactly the "the
    // switch should happen right away" this handler otherwise guarantees.
    syncLinkedProfile().catch(() => {});

    return { ok: true, choices: browserChoices(), choice: currentChoice()?.id ?? null };
  });

  ipcMain.handle("app:connect", async () => {
    try {
      await connectChosen();
      return { ok: true, ...currentEngine().browser.status() };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle("app:disconnect", () => disconnectProfile(primaryEngineKey()));

  // --- multi-profile: connect/disconnect a profile without touching
  // whichever one is picked in the bar, so several can run at once -------
  ipcMain.handle("connect-profile", async (_e, id) => {
    try {
      const status = await connectProfile(id);
      return { ok: true, profileId: id, ...status };
    } catch (err) {
      return { ok: false, profileId: id, error: err?.message || String(err) };
    }
  });
  ipcMain.handle("disconnect-profile", async (_e, id) => ({ ok: true, profileId: id, ...(await disconnectProfile(id)) }));
  ipcMain.handle("list-profiles", () => [...engines.entries()].map(([id, eng]) => ({ id, ...eng.browser.status() })));

  // The panel's own title bar buttons. Only the × (win:close, below) folds
  // the app into the tray -- the minimize button used to do the same thing,
  // which meant the app could disappear from a button that didn't say
  // "close" or carry an × at all. A no-op leaves clicking it visibly do
  // nothing rather than silently collapsing the app from an unexpected button.
  ipcMain.handle("win:minimize", () => false);
  ipcMain.handle("win:toggleMaximize", () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  // The panel's × folds the bot into the tray (see the window's close).
  ipcMain.handle("win:close", () => collapseToTray());
  ipcMain.handle("win:isMaximized", () => !!win?.isMaximized());

  // The panel reports a finished action (see preload.js); it pops up above
  // the tray icon.
  ipcMain.on("app:actionDone", (_e, text) => showNotice(String(text || "").slice(0, 200)));

  ipcMain.handle("app:onTop", (_e, on) => {
    saveSettings({ alwaysOnTop: !!on });
    win?.setAlwaysOnTop(!!on, "screen-saver");
    pushStatus();
    return !!on;
  });

  createWindow();
  createTray();
  ensureNotice(); // loaded now, so the first alert shows without delay
  win.on("focus", rescan);
});

app.on("window-all-closed", () => app.quit());

app.on("before-quit", () => {
  quitting = true;
  tray?.destroy();
  for (const eng of engines.values()) {
    eng.browser.disconnect().catch(() => {});
  }
});
