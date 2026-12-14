// Runs on linkedin.com — declaratively at page load, and injected on demand
// by background.js when a tab turns out to have no listener.
//
// The LinkedIn counterpart of content-dice.js, content-glassdoor.js,
// content-ziprecruiter.js and content-indeed.js: the search-results page is a
// two-pane layout (a card is clicked in place and the detail read from the
// right-hand pane it fills — no tab is ever opened for a job), same as
// Indeed/Glassdoor/ZipRecruiter.
//
// LinkedIn's one real difference from every other board here: a card's own
// link never resolves as the job's real destination. Confirmed live —
// clicking "Apply" on a posting opened a brand-new tab at the *employer's own
// site* (e.g. mindit.mingle.ro/apply/...), never a linkedin.com address. That
// real address does not have to be chased by opening/closing a tab, though:
// it is already sitting in the DOM, as the href of an "Apply on company
// website" link LinkedIn renders beside the visible Apply button —
//   https://www.linkedin.com/safety/go/?url=<encoded real URL>&urlhash=...
// — decoding that link's own `url` query parameter is the real catch. A
// posting with no such link ("Easy Apply" instead) never leaves LinkedIn at
// all, so there is nothing to decode for it — readInPane reports applyUrl:
// null and the caller falls back to whatever address the click actually left
// the tab on (LinkedIn's own currentJobId= URL in that case).
//
// LinkedIn's own card markup carries no stable class names (hashed CSS
// modules, reshuffled often) and, unlike every other board here, no
// tabindex/role=button marks every card and nothing else. What IS stable:
// every card nests a "Dismiss {title} job" button (its own accessible name
// spells out the title) — the only per-card marker that singles one job's
// card out from the page's other role=button elements (filters, pager,
// save-this-search...). A card's real click target is that button's closest
// [role="button"][tabindex] ancestor.

if (!window.__linkedinFeedLoaded) {
  window.__linkedinFeedLoaded = true;
  main();
}

function main() {
  // ==========================================================================
  // Selectors
  // ==========================================================================

  const DISMISS_BUTTON = /^dismiss .* job$/i;
  const CLICKABLE = '[role="button"][tabindex]';
  // Trailing badges LinkedIn appends to a card's own a11y-only title span —
  // stripped so the plain visible title underneath is what is kept.
  const TITLE_BADGE = /\s*\((?:verified job|easy apply)\)\s*$/i;
  // One-word status paragraphs a card can carry after company/location —
  // never a company or location value, so skipped when picking those two.
  const STATUS_WORDS = /^(saved|viewed|applied|dismissed)$/i;
  const APPLY_LINK = 'a[href*="/safety/go/"], a[aria-label*="apply on company website" i]';
  const EASY_APPLY = /easy apply/i;
  const ABOUT_HEADING = /^about the job$/i;

  // Keep in step with MAX_ITEMS in content.js, sidepanel.js and MAX_STORED in
  // background.js — how many new jobs a run collects.
  const MAX_ITEMS = 30;
  const MAX_CANDIDATES = 400;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
  // Direct text of this element only — not its descendants' — used to find a
  // card's own title/company/location spans without picking up a nested
  // icon's or badge's text by accident.
  const ownText = (el) =>
    [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join("")
      .replace(/\s+/g, " ")
      .trim();

  // ==========================================================================
  // Reading one card
  // ==========================================================================

  // Every "Dismiss {title} job" button on the page, deduplicated by the
  // card it names — more than one such button could in principle share a
  // card (it does not today), so the dedupe is by element, not by count.
  function cardsIn(root) {
    const buttons = [...root.querySelectorAll("button")].filter((b) =>
      DISMISS_BUTTON.test((b.getAttribute("aria-label") || b.textContent || "").trim())
    );
    const clickables = new Set();
    for (const b of buttons) {
      const clickable = b.closest(CLICKABLE);
      if (clickable) clickables.add(clickable);
    }
    return [...clickables];
  }

  // The title: the first SPAN carrying its own text, badge suffix stripped.
  // LinkedIn renders the title twice back to back — once in a longer,
  // screen-reader-oriented span ("Data Engineer (Verified job)"), once plain
  // — but cleaning the badge off either one lands on the same text, so only
  // the first is needed.
  function titleOf(card) {
    for (const span of card.querySelectorAll("span")) {
      const text = ownText(span);
      if (text) return text.replace(TITLE_BADGE, "").trim();
    }
    return textOf(card.querySelector("span")) || null;
  }

  // Company and location: the first two <p> paragraphs with their own text,
  // skipping any that are just a status word rather than real content.
  function companyAndLocationOf(card) {
    const paras = [...card.querySelectorAll("p")]
      .map((p) => ownText(p))
      .filter((t) => t && !STATUS_WORDS.test(t));
    return { company: paras[0] || null, location: paras[1] || null };
  }

  function readCard(card, index) {
    const title = titleOf(card);
    if (!title) return null; // not a job card (or not rendered yet)

    const { company, location } = companyAndLocationOf(card);

    return {
      index,
      source: "linkedin",
      title,
      company: company || null,
      location: location || null,
      // No card carries a link that resolves as the job's own page — see the
      // header comment. The real address is only known once a card has
      // actually been read; readInPane reports it as applyUrl/url, the same
      // choice background.js's addCapture/saveJob and sidepanel.js's
      // addDetail already make for ZipRecruiter.
      href: null,
      key: `${title}␟${company}␟${location}`,
      foundAt: new Date().toISOString()
    };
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
        onRecommendPage: location.pathname.startsWith("/jobs/search-results"),
        signedOut: false, // search works signed out, on linkedin.com itself
        ...extra
      }
    });
  }

  function scan(root = document) {
    let fresh = 0;
    for (const card of cardsIn(root)) {
      if (found.size >= MAX_CANDIDATES) break;
      // One oddly-shaped card (a layout LinkedIn hasn't been seen in yet,
      // signed out, an ad slot that slipped past the Dismiss-button filter)
      // must not abort the whole scan — skip just that card.
      let job;
      try {
        job = readCard(card, found.size + 1);
      } catch (err) {
        console.warn("[content-linkedin] skipped a card that failed to read", err);
        continue;
      }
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
  // ==========================================================================

  // LinkedIn paginates this list with numbered page buttons ("Page 1",
  // "Page 2", …), not a single "next" control — confirmed live; a selector
  // built around the latter never matches anything, so paging silently
  // stopped after the first page's ~25 cards. The current page is the one
  // carrying aria-current="true"; the next one is "Page {n+1}".
  const PAGE_BUTTON = /^page (\d+)$/i;

  const isDisabled = (el) =>
    el.matches(":disabled") ||
    el.getAttribute("aria-disabled") === "true" ||
    /\bdisabled\b/i.test(el.getAttribute("class") || "");

  function nextPageButton() {
    const pages = [...document.querySelectorAll("button")]
      .map((b) => ({ el: b, n: Number(PAGE_BUTTON.exec((b.getAttribute("aria-label") || "").trim())?.[1]) }))
      .filter((p) => p.n);
    const current = pages.find((p) => p.el.getAttribute("aria-current") === "true");
    if (!current) return null;
    return pages.find((p) => p.n === current.n + 1)?.el || null;
  }

  function clickNext() {
    const next = nextPageButton();
    if (!next || isDisabled(next)) {
      status({ lastPage: true });
      return { ok: true, clicked: false, url: location.href };
    }

    status({ paging: true });
    const url = location.href;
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
    if (!streaming) {
      streaming = true;
      observer = new MutationObserver(() => scheduleScan());
      observer.observe(document.body, { childList: true, subtree: true });
    }

    scan();
    status({ started: true });

    return { ok: true, total: found.size, url: location.href };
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
  // The detail pane
  //
  // Shared by SCRAPE_DETAIL (a direct /jobs/view/ visit, if one ever happens)
  // and READ_PANE (the normal path — clicking a card in place).
  // ==========================================================================

  // The div around the "About the job" heading two levels up — confirmed
  // live: that div's own text length matched the full posting exactly, where
  // one level further up pulled in "About the company" and more alongside it.
  function descriptionBox() {
    const heading = [...document.querySelectorAll("h1, h2, h3")].find((h) => ABOUT_HEADING.test(textOf(h)));
    const box = heading?.parentElement?.parentElement;
    return box && textOf(box).length > textOf(heading).length ? box : null;
  }

  // The real external address, decoded from the "Apply on company website"
  // link's own href — see the header comment. Null when the posting is Easy
  // Apply instead (no such link; nothing external to decode).
  function applyUrlOf() {
    const link = document.querySelector(APPLY_LINK);
    if (!link) return null;
    try {
      return new URL(link.getAttribute("href"), location.href).searchParams.get("url") || null;
    } catch {
      return null;
    }
  }

  function easyApplyOnly() {
    return !document.querySelector(APPLY_LINK) && [...document.querySelectorAll("button")].some((b) => EASY_APPLY.test(textOf(b)));
  }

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

  function readDetail(readFrom) {
    const box = descriptionBox();
    const applyUrl = applyUrlOf();
    return {
      ok: true,
      url: location.href,
      applyUrl,
      easyApply: !applyUrl && easyApplyOnly(),
      readFrom,
      ready: true,
      isLinkedIn: false, // this posting IS the page read, not an origin link to another one
      originHref: null,
      originText: null,
      descriptionHtml: box ? box.outerHTML : null,
      descriptionText: box ? textOf(box) : null,
      descriptionFound: !!box
    };
  }

  async function scrapeDetail() {
    const ready = await waitForAny(["h1, h2, h3", APPLY_LINK]);
    if (!ready) return { ok: false, error: "the job detail never rendered" };
    return readDetail("page");
  }

  // ==========================================================================
  // Reading a card's description in place
  // ==========================================================================

  const PANE_CLICK_MS = 8000;
  const SETTLE_MS = 2500;

  function cardForKey(key) {
    for (const card of cardsIn(document)) {
      const job = readCard(card, 0);
      if (job && job.key === key) return card;
    }
    return null;
  }

  async function waitUntil(test, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = test();
      if (hit || Date.now() >= deadline) return hit || null;
      await sleep(150);
    }
  }

  // Cancels the browser's own default action for the click (which would
  // follow a real link if the card happened to carry one) once LinkedIn's
  // own handler has had it — the same technique content-ziprecruiter.js
  // uses, so a card click only ever does what LinkedIn's script does with
  // it: swap the right-hand pane.
  function clickInPlace(el) {
    const cancel = (e) => e.preventDefault();
    window.addEventListener("click", cancel, { once: true });
    try {
      el.click();
    } finally {
      window.removeEventListener("click", cancel);
    }
  }

  async function readInPane(key) {
    const card = cardForKey(key);
    if (!card) return { ok: false, error: "the job is not on the search page showing now — press Start again for it" };

    const beforeBox = descriptionBox();
    const before = beforeBox ? textOf(beforeBox) : null;
    const changed = () => {
      const now = descriptionBox();
      const text = now ? textOf(now) : null;
      return text && text !== before ? now : null;
    };

    card.scrollIntoView({ block: "center" });
    clickInPlace(card);
    let shown = await waitUntil(changed, PANE_CLICK_MS);
    // Unchanged: the pane showing all along may already be this job's — the
    // first card, which the page can show unasked.
    if (!shown) shown = descriptionBox();

    if (!shown) {
      return {
        ok: false,
        error: before
          ? "clicking the job's card did not change the right-hand pane"
          : "no job description appeared in the right-hand pane after clicking the job's card"
      };
    }

    // The description box, the Apply/"Apply on company website" link and the
    // Easy Apply button do not all land in the same render — reading right
    // after the description itself changes risks catching the *previous*
    // job's still-stale apply link. Settled once two reads of the whole
    // detail, SETTLE_MS apart, report the same apply address.
    let last = readDetail("pane");
    const deadline = Date.now() + SETTLE_MS * 4;
    for (;;) {
      await sleep(SETTLE_MS);
      const now = readDetail("pane");
      if (now.applyUrl === last.applyUrl && now.easyApply === last.easyApply && now.descriptionText === last.descriptionText) {
        return now;
      }
      last = now;
      if (Date.now() >= deadline) return now;
    }
  }

  // ==========================================================================

  // A synchronous handler that throws never calls sendResponse at all — the
  // sender's chrome.tabs.sendMessage is then left to time out or reject with
  // Chrome's own generic "message port closed" text, which never reaches a
  // job's own row as a readable error; it just looks like nothing happened.
  // Every case below that can touch the live DOM goes through this so a
  // failure is always a real { ok: false, error } instead of a silent hang.
  const guard = (fn) => {
    try {
      return fn();
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case "SCRAPE_DETAIL":
        scrapeDetail().then(sendResponse, (err) =>
          sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;

      case "READ_PANE":
        readInPane(String(msg.key || "")).then(sendResponse, (err) =>
          sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;

      case "PING":
        sendResponse(guard(() => ({ ok: true, url: location.href, streaming, total: found.size, keys: [...found.keys()] })));
        return false;

      case "START_STREAM":
        sendResponse(guard(start));
        return false;

      case "NEXT_PAGE":
        sendResponse(guard(clickNext));
        return false;

      case "STOP_STREAM":
        sendResponse(guard(stop));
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
