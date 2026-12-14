// Every profile this app drives goes through the backend server now: a real
// installed copy of the extension, paired to the backend (see
// backend/src/ext-link-server.js), driven over the backend's own control-
// relay endpoint (POST /api/admin/extensions/:id/control, see
// server-ext-link.js) rather than any socket this app owns directly.

const { ServerExtLink } = require("./server-ext-link");

// Same idea the old local-socket engine had (ExtLink/createExtEngineInstance,
// removed) -- driven entirely through the backend's own control-relay
// endpoint instead of a socket this app owns.
function createServerExtEngineInstance({ id, serverUrl, adminKey, installId, label, getOcto, toPanel }) {
  const browser = new ServerExtLink({ serverUrl, adminKey, installId, label, getOcto });
  browser.on("message", (message, sender) => toPanel(message, sender));

  const api = {
    // Proxied over the same control-relay channel as every other panel
    // action (background.js's STORAGE_LOCAL_GET/SET cases) -- there is no
    // socket this app owns to reach the extension's real chrome.storage.local
    // directly. syncLinkedProfile() (main.js) is the main caller: it pushes
    // linkedBidProfile into the extension's own storage, which is what
    // background.js's linkedProfile() actually reads at Generate time.
    chrome: {
      storage: {
        local: {
          get: (keys) => browser.fromPanel({ type: "STORAGE_LOCAL_GET", keys }).then((r) => r?.value || {}),
          set: (items) => browser.fromPanel({ type: "STORAGE_LOCAL_SET", items }).then(() => undefined)
        }
      }
    },
    fromPanel: (message, opts) => browser.fromPanel(message, opts),
    toBrowserUrl: (url) => url
  };

  return {
    id,
    browser,
    api,
    context: null,
    dispose: () => {
      browser.dispose();
      return Promise.resolve();
    }
  };
}

module.exports = { createServerExtEngineInstance };
