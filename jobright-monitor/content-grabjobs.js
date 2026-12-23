// Runs on grabjobs.co — declaratively at page load, and injected on demand by
// background.js when a tab turns out to have no listener.
//
// The GrabJobs counterpart of content-dice.js, answering the same messages
// (PING, START_STREAM, STOP_STREAM, NEXT_PAGE, ACCEPTED, FORGET,
// SCRAPE_DETAIL) so the worker drives every board the same way. On the
// search page it streams every job card to the side panel; a card's own link
// is a full navigation to the job's page (no pane, no SPA route change), so
// the description is read there, in a tab of its own, as on Dice.

if (!window.__grabjobsFeedLoaded) {
  window.__grabjobsFeedLoaded = true;
  main();
}

function main() {
  // ==========================================================================
  // Selectors — the only thing to touch when GrabJobs ships a rebuild.
  //
  // A card is the whole link, a.link-card — title, company and the rest sit
  // inside it rather than beside it:
  //
  //   a.link-card                               <- the card, and the job's own link
  //     h2.text-lg.font-bold                    <- title
  //     h3.font-bold                            <- company
  //     span.mx-2.text-sm (first)                <- job type ("Full Time")
  //     span.mx-2.text-sm (second)                <- location ("Romania" or a city)
  //     p (text starting "Posted ")               <- posted date
  //
  // With no a.link-card on the page at all (a rebuild dropped the class), any
  // a[href*="/job/"] stands in for the card itself, flagged as the fallback.
  // ==========================================================================

  const CARD = "a.link-card";
  const CARD_FALLBACK = 'a[href*="/job/"]';
  const TITLE = "h2";
  const COMPANY = "h3";
  const TYPE_LOCATION = "span.mx-2.text-sm, span.mx-2";

  // --- the pager -------------------------------------------------------------
  // Below the list, the pages of results — plain links, a full page each, no
  // SPA route change. The pager itself carries a build-specific class, so it
  // is matched by its distinctive layout classes first; "Next" is found by
  // its own text, inside the pager if one was found, else anywhere on the
  // page, the way content-dice.js falls back.
  const PAGER = "div.flex.justify-center.gap-2, div[class*='justify-center'][class*='gap-2']";

  // --- the job's description ---------------------------------------------
  // The description sits under a "Job Description - <title>" heading, in a
  // Bootstrap-style card: the heading's own parent is the whole description,
  // heading included — the same shape as Dice's and Indeed's description
  // blocks. With no such heading, every heading on the page is searched for
  // one that reads "Job Description" to stay rebuild-proof.
  const DESCRIPTION_HEADING = "h2.card-title";
  const DESCRIPTION_TEXT = /job description/i;

  // --- the human check -------------------------------------------------------
  // Cloudflare's check, which GrabJobs shows in place of the page it was
  // asked for. The copy is shown in whatever language the visitor's browser
  // or location suggests ("Running security check", "Executando verificação
  // de segurança", …), so the DOM markers Cloudflare itself renders are
  // trusted over any particular wording.
  const CHECK_TITLE = /^(just a moment|one moment|um momento)/i;
  const CHECK_TEXT = /security check|verifica[çc][aã]o de seguran[çc]a|verify you are human|checking your browser/i;
  const CHECK_ELEMENTS = '#challenge-form, #challenge-stage, #challenge-running, iframe[src*="challenges.cloudflare.com"]';

  // Keep in step with MAX_ITEMS in content.js, sidepanel.js and MAX_STORED in
  // background.js — how many new jobs a run collects.
  const MAX_ITEMS = 30;
  const MAX_CANDIDATES = 400;
  const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();

  const isBlocked = () =>
    CHECK_TITLE.test(document.title) ||
    CHECK_TEXT.test(document.body?.innerText.slice(0, 1000) || "") ||
    !!document.querySelector(CHECK_ELEMENTS);

  // ==========================================================================
  // Reading one card
  // ==========================================================================

  function readCard(card, index, stale) {
    const href = card.href || null;
    if (!href) return null; // not a job card

    const titleEl = card.querySelector(TITLE);
    const title = textOf(titleEl);
    if (!title) return null;

    const companyEl = card.querySelector(COMPANY);
    const spans = [...card.querySelectorAll(TYPE_LOCATION)].map(textOf).filter(Boolean);
    const jobType = spans[0] || null;
    const location = spans[1] || null;
    const posted = [...card.querySelectorAll("p")].map(textOf).find((t) => /^posted\b/i.test(t)) || null;

    return {
      index,
      source: "grabjobs",
      title,
      company: textOf(companyEl) || null,
      href,
      location,
      jobType,
      posted,
      staleTitleClass: stale || !titleEl?.matches(TITLE),
      staleCompanyClass: !!companyEl && stale,
      key: href,
      foundAt: new Date().toISOString()
    };
  }

  // Every card on the page: by the card class, or — on a page without it —
  // from each job link, deduplicated (a card's own link can repeat, e.g. an
  // image link and a title link both pointing at the same job).
  function cardsIn(root) {
    const cards = [...root.querySelectorAll(CARD)];
    if (cards.length) return cards.map((card) => ({ card, stale: false }));
    const seen = new Set();
    return [...root.querySelectorAll(CARD_FALLBACK)]
      .filter((link) => (seen.has(link.href) ? false : seen.add(link.href)))
      .map((card) => ({ card, stale: true }));
  }

  // ==========================================================================
  // Streaming state
  // ==========================================================================

  const found = new Map(); // key -> job, this tab's dedupe
  let observer = null;
  let streaming = false;
  let scanTimer = null;
  let contextLost = false;
  let accepted = 0; // survivors of the collector's filter, per ACCEPTED

  // Fire-and-forget; a throw means this script outlived an extension reload.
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
        onRecommendPage: location.pathname.includes("/jobs"),
        signedOut: false, // GrabJobs search works signed out
        ...extra
      }
    });
  }

  function scan(root = document) {
    let fresh = 0;
    for (const { card, stale } of cardsIn(root)) {
      if (found.size >= MAX_CANDIDATES) break;
      const job = readCard(card, found.size + 1, stale);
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
  // Later pages
  //
  // One page at a time, on the page itself: the worker finishes every job
  // found here — checked, opened, resume built, saved — and only then sends
  // NEXT_PAGE, which clicks the pager's "Next" the way a person would. The
  // next page is a full navigation, so the next page's cards are read by
  // START_STREAM in the new document, same as the first page's.
  // ==========================================================================

  const isDisabled = (el) =>
    el.matches(":disabled") ||
    el.getAttribute("aria-disabled") === "true" ||
    /\bdisabled\b/i.test(el.getAttribute("class") || "");

  function findNext() {
    const isNext = (el) => /^next$/i.test(textOf(el));
    for (const pager of document.querySelectorAll(PAGER)) {
      const next = [...pager.querySelectorAll("a")].find(isNext);
      if (next) return next;
    }
    return [...document.querySelectorAll("a")].find(isNext) || null;
  }

  function clickNext() {
    // A check has no pager either, but it is not the last page.
    if (isBlocked()) {
      status({ blocked: true });
      return { ok: true, clicked: false, blocked: true, url: location.href };
    }

    const next = findNext();
    if (!next || isDisabled(next)) {
      status({ lastPage: true });
      return { ok: true, clicked: false, url: location.href };
    }

    status({ paging: true });
    const url = location.href;
    // Answered first, clicked a beat later: the click loads a new document,
    // so the worker must already have its reply.
    setTimeout(() => {
      next.scrollIntoView({ block: "center" });
      next.click();
    }, 50);
    return { ok: true, clicked: true, url };
  }

  // ==========================================================================
  // Start / stop
  // ==========================================================================

  function start() {
    if (isBlocked()) {
      teardown();
      status({ blocked: true });
      return { ok: true, total: found.size, fresh: 0, blocked: true, url: location.href };
    }

    if (!streaming) {
      streaming = true;
      // Cards can arrive after load.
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
  // Job page
  //
  // No LinkedIn rule applies: GrabJobs job pages are GrabJobs' own.
  // ==========================================================================

  function waitForAny(selectors, timeoutMs = 15000) {
    const hit = () => selectors.some((s) => document.querySelector(s));
    if (hit()) return Promise.resolve(true);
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

  // The description heading: the current class first, else any heading that
  // reads "Job Description" — rebuild-proof the way content-indeed.js is.
  function descriptionHeading() {
    return (
      document.querySelector(DESCRIPTION_HEADING) ||
      [...document.querySelectorAll("h1,h2,h3,h4")].find((h) => DESCRIPTION_TEXT.test(textOf(h))) ||
      null
    );
  }

  async function scrapeDetail() {
    if (isBlocked()) return { ok: false, blocked: true, url: location.href, error: "GrabJobs showed a human check" };

    const ready = await waitForAny([DESCRIPTION_HEADING]);
    const heading = descriptionHeading();
    const block = heading?.parentElement || null;

    return {
      ok: true,
      url: location.href,
      ready,
      isLinkedIn: false,
      originHref: null,
      originText: null,
      descriptionHtml: block ? block.outerHTML : null,
      descriptionText: block ? textOf(block) : null,
      descriptionFound: !!block,
      // The current class matched, or every heading had to be searched.
      staleDetailClass: !!block && heading !== document.querySelector(DESCRIPTION_HEADING)
    };
  }

  // ==========================================================================

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case "SCRAPE_DETAIL":
        scrapeDetail().then(sendResponse, (err) =>
          sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;

      case "PING":
        sendResponse({ ok: true, url: location.href, streaming, total: found.size, keys: [...found.keys()], blocked: isBlocked() });
        return false;

      case "START_STREAM":
        sendResponse(start(msg.options));
        return false;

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
        accepted = 0;
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
}
