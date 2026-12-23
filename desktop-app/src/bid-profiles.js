// Reads the dashboard's own list of bid profiles, straight off the backend's
// collector REST API — the one piece of this module main.js still uses
// (checkBrowser's own "is the collector reachable" ping). Everything else
// this file used to own — resolving a profile's writer settings, the
// Preflight checklist, and the whole Manual Generate pipeline (duplicate
// check, ChatGPT call, resume build, save) — moved back into the extension's
// own background.js once the local socket (ext-server.js/bridge.js) that
// relayed them here was retired in favor of the backend server relay (see
// jobright-monitor/background.js's checklistFor/generateManual, which now
// run the same way the feed path already did).

// This MUST be the same server background.js's own apiBase resolves to (its
// "Backend URL" field, see background.js's comment by its apiBase) -- this
// used to default independently to its own hardcoded localhost:4500, which
// in any setup where the two are configured to different hosts (as this dev
// environment's collector-vs-relay servers are, each with its own separate
// /api/users table and id space) silently built bid-profile links the
// extension's own listProfiles() could never resolve: the Link panel showed
// "linked" (a valid id in the OTHER server's table) while background.js's
// linkedProfile() looked the same numeric id up in a table that never had
// it, forever reporting "no longer on the dashboard". Callers now pass the
// app's own configured serverUrl/adminKey (the same Server settings panel
// the extension's Backend URL field is meant to match) instead of this file
// picking its own default.
const FETCH_TIMEOUT_MS = 10000;

function describeFetchError(err, url) {
  return err?.name === "TimeoutError" || err?.name === "AbortError"
    ? `no response in ${FETCH_TIMEOUT_MS / 1000}s`
    : `${err?.message || err} — is ${url} running?`;
}

// The same dashboard records the extension itself now fetches directly.
async function listProfiles({ serverUrl, adminKey } = {}) {
  const base = String(serverUrl || "").trim().replace(/\/+$/, "") || "http://localhost:4500";
  const usersEndpoint = `${base}/api/users`;
  const headers = adminKey ? { "x-api-key": adminKey } : {};
  try {
    const res = await fetch(usersEndpoint, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${res.statusText}` };
    const data = await res.json();
    const profiles = (data?.users || []).filter((u) => String(u?.name || "").trim());
    return { ok: true, profiles };
  } catch (err) {
    return { ok: false, error: describeFetchError(err, usersEndpoint) };
  }
}

module.exports = { listProfiles };
