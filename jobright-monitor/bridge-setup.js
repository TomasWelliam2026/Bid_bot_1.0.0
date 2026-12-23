// A persistent "Connector" section for naming this browser profile and
// pairing it with the backend server (see server-link.js) — shown always,
// not just first-run, so both can be viewed and updated at any time — only
// when this side panel is running for real in a browser (window.bidbotDesktop
// is the Electron app's own injected stand-in for itself, see sidepanel.js's
// own use of it, e.g. CAPTURE_OFFERED/RB_SEND_AS). Self-contained: touches
// only its own section element and chrome.storage/chrome.runtime, nothing
// sidepanel.js itself owns.

(function () {
  if (window.bidbotDesktop) return; // this is the Electron app's own window, not a real browser

  // Holding this port open keeps the service worker alive for as long as
  // this page stays open, so the backend connection doesn't drop out from
  // under a profile the user is actively looking at (see server-link.js's
  // own keep-alive alarm for the rest of the gap, while the panel is closed).
  try {
    chrome.runtime.connect({ name: "bidbot-keepalive" });
  } catch {
    /* the worker was mid-restart; the recurring alarm in server-link.js covers it */
  }

  const STYLE = `
#bridgeSection {
  --teal: #1f7d99;
  --accent: #6a5fdb;
  --ink: #16212b;
  --muted: #6b7a85;
  --line: #e2e8ec;
  position: fixed;
  left: 0;
  right: 0;
  top: 0;
  z-index: 9999;
  font: 13px/1.4 system-ui, "Segoe UI", sans-serif;
  color: var(--ink);
  background: linear-gradient(180deg, color-mix(in srgb, var(--teal) 7%, #fff), #fff);
  border-bottom: 1px solid var(--line);
  box-shadow: 0 2px 10px rgba(16, 40, 53, 0.07);
}
/* Always a narrow column (this is a browser side panel — there is no wide
   case to design for), so this is a plain two-row stack rather than
   something that only degrades gracefully to one: the brand/status line,
   then the fields underneath. */
#bridgeSection .bs-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}
#bridgeSection .bs-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
#bridgeSection .bs-fields {
  display: flex;
  gap: 8px;
}
#bridgeSection .bs-brand {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 800;
  font-size: 13.5px;
  letter-spacing: -0.01em;
  background: linear-gradient(90deg, var(--teal), var(--accent));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  white-space: nowrap;
}
#bridgeSection .bs-brand svg { flex: none; filter: drop-shadow(0 1px 1px rgba(31,125,153,.35)); }
#bridgeSection .bs-field {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
#bridgeSection label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted);
}
#bridgeSection input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  font: inherit;
  font-size: 12.5px;
  color: var(--ink);
  background: #fff;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 6px 9px;
  outline: none;
  transition: border-color .12s ease, box-shadow .12s ease;
}
#bridgeSection input::placeholder { color: #a7b2ba; }
#bridgeSection input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
}
#bridgeSection .bs-status {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
}
#bridgeSaveMsg { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#bridgeSection .bs-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #b9c3ca;
}
#bridgeSection[data-status="connected"] .bs-dot { background: #1ea76c; }
#bridgeSection[data-status="connected"] .bs-status { color: #1a7a51; }
#bridgeSection[data-status="connecting"] .bs-dot,
#bridgeSection[data-status="saving"] .bs-dot {
  background: var(--accent);
  animation: bs-pulse 1.1s ease-in-out infinite;
}
#bridgeSection[data-status="wrong key"] .bs-dot,
#bridgeSection[data-status="error"] .bs-dot { background: #d6395a; }
#bridgeSection[data-status="wrong key"] .bs-status,
#bridgeSection[data-status="error"] .bs-status { color: #b02846; }
@keyframes bs-pulse { 50% { opacity: .35; } }

#bridgeTaskNotice {
  margin: 15vh auto 0;
  max-width: 280px;
  padding: 0 16px;
  text-align: center;
  font: 13px/1.6 system-ui, "Segoe UI", sans-serif;
}
#bridgeTaskNotice svg { display: block; margin: 0 auto 14px; opacity: .85; }
#bridgeTaskNotice .bs-lead { color: #16212b; font-weight: 700; font-size: 14px; margin-bottom: 4px; }
#bridgeTaskNotice .bs-sub { color: #8491a0; }
`;

  function section() {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.appendChild(style);

    const el = document.createElement("div");
    el.id = "bridgeSection";
    el.innerHTML = `
      <div class="bs-panel">
        <div class="bs-top">
          <span class="bs-brand">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="url(#bsg)" stroke-width="2.2"/><circle cx="9" cy="10.5" r="1.4" fill="#1f7d99"/><circle cx="15" cy="10.5" r="1.4" fill="#6a5fdb"/><path d="M8.5 14.5c1 1.1 2.1 1.6 3.5 1.6s2.5-.5 3.5-1.6" stroke="#6a5fdb" stroke-width="1.6" stroke-linecap="round"/><defs><linearGradient id="bsg" x1="2" y1="2" x2="22" y2="22"><stop stop-color="#1f7d99"/><stop offset="1" stop-color="#6a5fdb"/></linearGradient></defs></svg>
            Bid Bot
          </span>
          <span class="bs-status"><span class="bs-dot"></span><span id="bridgeSaveMsg">Not connected yet</span></span>
        </div>
        <div class="bs-fields">
          <div class="bs-field">
            <label for="bridgeNameInput">Profile name</label>
            <input id="bridgeNameInput" type="text" placeholder="e.g. Sisu" autocomplete="off">
          </div>
          <div class="bs-field">
            <label for="serverUrlInput">Backend URL</label>
            <input id="serverUrlInput" type="text" placeholder="https://bidbot.example.com" autocomplete="off">
          </div>
          <div class="bs-field">
            <label for="serverTokenInput">Connector token</label>
            <input id="serverTokenInput" type="text" placeholder="paste the token from the dashboard" autocomplete="off">
          </div>
        </div>
      </div>`;
    document.body.prepend(el);
    return el;
  }

  // Jobs, run status, Auto/Manual, every other bit of task detail is
  // sidepanel.js's own page body, built before this script runs (it's
  // loaded last) — the Bid Bot app is where that belongs now, so everything
  // except the Connector section above is hidden here, replaced with a
  // short pointer to the app, rather than editing sidepanel.js itself to
  // know about this split.
  function hideTaskDetails(keep) {
    for (const child of [...document.body.children]) {
      if (child !== keep) child.style.display = "none";
    }
    const notice = document.createElement("div");
    notice.id = "bridgeTaskNotice";
    notice.innerHTML = `
      <svg width="40" height="40" viewBox="0 0 24 24" fill="none"><rect x="3" y="4" width="18" height="13" rx="2.5" stroke="#1f7d99" stroke-width="1.6"/><path d="M8 20h8M12 17v3" stroke="#1f7d99" stroke-width="1.6" stroke-linecap="round"/><path d="M7.5 10.5l2.3 2.3L16 8" stroke="#6a5fdb" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <p class="bs-lead">Now in the Bid Bot app</p>
      <p class="bs-sub">Job details, runs and settings all live there now — open the desktop app to see them.</p>`;
    document.body.append(notice);
  }

  function describe({ status }) {
    if (status === "connected") return "Connected";
    if (status === "connecting") return "Connecting…";
    if (status === "wrong key") return "The server rejected this token — update it and save again";
    return "Not connected yet";
  }

  async function init() {
    const el = section();
    hideTaskDetails(el);
    // The section is fixed so it never scrolls away, which means it covers
    // whatever is at the top of the page instead of pushing it down — keep
    // the notice below it, and re-measure if it wraps to a second line
    // (a narrow panel, a long saved name) and changes height.
    const keepClear = () => {
      document.body.style.paddingTop = `${el.offsetHeight}px`;
    };
    keepClear();
    new ResizeObserver(keepClear).observe(el);

    const nameInput = el.querySelector("#bridgeNameInput");
    const serverUrlInput = el.querySelector("#serverUrlInput");
    const serverTokenInput = el.querySelector("#serverTokenInput");
    const msg = el.querySelector("#bridgeSaveMsg");

    // Drives the status dot's colour (data-status, see the CSS above) as
    // well as the text — "saving…"/"couldn't save" are local-only states
    // the dot still needs to reflect, so this takes a bare string rather
    // than only ever a {status} from SERVER_LINK_GET_STATUS/STATUS.
    function setStatus(status, text) {
      el.dataset.status = status;
      msg.textContent = text;
    }

    async function refresh() {
      const { serverLinkProfileName, serverLinkUrl, serverLinkToken } = await chrome.storage.local.get([
        "serverLinkProfileName",
        "serverLinkUrl",
        "serverLinkToken"
      ]);
      if (document.activeElement !== nameInput) nameInput.value = serverLinkProfileName || "";
      if (document.activeElement !== serverUrlInput) serverUrlInput.value = serverLinkUrl || "";
      if (document.activeElement !== serverTokenInput) serverTokenInput.value = serverLinkToken || "";
      lastSaved = { name: serverLinkProfileName || "", url: serverLinkUrl || "", token: serverLinkToken || "" };
      const current = await chrome.runtime.sendMessage({ type: "SERVER_LINK_GET_STATUS" }).catch(() => null);
      setStatus(current?.status || "not set up", describe(current || {}));
    }

    // No Save button — as soon as the URL and token fields hold something,
    // this profile registers and connects to the backend on its own; typing
    // further (a typo fixed, the token replaced) just re-saves and
    // reconnects with the new values, debounced so it doesn't fire on every
    // keystroke.
    let debounceTimer = null;
    let lastSaved = { name: "", url: "", token: "" };
    function scheduleAutoSave() {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(autoSave, 500);
    }
    async function autoSave() {
      const name = nameInput.value.trim();
      const url = serverUrlInput.value.trim();
      const token = serverTokenInput.value.trim();
      if (!url || !token) return; // nothing to register until both are filled in
      if (name === lastSaved.name && url === lastSaved.url && token === lastSaved.token) return;
      setStatus("saving", "Saving…");
      const reply = await chrome.runtime
        .sendMessage({ type: "SERVER_LINK_SET_IDENTITY", url, token, ...(name ? { name } : {}) })
        .catch(() => null);
      if (reply?.ok) {
        lastSaved = { name, url, token };
        setTimeout(refresh, 300);
      } else {
        setStatus("error", "Couldn't save — try again");
      }
    }
    nameInput.addEventListener("input", scheduleAutoSave);
    serverUrlInput.addEventListener("input", scheduleAutoSave);
    serverTokenInput.addEventListener("input", scheduleAutoSave);

    chrome.runtime.onMessage.addListener((m) => {
      if (m?.type === "SERVER_LINK_STATUS") setStatus(m.status, describe({ status: m.status }));
    });

    await refresh();
  }

  init().catch((err) => console.error("[bridge-setup]", err));
})();
