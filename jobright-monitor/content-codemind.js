// Runs on jobs.codemind.site — declaratively at page load, and injected on
// demand by background.js when a tab turns out to have no listener.
//
// Unlike every other board here, CodeMind Jobs keeps its whole search in
// client state: the address never changes (no query string, no route), so
// there is no URL for background.js's searchUrl to build (see SOURCES.
// codemind and `inPageSearch`/`startOptionsFor` in background.js). Instead,
// each START_STREAM carries the search itself, and this script drives the
// real search form — the same boxes and dropdowns a person uses — before it
// scans. A card is read beside the list, in the right-hand pane, like
// content-indeed.js and content-glassdoor.js: clicking a card updates that
// pane in place, no navigation, no tab of its own.
//
// CodeMind Jobs is also account-gated: every search only ever covers jobs
// the signed-in account (and whatever boards it's linked to) can see. There
// is no anonymous mode to fall back to.

if (!window.__codemindFeedLoaded) {
  window.__codemindFeedLoaded = true;
  main();
}

function main() {
  // ==========================================================================
  // Selectors — the only thing to touch when CodeMind ships a rebuild.
  //
  // A card is a list row, a[href*="/job/"]'s closest li:
  //
  //   li[class*="group/row"]              <- the card
  //     a[href^="/jobs/"]                 <- title link; title = its text,
  //                                           link = its href (/jobs/<slug>-<id>)
  //     span (leaves)                     <- company, salary, badges, skills,
  //                                           posted age, match score — read
  //                                           best-effort, by position
  // ==========================================================================

  const CARD = 'li[class*="group/row"]';
  const TITLE_LINK = 'a[href^="/jobs/"]';

  // --- the search form ---------------------------------------------------
  // Confirmed against the live site: the keyword box, the Search submit, and
  // the Location/Work type dropdown triggers (stable by aria-label, not by
  // their currently-shown value). "New search" clears whatever a previous
  // run (or the account's own last visit) left selected, so every run starts
  // from the same blank slate before its own filters are applied.
  const ROLE_INPUT = 'input[placeholder="Search jobs, skills or companies"]';
  const LOCATION_TRIGGER = 'button[aria-label^="Work from"]';
  const WORK_TYPE_TRIGGER = 'button[aria-label="Work type"]';
  // Not confirmed against the live site: the Work type dropdown's own
  // checkboxes, read out by their label text ("Remote"/"Hybrid"/"On-site")
  // rather than a fixed class, since nothing more specific was found on
  // them. If a run's Remote-only setting never seems to take, this is the
  // first place to look.
  const WORK_TYPE_LABEL = /^remote$/i;
  const LOCATION_SEARCH_INPUT = 'input[placeholder*="Search location" i]';

  // --- the pager -------------------------------------------------------------
  // Plain Prev/Next buttons, labelled by aria-label rather than text (there
  // is no visible "Next" to read), shown next to "N / 100" — CodeMind caps
  // results at 100 pages of 20, however large the count above the list says.
  const NEXT = 'button[aria-label="Next page"]';

  // --- the job's description ---------------------------------------------
  // The pane's description is one section: all of the "About the job"
  // heading's closest <section>, heading included — "Primary
  // Responsibilities", "Required Qualifications" and the rest are
  // subheadings inside that same section, not sections of their own. The
  // "At a glance" (an AI summary) and "Your match" (this account's own
  // score) sections before it are not the real description and are left out.
  const DESCRIPTION_TEXT = /^about the job$/i;

  const MAX_ITEMS = 30;
  const MAX_CANDIDATES = 400;
  const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();

  // Sets a value on a React-controlled input the way typing does — a plain
  // `el.value = …` is swallowed by React's own tracker, so the native
  // setter is called directly and only the resulting "input" event is left
  // for React to see.
  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ==========================================================================
  // Reading one card
  // ==========================================================================

  function readCard(card, index) {
    const link = card.querySelector(TITLE_LINK);
    if (!link) return null; // not a job card

    const title = textOf(link);
    if (!title) return null;

    const spans = [...card.querySelectorAll("span")].map(textOf).filter(Boolean);
    // The company is the first span after the title that isn't the salary,
    // a flag badge or the skills/posted line below it — in practice, simply
    // the first span leaf in the card.
    const company = spans[0] || null;
    const salary = spans.find((s) => /\$|€|£/.test(s)) || null;
    const posted = spans.find((s) => /\bago$|^just now$/i.test(s)) || null;

    return {
      index,
      source: "codemind",
      title,
      company,
      href: link.href,
      salary,
      posted,
      key: link.href,
      foundAt: new Date().toISOString()
    };
  }

  function cardsIn(root) {
    return [...root.querySelectorAll(CARD)];
  }

  // ==========================================================================
  // Streaming state
  // ==========================================================================

  const found = new Map(); // key -> job, this tab's dedupe
  let observer = null;
  let streaming = false;
  let scanTimer = null;
  let contextLost = false;
  let accepted = 0;
  // The search this pane is currently showing, so a later START_STREAM for
  // the same search (a retry, a reconnect) can skip re-driving the form —
  // only a genuinely different search clears the list and starts over.
  let appliedSearch = null;

  function post(message) {
    if (contextLost) return;
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      contextLost = true;
      teardown();
    }
  }

  function status(extra = {}) {
    post({
      type: "FEED_STATUS",
      status: {
        streaming,
        total: found.size,
        accepted,
        limit: MAX_ITEMS,
        atLimit: accepted >= MAX_ITEMS,
        url: location.href,
        onRecommendPage: true,
        signedOut: false, // CodeMind Jobs needs an account; this ran only once signed in
        ...extra
      }
    });
  }

  function scan(root = document) {
    let fresh = 0;
    for (const card of cardsIn(root)) {
      if (found.size >= MAX_CANDIDATES) break;
      const job = readCard(card, found.size + 1);
      if (!job || found.has(job.key)) continue;
      found.set(job.key, job);
      fresh++;
      post({ type: "JOB_FOUND", job });
    }
    if (fresh) status();
    return fresh;
  }

  function scheduleScan(delay = 150) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => scan(), delay);
  }

  // ==========================================================================
  // Driving the search form
  //
  // Only run when the search actually changed — comparing against
  // appliedSearch — so a START_STREAM that just re-confirms an already-
  // showing search (a reconnect, a retry) never resets the list or re-clicks
  // Search for nothing.
  // ==========================================================================

  function sameSearch(a, b) {
    return (
      !!a && !!b &&
      String(a.role || "") === String(b.role || "") &&
      String(a.location || "") === String(b.location || "") &&
      !!a.remote === !!b.remote
    );
  }

  async function waitForAny(selectors, timeoutMs = 10000) {
    const hit = () => selectors.some((s) => document.querySelector(s));
    if (hit()) return true;
    return new Promise((resolve) => {
      const obs = new MutationObserver(() => {
        if (!hit()) return;
        obs.disconnect();
        clearTimeout(timer);
        resolve(true);
      });
      obs.observe(document.body, { childList: true, subtree: true });
      const timer = setTimeout(() => {
        obs.disconnect();
        resolve(false);
      }, timeoutMs);
    });
  }

  // The popup a dropdown trigger opens: not a child of the button in the
  // DOM (it's rendered elsewhere), so it's found instead as whichever newly
  // shown element holds the given marker — a plain, best-effort read, since
  // nothing more specific was found on it.
  function findOption(markerSelectorOrText, byText) {
    if (byText) {
      return [...document.querySelectorAll("button, label, [role=\"menuitemcheckbox\"]")].find((el) =>
        byText.test(textOf(el))
      );
    }
    return document.querySelector(markerSelectorOrText);
  }

  // Not confirmed against the live site: the Work type dropdown's own
  // layout. Opens it, ticks "Remote" if it isn't already, and closes it —
  // left alone (not unticked) when a run doesn't ask for remote only, since
  // the account's own last choice may already be what's wanted.
  async function ensureRemote() {
    const trigger = document.querySelector(WORK_TYPE_TRIGGER);
    if (!trigger) return;
    trigger.click();
    await sleep(300);
    const option = findOption(null, WORK_TYPE_LABEL);
    const checkbox = option?.querySelector?.("input[type=\"checkbox\"]");
    const checked = checkbox ? checkbox.checked : option?.getAttribute?.("aria-checked") === "true";
    if (option && !checked) option.click();
    document.body.click(); // close the dropdown
    await sleep(200);
  }

  async function pickLocation(text) {
    const trigger = document.querySelector(LOCATION_TRIGGER);
    if (!trigger) return;
    trigger.click();
    await sleep(300);
    const input = document.querySelector(LOCATION_SEARCH_INPUT);
    if (!input) {
      document.body.click();
      return;
    }
    setNativeValue(input, text);
    await sleep(500); // suggestions to filter
    const popover = input.closest('[class*="absolute"][class*="z-50"]') || input.closest("div");
    const options = [...(popover?.querySelectorAll("button") || [])];
    const exact = options.find((b) => textOf(b).toLowerCase() === text.toLowerCase());
    (exact || options[0])?.click();
    await sleep(200);
  }

  // Resets to a blank search (clearing whatever a previous run, or the
  // account's own last visit, left selected), fills in this run's role and
  // location, ticks Remote if asked for, then presses Search and waits for
  // the list to settle.
  async function applySearch(search) {
    const newSearch = [...document.querySelectorAll("button")].find((b) => /^new search$/i.test(textOf(b)));
    newSearch?.click();
    await sleep(400);

    const roleInput = document.querySelector(ROLE_INPUT);
    if (roleInput && search.role) setNativeValue(roleInput, search.role);

    if (search.location) await pickLocation(search.location);
    if (search.remote) await ensureRemote();

    const searchBtn = [...document.querySelectorAll("button")].find((b) => /^search$/i.test(textOf(b)));
    searchBtn?.click();

    await waitForAny([CARD], 10000);
    await sleep(600); // the list to settle past its loading skeleton
  }

  // ==========================================================================
  // Later pages
  //
  // One search page at a time, as on Dice: the worker finishes every job on
  // the page — checked, read in the pane, resume built, saved — before
  // Next is clicked. The next page's cards replace these in the same
  // document (no navigation), caught by the same observer that start() set
  // up.
  // ==========================================================================

  const isDisabled = (el) => el.matches(":disabled") || el.getAttribute("aria-disabled") === "true";

  function clickNext() {
    const next = document.querySelector(NEXT);
    if (!next || isDisabled(next)) {
      status({ lastPage: true });
      return { ok: true, clicked: false, url: location.href };
    }
    status({ paging: true });
    next.scrollIntoView({ block: "center" });
    next.click();
    return { ok: true, clicked: true, url: location.href };
  }

  // ==========================================================================
  // Start / stop
  // ==========================================================================

  async function start(options) {
    const search = options?.search || null;

    if (search && !sameSearch(search, appliedSearch)) {
      streaming = false; // paused while the form is being driven
      status({ searching: true });
      await applySearch(search);
      found.clear();
      appliedSearch = { ...search };
    }

    if (!streaming) {
      streaming = true;
      observer = new MutationObserver(() => scheduleScan());
      observer.observe(document.body, { childList: true, subtree: true });
    }

    const fresh = scan();
    status({ started: true });
    return { ok: true, total: found.size, fresh, url: location.href };
  }

  function teardown() {
    streaming = false;
    observer?.disconnect();
    observer = null;
    clearTimeout(scanTimer);
  }

  function stop() {
    teardown();
    status({ stopped: true });
    return { ok: true, total: found.size };
  }

  // ==========================================================================
  // Reading a job's description, beside the list
  //
  // The card is clicked (its title link — CodeMind's own handler keeps this
  // from navigating anywhere; confirmed against the live site, no
  // workaround needed). The pane then shows that job; once its description
  // section has appeared and stopped changing, it is read.
  // ==========================================================================

  function descriptionNow() {
    const heading = [...document.querySelectorAll("h1,h2,h3,h4")].find((h) => DESCRIPTION_TEXT.test(textOf(h)));
    const block = heading?.closest("section") || null;
    return block ? { block, text: block.textContent } : null;
  }

  async function waitUntil(test, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = test();
      if (hit || Date.now() >= deadline) return hit || null;
      await sleep(200);
    }
  }

  async function settled(shown) {
    let last = shown;
    let same = 0;
    const deadline = Date.now() + 3000;
    while (same < 2 && Date.now() < deadline) {
      await sleep(250);
      const now = descriptionNow();
      if (now && now.text === last.text) same++;
      else if (now) {
        last = now;
        same = 0;
      }
    }
    return last;
  }

  async function scrapeDetail(href) {
    const link = [...document.querySelectorAll(TITLE_LINK)].find((a) => a.href === href);
    if (!link) {
      return { ok: false, error: "the job is not on the search page showing now — press Start again for it" };
    }

    const before = descriptionNow();
    link.scrollIntoView({ block: "center" });
    link.click();

    const changed = () => {
      const now = descriptionNow();
      return now && now.text !== (before ? before.text : null) ? now : null;
    };
    let shown = await waitUntil(changed, 5000);
    // Unchanged: the pane already showed this job (the first result, which
    // CodeMind shows unasked) — accepted as-is rather than failing the read.
    if (!shown) shown = descriptionNow();

    if (!shown) {
      return { ok: false, error: 'no job description appeared after clicking the job\'s card (no "About the job" heading on the page)' };
    }

    const { block } = await settled(shown);
    return {
      ok: true,
      url: location.href,
      readFrom: "pane",
      ready: true,
      isLinkedIn: false,
      originHref: null,
      originText: null,
      descriptionHtml: block.outerHTML,
      descriptionText: (block.innerText || block.textContent).replace(/\n{3,}/g, "\n\n").trim(),
      descriptionFound: true,
      staleDetailClass: false
    };
  }

  // ==========================================================================

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case "READ_PANE":
        scrapeDetail(String(msg.href || "")).then(sendResponse, (err) =>
          sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;

      case "PING":
        sendResponse({ ok: true, url: location.href, streaming, total: found.size, keys: [...found.keys()] });
        return false;

      case "START_STREAM":
        start(msg.options).then(sendResponse, (err) =>
          sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;

      case "NEXT_PAGE":
        sendResponse(clickNext());
        return false;

      case "STOP_STREAM":
        sendResponse(stop());
        return false;

      case "ACCEPTED":
        accepted = Number(msg.count) || 0;
        sendResponse({ ok: true });
        return false;

      case "FORGET":
        found.clear();
        appliedSearch = null;
        accepted = 0;
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
}
