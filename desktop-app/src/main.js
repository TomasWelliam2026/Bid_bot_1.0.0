// Bid Bot for Windows.
//
// One always-on-top, resizable window, shown from a tray icon, running the extension's own side panel
// page. The extension's background.js runs here in the main process, and
// every browser action it takes goes to Google Chrome through the Chrome
// DevTools MCP server. The bar along the top of the window picks which
// Chrome to drive and connects to it; Start in the panel then works as it
// does in the extension.

const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { execFile } = require("node:child_process");
const { app, BrowserWindow, ipcMain, protocol, net, shell, safeStorage, screen, Tray, Menu, nativeImage } = require("electron");
const { findChromes } = require("./chrome-finder");
const { findRunningBrowsers, openDebugSetting, profileArgs } = require("./running-browsers");
const { importFromExtension: importExt } = require("./extension-import");
const { createEngineInstance, createExtEngineInstance, storageFileFor } = require("./engine");
const { createExtServer } = require("./ext-server");
const bidProfiles = require("./bid-profiles");
const { listOctoProfiles, listFolderProfiles, listAllFolders } = require("./octo-profiles");
const { EXT_ORIGIN } = require("./chrome-api");
const { pinToAllVirtualDesktops } = require("./virtual-desktop");

// The extension sits beside this app in the repo; a packaged build carries a
// copy under resources/extension.
const EXTENSION_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "extension")
  : path.resolve(__dirname, "..", "..", "jobright-monitor");

const DATA_DIR = app.getPath("userData");
const SETTINGS_FILE = path.join(DATA_DIR, "app-settings.json");
const LOG_FILE = path.join(DATA_DIR, "app.log");

// Everything the main process prints — background.js logs every OpenAI
// request, the MCP server its own messages — goes to a file, never to stdout.
// A window app launched from a pipe nobody reads any more would otherwise
// block on its first console.log and freeze.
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
const CUSTOM_ID = "custom";

// Only one copy: a second launch brings the first one forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
installFileLog();

// The panel page is served from app://ext/, a real origin, rather than file://.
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

// The local WebSocket server a real, installed copy of the extension connects
// to from inside whatever browser profile it's running in — one connection
// per profile, self-identified, no CDP/"Allow remote debugging?" involved.
// Its roster is merged into browserChoices() below (extChoices()) alongside
// the CDP-attach choices, so the bar shows both kinds side by side.
const EXT_PORT = 38417;
let pushChoicesIfReady = () => {}; // reassigned once pushChoices() exists, inside app.whenReady
// graceMs well past bridge.js's own worst-case reconnect gap — its keep-alive
// alarm only fires once a minute (chrome.alarms' own floor), so a profile
// whose Manifest V3 service worker Chrome tore down for being idle can take
// close to 60s to reconnect on its own, even though its browser was never
// actually closed. The default (6s) only covered a quick worker restart, so
// a genuinely still-open profile's circle was flickering away and back
// during every ordinary idle-teardown cycle — this keeps it steady through
// that gap, same as before profiles that fell out of the roster started
// disappearing from the bar instead of just showing an error.
const extServer = createExtServer({ port: EXT_PORT, getSettings: () => settings, saveSettings, log: console.log, graceMs: 90000 });
// Remembered so a paired profile's circle never disappears from the bar
// just because its socket happens to be down right now — a Manifest V3
// service worker is Chrome's to kill and restart whenever it judges the
// extension idle (the keep-alive in bridge.js narrows the gap but can't
// close it completely: nothing resurrects a worker whose profile's side
// panel is closed faster than the once-a-minute alarm chrome.alarms
// enforces). extChoices() below shows every name here, live or not — a
// circle's own ready/offline state (not its presence) is all the roster
// should ever still control.
extServer.on("roster", (entries) => {
  const known = { ...(settings.pairedProfiles || {}) };
  for (const e of entries) known[e.installId] = { name: e.name };
  saveSettings({ pairedProfiles: known });
  pushChoicesIfReady();
});

// The browser picker offers two kinds of choice:
//
//   Running now — every browser open on this PC, named by its open profiles,
//     connected to as it is. Possible once its remote debugging is on.
//   Start a new browser — a Chrome the app launches itself, on a profile of
//     its own kept between runs (Chrome does not let a launched-for-debugging
//     browser use the profile you use every day), or a chrome.exe picked by
//     hand.

let running = []; // the last scan of running browsers
let installed = findChromes(); // the Chromes on this PC, refreshed with every scan
let scanning = null;

// One look at the PC: what is running, and what is installed — a running
// chrome.exe counts as installed wherever it was started from. Never
// connects anything by itself — only ever refreshes what browserChoices()
// has to offer.
function scanRunning() {
  if (!scanning) {
    scanning = Promise.all([findRunningBrowsers({ ownDataDir: path.join(DATA_DIR, "chrome-profiles") }), listOctoProfiles()])
      .then(([list, octo]) => {
        running = list;
        octoProfiles = octo;
        installed = findChromes(list.map((r) => r.exe).filter((exe) => /chrome\.exe$/i.test(exe)));
        return list;
      })
      .catch(() => running)
      .finally(() => (scanning = null));
  }
  return scanning;
}

let octoProfiles = []; // running now
let octoReady = null; // the profiles in the folders named; null: none are named

// The one profile picked to work in, per running browser — kept while that
// profile still exists in it.
function chosenProfile(r) {
  const dir = settings.profiles?.[r.id];
  return r.profiles.find((p) => p.dir === dir) || null;
}

function runningChoice(r) {
  const open = r.openProfiles;
  const who = r.ownedByApp ? "Bid Bot's profile" : open.length ? open.join(", ") : "no window open";
  return {
    id: r.id,
    group: "running",
    label: `${r.browser}${r.folder && !r.ownedByApp ? ` (${r.folder})` : ""} · ${who}${r.debug ? "" : " · debugging off"}`,
    detail: `${r.userDataDir}\nProfiles: ${r.profiles.map((p) => `${p.name}${p.open ? " (open)" : ""}`).join(", ")}`,
    mode: "attach",
    browser: r.browser,
    profiles: r.profiles,
    openProfiles: open,
    debug: r.debug,
    profile: chosenProfile(r),
    running: r
  };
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

// An Octo Browser profile. The app connects only to one already open, with its
// remote debugging on (see octo-profiles.js); one in the folders named but not
// running is listed, to be started in Octo Browser.
function octoChoice({ uuid, name, wsEndpoint, closed = false }) {
  const profile = { dir: uuid, name, open: true };
  return {
    id: `octo:${uuid}`,
    group: "running",
    label: `Octo Browser · ${name}`,
    detail: uuid,
    mode: "attach",
    octo: true,
    closed,
    browser: "Octo Browser",
    profiles: [profile],
    openProfiles: [name],
    debug: wsEndpoint ? { wsEndpoint } : null,
    profile
  };
}

function octoChoices() {
  if (octoReady) {
    return octoReady.map((p) => {
      const running = octoProfiles.find((r) => r.uuid === p.uuid);
      return octoChoice(running ? { ...running, name: p.name } : { ...p, closed: true });
    });
  }
  return octoProfiles.map(octoChoice);
}

// One connected extension-mode profile, as a UI "choice" — the same shape
// octoChoice() builds, dir included: there is no OS-profile sub-split for
// one of these (one installId is already exactly one profile), so, exactly
// as octoChoice() uses the Octo profile's uuid for both id and dir, this
// uses installId for both.
function extChoice({ installId, name, online }) {
  const profile = { dir: installId, name, open: true };
  // A connector-paired profile carries no word of which real browser it's
  // running in — unlike a CDP/octoChoice() pick, there is no debug-port
  // handshake to read a browser name off. The best signal available is
  // Octo Browser's own live profile list (already polled for the CDP path):
  // if a currently-open Octo profile has this exact name, this is almost
  // certainly that same profile, now reached through its installed
  // extension instead. Matching a currently-running Octo profile by name is
  // the precise signal, but Octo Browser may not even be open right now —
  // the user's own name for the pairing ("Octo_Sisu") is the fallback, since
  // naming it that way is the one other place this information could come
  // from at all today.
  //
  // This is the SAME `.octo` flag a real Octo/CDP choice carries, on
  // purpose: an Octo profile reached through its own installed extension
  // still has Octo Browser's own limits (no Auto, Catch Job only) — the
  // choice of transport (CDP vs extension) doesn't change what Octo itself
  // can do. Every other read of `.octo` below is CDP-connect-specific
  // (enableDebug's wsEndpoint wait) and is unreachable for an ext choice
  // regardless (ext choices always have `.debug` already true), so this is
  // safe to share rather than needing its own separate flag.
  const octo = octoProfiles.some((p) => normalizedName(p.name) === normalizedName(name)) || /octo/i.test(name);
  return {
    id: `ext:${installId}`,
    group: "running",
    label: `Extension · ${name}`,
    detail: online ? `connected over the extension bridge · ${installId}` : `paired, not connected right now · ${installId}`,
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

// Every profile ever successfully paired (settings.pairedProfiles), not just
// the ones whose socket happens to be open this instant — see the comment
// on extServer.on("roster", ...) above for why presence must not depend on
// that.
// `known` (settings.pairedProfiles), not the live roster, decides the order:
// it is written once per installId and never reordered after (see
// extServer.on("roster", ...)), so it is exactly "the order profiles were
// first paired in" — the live roster's own Map order, by contrast, is
// connection order, which reshuffles on every app restart (whichever
// extension happens to reconnect first lands first) and any time a profile
// drops long enough to fall out of the roster and get re-added. A brand new
// pairing (live but not yet in `known`) is appended after every already-known
// one, in the order it showed up.
function extChoices() {
  const live = new Map(extServer.rosterEntries().map((r) => [r.installId, r]));
  const known = settings.pairedProfiles || {};
  const ids = new Set([...Object.keys(known), ...live.keys()]);
  return [...ids].map((installId) => {
    const r = live.get(installId);
    return extChoice({ installId, name: r?.name || known[installId]?.name || installId, online: !!r });
  });
}

// The names of every profile already reachable through the connector
// extension (lower-cased, trimmed — the only thing a CDP/Octo profile and
// its extension pairing share, since the user types both by hand). Once a
// profile's name is here, the app must never offer or use CDP for it — see
// excludePaired().
function extPairedNames() {
  const names = extChoices().map((c) => c.profile.name);
  return new Set(names.map((n) => String(n || "").trim().toLowerCase()));
}

function normalizedName(name) {
  return String(name || "").trim().toLowerCase();
}

// Strips any profile already reachable through the connector extension out
// of a CDP or Octo Browser choice — "the bot app must control the browser
// profile exclusively through the extension" means a profile that has the
// extension paired must never again be pickable (or auto-connected) over
// CDP, even though CDP would still technically work for it.
function excludePaired(choice, pairedNames) {
  if (!pairedNames.size) return choice;
  const profiles = (choice.profiles || []).filter((p) => !pairedNames.has(normalizedName(p.name)));
  if (profiles.length === (choice.profiles || []).length) return choice; // nothing of this choice is paired
  const openProfiles = (choice.openProfiles || []).filter((n) => !pairedNames.has(normalizedName(n)));
  const profile = choice.profile && pairedNames.has(normalizedName(choice.profile.name)) ? null : choice.profile;
  return { ...choice, profiles, openProfiles, profile };
}

function browserChoices() {
  // A Chrome installed for this Windows user only is offered only when there
  // is no Chrome installed for the whole computer: it is usually an old copy
  // left behind beside the one actually kept up to date.
  const forEveryone = installed.filter((c) => !/:user\b/.test(c.id));
  const offered = forEveryone.length ? forEveryone : installed;
  const starts = offered.map((c) => ({
    id: c.id,
    group: "start",
    label: `${c.label}${c.version ? ` ${c.version.split(".")[0]}` : ""} — new window, Bid Bot's profile`,
    detail: c.exe,
    mode: "launch",
    exe: c.exe
  }));
  if (settings.customExe) {
    starts.push({ id: CUSTOM_ID, group: "start", label: `Custom: ${path.basename(path.dirname(path.dirname(settings.customExe)))}`, detail: settings.customExe, mode: "launch", exe: settings.customExe });
  }
  const pairedNames = extPairedNames();
  const cdpRunning = running.map(runningChoice).map((c) => excludePaired(c, pairedNames));
  const octo = octoChoices().map((c) => excludePaired(c, pairedNames));
  return [...cdpRunning, ...octo, ...extChoices(), ...starts];
}

// The choice still offered under the saved id; a running browser that has
// since closed falls back to starting a new Chrome. If the saved pick is a
// CDP profile that has since been paired with the connector extension
// (excludePaired above cleared its `.profile`), follow it to its extension
// choice instead of silently falling back to a blank CDP pick — the app
// must never fall back to CDP for a profile that is reachable through the
// extension.
function currentChoice() {
  const choices = browserChoices();
  const remembered = choices.find((c) => c.id === settings.browserId);
  if (remembered && remembered.mode === "attach" && !remembered.ext && !remembered.profile) {
    const dir = settings.profiles?.[remembered.id];
    const rawName = running.find((r) => r.id === remembered.id)?.profiles.find((p) => p.dir === dir)?.name;
    const redirected = rawName && choices.find((c) => c.ext && normalizedName(c.profile?.name) === normalizedName(rawName));
    if (redirected) return redirected;
  }
  return (
    remembered ||
    choices.find((c) => c.mode === "launch") ||
    choices[0]
  );
}

class DebugOffError extends Error {}
class NoProfileError extends Error {}

// `profileOverride` lets connect-profile (below) connect a specific profile
// of a running browser that has several — choice.profile is only ever the
// one profile settings.profiles remembers for that browser id, the one the
// single-select bar drives, so a second profile connected alongside it via
// the multi-profile panel needs its own explicit profile here instead.
function connectOptions(choice, profileOverride) {
  // ExtLink.connect() ignores its argument entirely — the socket is already
  // open (or it isn't) the moment that profile's browser is; there is
  // nothing here to attach to the way wsEndpoint is for CDP.
  if (choice.ext) return { mode: "ext" };
  if (choice.octo) {
    if (!choice.debug) throw new DebugOffError(`${choice.profile.name} has no debug port`);
    return {
      mode: "attach",
      wsEndpoint: choice.debug.wsEndpoint,
      label: choice.label,
      profile: { dir: choice.profile.dir, name: choice.profile.name, catchOnly: true }
    };
  }
  if (choice.mode === "attach") {
    if (!choice.debug) {
      throw new DebugOffError(`remote debugging is off in ${choice.browser} — click "Turn on debugging"`);
    }
    const profile = profileOverride || choice.profile;
    // One profile, picked by name: every tab the app opens goes into it, and
    // it works with no other tab.
    if (!profile) {
      throw new NoProfileError(`pick the ${choice.browser} profile to work in`);
    }
    return {
      mode: "attach",
      wsEndpoint: choice.debug.wsEndpoint,
      label: `${choice.browser} · ${profile.name}`,
      profile: {
        dir: profile.dir,
        name: profile.name,
        exe: choice.running.exe,
        args: profileArgs(choice.running, profile.dir)
      }
    };
  }
  const profileName = choice.id.replace(/[^a-z0-9-]+/gi, "-");
  return {
    mode: "launch",
    exe: choice.exe,
    userDataDir: path.join(DATA_DIR, "chrome-profiles", profileName),
    label: choice.label
  };
}

// A profile's full identity for connect-profile/disconnect-profile and the
// engines Map: a running browser's choice id alone is not enough — one
// browser can have several OS profiles (General, Sondhey, …), all sharing
// that same choice id, and the single-select bar's own single "picked"
// profile for it (settings.profiles[id]) is not what a second profile
// connected alongside it should use. So a profile from the multi-profile
// panel is keyed "<choice id>\u0001<profile dir>" (the same key the bar's
// own circles already compute per profile — see preload.js's keyOf); the
// bar itself still only ever passes the bare choice id, which resolves to
// whatever profile it has picked, exactly as before.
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
// vice versa) reuses that one engine instead of opening a second,
// redundant connection to the same browser (and so, for an attach-mode
// browser, asking Chrome's own "Allow remote debugging?" a second time for
// no reason — that dialog is per connection attempt, not remembered across
// separate ones, even to the same browser).
function primaryEngineKey() {
  const c = currentChoice();
  if (!c) return null;
  return c.mode === "attach" && c.profile ? `${c.id}${PROFILE_SEP}${c.profile.dir}` : c.id;
}

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

let win = null;
// One engine instance per connected profile — each with its own McpBrowser
// (its own chrome-devtools-mcp subprocess) and its own vm-isolated run of
// background.js (see engine.js). Most of the app still only ever talks to
// "the" engine: whichever profile is picked in the bar (currentEngine()),
// kept for back-compat with the single-profile flow. connect-profile /
// disconnect-profile (below) can also bring up or tear down any other
// profile's engine independently, so several can be connected at once.
const engines = new Map();

// installId -> AbortController for that profile's in-flight RESOLVE_WRITER
// appRequest, if any — Stop (both the fire-and-forget one when the bar moves
// off a profile and the explicit one in disconnectProfile) only ever told
// the extension's own run to stop; this app's own collector lookup kept
// running orphaned in the background with nothing to cancel it. This is that
// cancellation.
const pendingGenerateChat = new Map();
// A separate map, not reused from pendingGenerateChat above: the feed's own
// generateResume() sends its own RESOLVE_WRITER appRequest for the same
// installId while a Manual Generate for that same profile can independently
// be in flight (Manual has always been usable while a feed run streams) —
// sharing one map would let either one clobber the other's controller, so
// Stop (and GENERATE_MANUAL's single-flight guard) need their own.
const pendingManualGenerate = new Map();
function stopGenerateChatFor(installId) {
  pendingGenerateChat.get(installId)?.abort();
  pendingManualGenerate.get(installId)?.abort();
}

function wireEngine(eng) {
  eng.browser.on("status", () => pushStatus(eng.id));
  eng.browser.on("updated", (id, changes, tab) => sendToWindow("tabs:updated", id, changes, tab, eng.id));
  eng.browser.on("activated", (info) => sendToWindow("tabs:activated", info, eng.id));
  return eng;
}

function ensureEngine(id) {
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
    const eng = choiceId.startsWith("ext:")
      ? createExtEngineInstance({
          id,
          extServer,
          installId: choiceId.slice("ext:".length),
          label: resolveProfile(id).profile?.name || choiceId,
          // A live getter, not a value computed once here: this engine is
          // created once and kept (ensureEngine never recreates an existing
          // key), but whether this profile counts as Octo can depend on
          // Octo Browser's own live profile list, which this engine's own
          // status() is asked about on every status push, not just at
          // creation — a value frozen at creation time could disagree with
          // the bar's own (always freshly computed) icon forever after.
          getOcto: () => !!resolveProfile(currentId).choice?.octo,
          toPanel
        })
      : createEngineInstance({
          id,
          extensionDir: EXTENSION_DIR,
          dataDir: DATA_DIR,
          log: (line) => console.log(line),
          toPanel,
          onBadge: (text) => {
            if (currentId !== primaryEngineKey()) return;
            win?.setTitle(text ? `Valiant Sisu Bid Bot · ${text} jobs` : "Valiant Sisu Bid Bot");
          },
          // A Start pressed before Connect uses the browser picked in the bar.
          ensureConnected: () => connectProfile(currentId)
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
// connected to (see app:chooseProfile): the McpBrowser connection itself
// is retargeted to the new profile rather than disconnected and reopened,
// so this only ever renames where it lives in `engines`, never recreates
// it. Without this, every callback the engine was built with (toPanel,
// onBadge, ensureConnected — see ensureEngine) would keep answering to its
// old key forever.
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
  // Above ordinary windows, but below the screen saver and system dialogs.
  if (settings.alwaysOnTop !== false) win.setAlwaysOnTop(true, "floating");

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

function expandFromTray() {
  if (!win) return;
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
}

function collapseToTray() {
  if (!win || !shown) return;
  shown = false;
  const b = win.getBounds();
  const a = anchorFor(b);
  animate(b, { x: b.x + a.dx, y: b.y + a.dy, width: b.width, height: b.height }, win.getOpacity(), 0, () => {
    if (win && !shown) { win.hide(); win.setOpacity(1); }
  });
}

// The window stays open regardless of focus — only the tray icon (toggle)
// or the panel's own × (collapseToTray, via win:close) fold it away now.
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
    sendToWindow("app:status", { ...status, note: importNote, choice: currentChoice().id, alwaysOnTop: settings.alwaysOnTop !== false });
  }
}

let importNote = null; // what was copied from the extension on connecting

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

  // A running browser is looked at again just before it is connected to: its
  // debugging address changes every time it restarts.
  async function connectChosen() {
    return connectProfile(primaryEngineKey());
  }

  // Connects one profile's engine, by id — the one picked in the bar
  // (connectChosen, above) or, for a second/third profile connected
  // alongside it, whichever id connect-profile was given. Independent of
  // whatever else is connected: creating the engine (ensureEngine) gives it
  // its own McpBrowser and its own chrome-devtools-mcp subprocess, so one
  // profile connecting, failing, or later crashing never touches another.
  async function connectProfile(id) {
    const eng = ensureEngine(id);
    // Already connected or connecting — e.g. the bar just picked a profile
    // the multi-profile panel already has running, or vice versa. Reuse it
    // rather than opening a second connection to the same browser, which
    // would mean a second, redundant "Allow remote debugging?" prompt for
    // no reason (that dialog is per connection attempt, not remembered
    // across separate ones, even to the same already-authorized browser).
    if (eng.browser.state === "connected" || eng.browser.state === "connecting") {
      // Nothing to (re)connect, but the bar/panel still need telling — an
      // extension-mode profile's own ExtLink only ever emits "status" from
      // inside connect()/disconnect(), neither of which this fast path
      // calls, so without this the renderer is left showing whatever it
      // rendered right before this call (typically "connecting", from the
      // circle click that led here) forever: nothing else was ever going to
      // update it. This is exactly the case of picking a profile that was
      // already connected before — the common case for any profile picked
      // more than once in a session, including the one restored at startup.
      pushStatus(id);
      return eng.browser.status();
    }
    const { choiceId } = parseProfileKey(id);
    const wasAttach = browserChoices().find((c) => c.id === choiceId)?.mode === "attach";
    if (wasAttach) await scanRunning();
    const { choice, profile } = resolveProfile(id);
    if (!choice) throw new Error("that profile is no longer offered");
    // Not awaited — see the identical note in app:chooseProfile: this is a
    // storage round trip to the profile actually being connected right now,
    // so it is exactly the one most likely to still be mid-reconnect (the
    // retry loop just below exists for that same reason), and waiting on it
    // here would add that same delay to every single connect, not just a
    // rare slow one.
    if (id === primaryEngineKey()) syncLinkedProfile().catch(() => {});
    // An extension-mode profile's socket can be mid-reconnect for a moment
    // even while the Browser Profile panel still shows it "connected" (that
    // reads the roster a beat earlier/later than this exact instant) — a
    // Manifest V3 service worker Chrome tore down for being idle takes a
    // little while to wake back up and re-hello (bridge.js's own 2s retry,
    // or up to a minute for its keep-alive alarm). Without this, clicking a
    // profile's circle right in that gap failed outright with "not connected
    // yet", even though the same profile connects fine a couple of seconds
    // later — so give it a few retries before actually giving up.
    let status;
    if (choice.ext) {
      const until = Date.now() + 5000;
      for (;;) {
        try {
          status = await eng.browser.connect(connectOptions(choice, profile));
          break;
        } catch (err) {
          if (Date.now() >= until) throw err;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    } else {
      status = await eng.browser.connect(connectOptions(choice, profile));
    }
    if (choice.mode === "attach" && !choice.octo && !choice.ext) {
      await importFromExtension(eng, { ...choice, profile: profile || choice.profile }).catch((err) => console.warn("[import]", err?.message || err));
    }
    saveSettings({ activeProfiles: [...new Set([...(settings.activeProfiles || []), id])] });
    return status;
  }

  // The reverse of fromPanel: an extension-mode profile asking the app to do
  // something only the app should decide (which bid profile applies, what
  // prompt/settings/style it carries, whether a key/profile is set up
  // right) — see bid-profiles.js. Talking to OpenAI (or the user's own
  // ChatGPT tab) and sending the result to the collector is the extension's
  // own job now; the app only resolves the data behind that decision.
  extServer.on("message", (installId, msg) => {
    if (!msg || msg.type !== "appRequest") return;
    // Everything here — including resolving the engine/link, not just the
    // bidProfiles call — runs inside this chain: `reply` is the only way the
    // extension's matching sendAppRequest() ever resolves (it has no timeout
    // of its own), so anything thrown outside this chain would leave it
    // hanging forever instead of failing fast.
    Promise.resolve()
      .then(() => {
        const key = `ext:${installId}${PROFILE_SEP}${installId}`;
        const eng = ensureEngine(key);
        const linkedProfileId = settings.profileLinks?.[key] ?? null;
        switch (msg.payload?.type) {
          case "RESOLVE_WRITER": {
            // Stop (stopGenerateChatFor) aborts this specific controller;
            // nothing else ever does, so it's safe to just overwrite without
            // checking for a previous one — this profile only ever runs one
            // generate at a time (background.js's own queue sees to that).
            const controller = new AbortController();
            pendingGenerateChat.set(installId, controller);
            return bidProfiles
              .resolveWriter(eng, msg.payload, controller.signal)
              .finally(() => {
                if (pendingGenerateChat.get(installId) === controller) pendingGenerateChat.delete(installId);
              });
          }
          case "PREFLIGHT_CHECKLIST":
            return bidProfiles.checklistFor(eng, linkedProfileId);
          case "GENERATE_MANUAL": {
            // One at a time per browser profile, same rule as the old
            // extension-side manualBusy flag — just scoped per installId
            // instead of globally, since this app can have several real
            // browser profiles each with their own Manual Generate in flight.
            // Its own map (pendingManualGenerate), not pendingGenerateChat:
            // the feed's own RESOLVE_WRITER calls use that one for the same
            // installId, and Manual has always been usable concurrently with
            // a feed run — sharing one map would have the two clobber each
            // other's controller.
            if (pendingManualGenerate.has(installId)) {
              return { ok: false, error: "the last one is still being written" };
            }
            const controller = new AbortController();
            pendingManualGenerate.set(installId, controller);
            sendToWindow("rt:profileMessage", { profileId: key, message: { type: "MANUAL_STATUS", stage: "generating" } });
            return bidProfiles
              .generateManual(eng, msg.payload.job, linkedProfileId, controller.signal)
              .finally(() => {
                if (pendingManualGenerate.get(installId) === controller) pendingManualGenerate.delete(installId);
                // Otherwise the multi-profile panel's log line is left on
                // whatever stage this run last reached ("saving (...)")
                // forever — there is no later message to overwrite it with,
                // since a Manual run only ever reports its stages up to here.
                sendToWindow("rt:profileMessage", { profileId: key, message: { type: "MANUAL_IDLE" } });
              });
          }
          // The extension's own Force Stop (background.js's FORCE_STOP case)
          // reaches here: aborting its side of the wait already lets
          // sendAppRequest settle, but that leaves whatever this app was
          // actually doing (a real ChatGPT call, a collector request)
          // running to completion anyway — this is what actually stops it,
          // the same way switching away from a linked profile already does.
          case "STOP_GENERATE":
            stopGenerateChatFor(installId);
            return { ok: true };
          default:
            return { ok: false, error: `unknown app request: ${msg.payload?.type}` };
        }
      })
      .then((value) => extServer.send(installId, { type: "appReply", reqId: msg.reqId, value }))
      .catch((err) => extServer.send(installId, { type: "appReply", reqId: msg.reqId, value: { ok: false, error: err?.message || String(err) } }));
  });

  // No profile — linked, paired, or otherwise — connects itself. The app
  // never opens a browser connection (CDP or extension) except as the
  // direct result of a user action (a bar pick, Start, or Select in the
  // paired-profiles panel): launching the app, a profile opening, a
  // profile linking, or a profile pairing with the connector extension are
  // none of them a reason to connect on their own. An extension-mode
  // profile's socket registers with the app (and shows ready in the bar)
  // the instant its token/name are set, entirely on its own — but it only
  // starts driving anything once the user actually picks it, same as any
  // other profile.
  scanRunning(); // just refreshes the choice list, nothing more

  async function disconnectProfile(id) {
    const eng = engines.get(id);
    if (!eng) return { state: "disconnected" };
    if (id === primaryEngineKey()) clearInterval(debugWatch); // Stop, while waiting for debugging to be turned on
    // Whatever a run had in flight stops first, so it does not reconnect —
    // the extension's own run (fromPanel STOP, which now also covers its own
    // OpenAI/ChatGPT-tab call) and, for an ext-mode profile, any
    // RESOLVE_WRITER lookup this app itself still has in flight for it.
    const { choiceId } = parseProfileKey(id);
    if (choiceId.startsWith("ext:")) stopGenerateChatFor(choiceId.slice("ext:".length));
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
    // An extension-mode profile's storage.set is a round trip over its own
    // socket — if that profile isn't live right this instant (its MV3
    // service worker momentarily asleep, say), it rejects immediately. This
    // sync is a nice-to-have, not something picking/connecting/disconnecting
    // a profile should ever be blocked or broken by: every caller of this
    // function awaits it unguarded, so one profile's storage hiccup must
    // never take down the whole app:chooseProfile/app:choose/connectProfile
    // call it's part of.
    try {
      await currentEngine().api.chrome.storage.local.set({ linkedBidProfile: (key && settings.profileLinks?.[key]) ?? null });
    } catch (err) {
      console.warn("[syncLinkedProfile]", err?.message || err);
    }
  }

  // What the app needs before a run can write anything. With these in its
  // own settings it works from what was picked in it, and Connect opens no tab.
  const ESSENTIALS = ["apiKey", "country", "role"];
  async function hasEssentials(eng) {
    const { profile = {} } = await eng.api.chrome.storage.local.get("profile");
    return ESSENTIALS.every((k) => String(profile[k] ?? "").trim());
  }

  // Fills in the settings the app is missing from the extension in that
  // browser (see extension-import.js), then has the panel read them again.
  // Reading them means opening one of the extension's pages in the profile,
  // so it is done once per profile, and only while the app still lacks the
  // essentials: after that the app keeps what was picked in it.
  async function importFromExtension(eng, choice) {
    const key = `${choice.id}|${choice.profile?.dir || ""}`;
    if (settings.imported?.[key] || (await hasEssentials(eng))) return;
    saveSettings({ imported: { ...(settings.imported || {}), [key]: new Date().toISOString() } });
    const done = await importExt({
      storage: eng.api.chrome.storage.local,
      browser: eng.browser,
      running: choice.running,
      profile: choice.profile
    });
    if (!done) return;
    if (eng.id === primaryEngineKey()) {
      importNote = done.note;
      win?.webContents.reload();
    }
    console.log(`[import] from ${done.from}: ${done.filled.join(", ")}`);
  }

  const pushChoices = () => sendToWindow("app:choices", { choices: browserChoices(), choice: currentChoice().id });
  pushChoicesIfReady = pushChoices; // extServer's "roster" listener (module scope, above) can push now

  // Coming back to the window — typically from the browser, having opened or
  // closed a profile, or switched debugging on — finds what is running now.
  const rescan = () => scanRunning().then(pushChoices);

  // After "Turn on debugging": watched until that browser's debugging is on,
  // then connected to without another click.
  let debugWatch = null;
  function watchForDebugging(id) {
    clearInterval(debugWatch);
    const until = Date.now() + 3 * 60 * 1000;
    debugWatch = setInterval(async () => {
      if (Date.now() > until || currentEngine().browser.state !== "disconnected" || settings.browserId !== id) {
        clearInterval(debugWatch);
        return;
      }
      await scanRunning();
      pushChoices();
      if (currentChoice().id === id && currentChoice().debug) {
        clearInterval(debugWatch);
        connectChosen().catch((err) => sendToWindow("app:status", { ...currentEngine().browser.status(), error: err?.message || String(err) }));
      }
    }, 2000);
  }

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
  // an ext-mode engine a short grace window to come up before giving up;
  // a CDP-mode one (or one simply never opened) fails exactly as before.
  ipcMain.handle("rt:send", async (_e, message) => {
    const eng = currentEngine();
    if (eng.browser.state !== "connected" && parseProfileKey(eng.id).choiceId.startsWith("ext:")) {
      const until = Date.now() + 3000;
      while (Date.now() < until && eng.browser.state !== "connected") {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // A connection test goes panel -> extension -> back to this app, whose
    // own test waits for the real answer rather than a fixed cutoff (see
    // bid-profiles.js's TEST_TIMEOUT_MS) — this just needs to outlast that
    // with margin, not impose a shorter limit of its own. PREFLIGHT makes the
    // same round trip internally (background.js's preflight() awaits its own
    // RESOLVE_WRITER/PREFLIGHT_CHECKLIST appRequest, up to several minutes on
    // bridge.js's own allowance) — without this, a service-worker wake-up
    // that happens to land inside that window made the panel give up with
    // "timed out waiting for the extension" well before the extension's own
    // answer ever got a chance to arrive. START kicks off the same checks
    // before it does anything else, so it needs the same allowance.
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
  // yet, or may still be waking its service worker back up, which is what
  // made the Browser Profile panel sit for 15s and often still fail. Any
  // profile the extension roster currently reports connected can answer it
  // just as well, with a couple of quick retries for that same wake-up gap.
  // Any currently-connected profile's extension, asked the same
  // profile-agnostic message — used for reads nothing about "which profile
  // is picked" should ever block (GET_PROFILES chief among them).
  async function sendToAnyProfile(message) {
    const candidates = [];
    if (currentEngine().browser.state === "connected") candidates.push(currentEngine());
    for (const { installId } of extServer.rosterEntries()) {
      // Every other place this key is built includes the PROFILE_SEP+dir
      // suffix (see primaryEngineKey/resolveProfile) — missing it here meant
      // this always created a brand-new, never-reused engine for a key no
      // other code path ever looks up again, on every single call, instead
      // of reusing whatever engine (if any) the bar had already connected
      // for that profile.
      const eng = ensureEngine(`ext:${installId}${PROFILE_SEP}${installId}`);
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
          // Short, not the 15s default: a profile can look "connected" for
          // up to 90s after its real socket actually drops (see ext-server's
          // graceMs — deliberately long, so the bar doesn't flicker on a
          // routine reconnect), so with several profiles paired, trying each
          // one at the full default in turn could tie this up for minutes
          // before ever reaching one that's genuinely still there. This is
          // asking several candidates on purpose; let a truly dead one fail
          // fast rather than hold up every other one behind it.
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
    const list = await bidProfiles.listProfiles();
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
  // from: each step here is a real, already-stored load (a browser scan, the
  // collector's bid profiles, a browser-profile link, Octo's folders) rather
  // than anything a splash step could get stuck forever waiting on a person
  // to type in (an API key, say) — none of those are asked for here.
  const STARTUP_STEPS = 6;
  const sendStartupProgress = (step, label) => win?.webContents.send("app:loadProgress", { step, total: STARTUP_STEPS, label });

  // Ext-mode profile picked in the bar can still be mid-handshake right after
  // launch, or right after being picked (see the identical wait in rt:send,
  // above) — give it a bounded window so the splash's own "ready" means
  // actually connected, not "about to be". A CDP profile, or nothing picked
  // yet, has nothing to wait for. onStuck, when given, is called every tick
  // once waiting is taking a while — the profile-switch gate uses it to keep
  // its splash on screen with an alert rather than silently timing out.
  async function waitForExtensionConnection(timeoutMs = 8000, onStuck) {
    if (!parseProfileKey(currentEngine().id).choiceId.startsWith("ext:")) return true;
    const until = Date.now() + timeoutMs;
    const stuckAfter = Date.now() + 2500;
    while (Date.now() < until && currentEngine().browser.state !== "connected") {
      if (onStuck && Date.now() > stuckAfter) onStuck();
      await new Promise((r) => setTimeout(r, 300));
    }
    return currentEngine().browser.state === "connected";
  }

  // The same round trip Test Connection makes, run once on startup with
  // whatever the picked profile's own storage already has saved — nothing a
  // person has to type in first, so this never waits on one. No saved key,
  // or no connection to ask over, means there's nothing to test; either way
  // this never blocks the splash past its own bound.
  async function testChatGptOnStartup() {
    const eng = currentEngine();
    if (eng.browser.state !== "connected") return;
    try {
      const { profile = {} } = await eng.api.chrome.storage.local.get("profile");
      const apiKey = String(profile.apiKey || "").trim();
      const model = String(profile.model || "").trim();
      if (!apiKey || !model) return;
      await Promise.race([
        eng.api.fromPanel({ type: "TEST_CONNECTION", method: "api", apiKey, model }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 10000))
      ]);
    } catch (err) {
      console.warn("[startup] ChatGPT test:", err?.message || err);
    }
  }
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
    const method = profile.aiMethod || "api";
    const gptOk =
      method === "auto"
        ? !!String(profile.chatgptModel || "").trim()
        : !!(String(profile.apiKey || "").trim() && String(profile.model || "").trim());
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
      {
        key: "gpt",
        label: "ChatGPT Settings",
        ok: gptOk,
        detail: gptOk ? "Connected" : method === "auto" ? "ChatGPT's model name isn't set yet" : "API key or model isn't set yet"
      },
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
    sendStartupProgress(1, "Scanning installed browsers…");
    await bidProfiles.listProfiles().catch(() => {});
    sendStartupProgress(2, "Loading bid profiles…");
    await syncLinkedProfile();
    sendStartupProgress(3, "Linking browser profiles…");
    await refreshOctoFoldersAndPush().then(pushChoices);
    sendStartupProgress(4, "Checking Octo Browser folders…");
    await waitForExtensionConnection();
    sendStartupProgress(5, "Connecting to the browser extension…");
    await testChatGptOnStartup();
    sendStartupProgress(6, "Testing the ChatGPT connection…");
    const readinessItems = await computeSettingsReadiness();
    win?.webContents.send("app:readiness", { items: readinessItems, ready: readinessItems.every((i) => i.ok) });
    return {
      note: importNote,
      choices: browserChoices(),
      choice: currentChoice().id,
      alwaysOnTop: settings.alwaysOnTop !== false,
      ...currentEngine().browser.status()
    };
  });

  // The same gate app:state runs at launch (connect, then one automated
  // ChatGPT test, then the same settings checklist), run again for whichever
  // profile the bar just picked (see preload.js's pick()). Its own progress
  // channel is a separate pair (app:profileLoadProgress/app:profileReadiness)
  // so this never collides with a startup splash that might still be
  // finishing. Unlike startup, the extension wait here is long and reports
  // back every few seconds while it's still going — a profile just clicked
  // in the bar is the one thing on screen the person is actually waiting on,
  // so it's worth more patience (and more visible waiting) than a silent
  // background scan is at launch.
  const PROFILE_CHECK_STEPS = 2;
  ipcMain.handle("app:checkProfileReadiness", async () => {
    const send = (step, label, stuck) =>
      win?.webContents.send("app:profileLoadProgress", { step, total: PROFILE_CHECK_STEPS, label, stuck });
    send(0, "Connecting to the browser extension…");
    const connected = await waitForExtensionConnection(45000, () =>
      send(0, "Still waiting for the browser extension to connect…", true)
    );
    send(1, "Testing the ChatGPT connection…");
    if (connected) await testChatGptOnStartup();
    send(2, "Ready.");
    const items = await computeSettingsReadiness();
    win?.webContents.send("app:profileReadiness", { items, ready: items.every((i) => i.ok) });
  });

  // The browser, as the panel's checks before a run see it: connected, or
  // able to connect when the run starts — or what is in the way.
  ipcMain.handle("app:checkBrowser", async () => {
    const label = "Browser";
    if (currentChoice().octo) return { key: "browser", label, state: "fail", detail: "Octo Browser works in Manual, with Catch Job — pick a Chrome profile for Auto" };
    const s = currentEngine().browser.status();
    if (s.state === "connected") {
      return { key: "browser", label, state: "ok", detail: `connected to ${s.browser} through the Chrome DevTools MCP server` };
    }
    if (s.state === "connecting") return { key: "browser", label, state: "ok", detail: "connecting…" };
    if (currentChoice().mode === "attach") await scanRunning();
    const c = currentChoice();
    if (!c) return { key: "browser", label, state: "fail", detail: "no Google Chrome found — install it, or pick chrome.exe in the bar" };
    if (c.mode === "attach") {
      if (!c.debug) return { key: "browser", label, state: "fail", detail: `${c.browser}: remote debugging is off — click “Turn on debugging” in the bar` };
      if (!c.profile) return { key: "browser", label, state: "fail", detail: `${c.browser}: pick the profile to work in, in the bar` };
      return { key: "browser", label, state: "ok", detail: `connects to ${c.browser} · ${c.profile.name} when the run starts` };
    }
    return { key: "browser", label, state: "ok", detail: `starts ${c.label.replace(/ — .*$/, "")} when the run starts` };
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
    return { choices: browserChoices(), choice: currentChoice().id };
  });

  // An Octo profile is never started or restarted from here. One open with its
  // remote debugging off is watched until it is switched on in the profile,
  // then connected to, as Chrome is; the app does not open the setting page,
  // since that would start Octo's browser outside Octo.
  function waitForOcto(choice) {
    if (choice.closed) return { ok: false, error: `${choice.profile.name} is not running — start it in Octo Browser, then click Connect` };
    watchForDebugging(choice.id);
    return { ok: true, octo: true, browser: choice.profile.name };
  }

  ipcMain.handle("app:enableDebug", async () => {
    await scanRunning();
    const choice = currentChoice();
    if (choice.mode !== "attach") return { ok: false, error: "pick a running browser first" };
    if (choice.debug) return { ok: true, already: true };
    if (choice.octo) return waitForOcto(choice);
    openDebugSetting(choice.running, choice.profile?.dir);
    watchForDebugging(choice.id);
    return { ok: true, browser: choice.browser };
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

  // One profile of a running browser — the only one the bar's own flow
  // works in. Switching to a different profile of a DIFFERENT browser still
  // needs disconnecting first (a different browser means a different
  // chrome-devtools-mcp connection). Switching to a different profile of
  // the SAME browser, while connected, instead retargets the existing
  // connection in place — Chrome's own "Allow remote debugging?" is asked
  // once per connection, not once per profile, so tearing the connection
  // down just to pick a different profile of a browser already allowed
  // would ask it again for no reason.
  ipcMain.handle("app:chooseProfile", async (_e, id, dir) => {
    const prevKey = primaryEngineKey();
    const prevChoiceId = currentChoice()?.id;
    const prevEngine = prevKey ? engines.get(prevKey) : null;
    const sameRunningBrowser = prevChoiceId === id && prevEngine && prevEngine.browser.state !== "disconnected";

    // Already connected as its own engine — the multi-profile panel's own
    // row, or a previous bar pick that moved there. Becoming the bar's pick
    // just points the bar at that already-running engine; nothing to
    // disconnect or reconnect, so the "disconnect first" guard below does
    // not apply to it.
    const targetKey = dir ? `${id}${PROFILE_SEP}${dir}` : id;
    const targetEngine = engines.get(targetKey);
    const targetAlreadyConnected = targetEngine && targetEngine.browser.state !== "disconnected";
    // An extension-mode profile's own socket is entirely independent of
    // whatever CDP (or other extension-mode) connection the bar currently
    // has — unlike two different CDP attaches, picking one never conflicts
    // with anything else already connected.
    const isExt = id.startsWith("ext:");

    if (!sameRunningBrowser && !targetAlreadyConnected && !isExt && currentEngine().browser.state !== "disconnected") {
      return { ok: false, error: "disconnect first to work in another profile" };
    }

    // Moving the bar off a profile fully cancels whatever it had in flight —
    // picking a different one is "I'm done here for now", not "keep that
    // running in the background too" (several profiles running at once is
    // still possible, but only through connect-profile/the multi-profile
    // panel, never as a side effect of the single bar pick moving on). Not
    // awaited: the switch itself must happen right away, not wait on however
    // long the old profile takes to wind down (a batch mid-flight, a slow
    // page) — its STOP, and whatever cleanup that triggers, finishes on its
    // own in the background while the new profile is already live.
    if (!sameRunningBrowser && prevEngine && prevKey !== targetKey) {
      const prevEngineChoiceId = parseProfileKey(prevKey).choiceId;
      if (prevEngineChoiceId.startsWith("ext:")) stopGenerateChatFor(prevEngineChoiceId.slice("ext:".length));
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

    if (sameRunningBrowser) {
      const newKey = primaryEngineKey();
      const eng = renameEngineKey(prevKey, newKey);
      const { choice, profile } = resolveProfile(newKey);
      if (eng && choice && profile) {
        // The connection moves to the new profile without reopening, but
        // its settings (apiKey, country, role, master resume, …) are the
        // new profile's own, same as reopening fresh would have given it —
        // not whatever the previous profile had saved.
        eng.api.storage.rebind(storageFileFor(DATA_DIR, newKey));
        try {
          await eng.browser.retarget({ profile, label: `${choice.browser} · ${profile.name}` });
        } catch (err) {
          console.warn("[retarget]", err?.message || err);
        }
      }
    }

    return { ok: true, choices: browserChoices(), choice: currentChoice().id };
  });

  ipcMain.handle("app:connect", async () => {
    try {
      await connectChosen();
      return { ok: true, ...currentEngine().browser.status() };
    } catch (err) {
      return { ok: false, debugOff: err instanceof DebugOffError, noProfile: err instanceof NoProfileError, error: err?.message || String(err) };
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
      return { ok: false, profileId: id, debugOff: err instanceof DebugOffError, noProfile: err instanceof NoProfileError, error: err?.message || String(err) };
    }
  });
  ipcMain.handle("disconnect-profile", async (_e, id) => ({ ok: true, profileId: id, ...(await disconnectProfile(id)) }));
  // A fresh pairing token for a brand-new browser profile's extension to
  // present on its very first hello (see ext-server.js) — not persisted
  // until that profile's extension actually connects with it.
  ipcMain.handle("app:newPairingToken", () => ({ token: extServer.getKey() }));
  ipcMain.handle("list-profiles", () => [...engines.entries()].map(([id, eng]) => ({ id, ...eng.browser.status() })));

  // The panel's own title bar buttons.
  ipcMain.handle("win:minimize", () => collapseToTray());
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
    win?.setAlwaysOnTop(!!on, "floating");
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
    eng.api.storage.flushNow();
    eng.browser.disconnect().catch(() => {});
  }
});
