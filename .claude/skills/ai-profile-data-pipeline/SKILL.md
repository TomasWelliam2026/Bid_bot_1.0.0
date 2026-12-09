---
name: ai-profile-data-pipeline
description: Keeping business logic, user/bid-profile data, and AI (LLM) calls in the long-lived desktop app process instead of a Chrome MV3 extension's service worker — because MV3 workers can be killed mid-operation with no recovery — while the extension stays a pure mechanical executor (click, scrape, type into a real AI chat tab) reached through a bidirectional request channel. Use for any app that pairs a browser extension with AI-generated, per-profile content.
metadata:
  type: reference
---

# AI + profile-data pipeline: app-owned, extension-mechanical

## The failure this prevents

A Chrome MV3 extension's background script is a **service worker**, not a
persistent process. Chrome can and does kill it mid-operation — mid-`fetch`,
mid-`await` — with zero recovery and no event the script can catch to clean
up. If the extension owns "fetch this profile → build an LLM prompt → call
the LLM API → save the result," a worker recycle during any of those steps
silently abandons the whole operation. The user sees a hang with no error,
indistinguishable from the app being broken, because *nothing failed in a
way anything could report*.

The Node/Electron host process the extension talks to has no such lifecycle.
The fix is structural, not defensive: **move every step except the one that
truly requires a live browser tab into the long-lived process**, and make
the browser extension a thin, stateless executor for that one step.

## Where to draw the line

| Responsibility | Lives in |
|---|---|
| Fetch/update profile data from your backend/collector | **App** — it was always a plain HTTP call; it never needed a browser |
| Build the LLM prompt from profile + job/page data | **App** |
| Call the LLM via a direct API key | **App** — a plain `fetch` to the provider's REST endpoint, no browser involved |
| Call the LLM via "the user's own logged-in chat tab" (no API key) | **Extension** — this is the one step that genuinely requires a real browser tab, because the session cookie lives there |
| Render final output (e.g. build resume HTML from a template + AI text) | **App** — template files ship alongside the app; no browser needed to read/render them |
| Save the final result back to your backend | **App** |
| Scrape a page, click a button, read a DOM element, type into a chat input | **Extension** — genuinely mechanical, no business logic |
| Decide *which* profiles/items to iterate over in an automated run loop | Either, per your own scope — this is control flow, not business data, and can stay in the extension's run loop if it only calls back into the app for the generation step itself |

The dividing question for any given piece of logic: **"does this need
`chrome.tabs`/`chrome.scripting`/a real DOM, or is it just data + an HTTP
call?"** Only the former belongs in the extension.

## The reverse-direction request channel

The app → extension channel ("do this mechanical thing") already exists in
any bridge (see [[extension-bridge-protocol]]). This pattern needs the
**opposite** direction too: the extension, mid-automation, asks the app to
do the business-logic step and waits for a finished answer.

```
ext → app:  { type: "appRequest", reqId, payload: { type: "GENERATE_CONTENT", profileId, context } }
app → ext:  { type: "appReply",   reqId, value: { ok: true, html, meta } | { ok: false, error } }
```

Implementation is the mirror image of the forward channel: same
reqId/pending-map pattern, same bounded-but-generous timeout (minutes, not
seconds — an LLM call can legitimately take a while), same `AbortSignal`
wiring so a user-initiated Stop doesn't leave the extension's caller hanging
until the raw timeout fires.

For the one step that *does* need a real tab (the "use my own chat session"
method), the app calls back into the extension through the **existing**
forward channel — a message like `{ type: "CHATGPT_TAB_RUN", prompt,
sessionMode, timeoutMs }` whose handler does nothing but drive the real tab
(type the prompt, wait for the reply, read it back) and return the raw
text. This handler should stay exactly as "dumb" as a content-script click
handler — no prompt construction, no response parsing, no profile
knowledge. It is given a finished prompt string and returns a finished
reply string.

## Settings migration, not duplication

Once the app owns these settings (API key, model choice, preferred method),
don't make the user re-enter them. On first read, if the app's own settings
store doesn't have them yet, pull them once from wherever they used to live
(typically a browser profile's own `chrome.storage.local`, reachable through
the same storage-proxy channel every bridge already has — see
[[extension-bridge-protocol]]). Store secrets (API keys) through your
platform's secure-storage primitive (Electron's `safeStorage`, or
equivalent), not plaintext JSON.

## Why this isn't "just move everything, including the run loop"

Resist over-centralizing: the *iteration* — which items a feed/crawl loop
decides to process, in what order, with what pacing — is naturally
browser-side state (it's reacting to what's on the page right now). Forcing
every iteration decision through a round trip to the app adds latency and a
new failure mode (the app process briefly unreachable stalls page-level
automation that didn't need to stall) for no robustness gain, since the
*iteration itself* never touches an LLM or persists data. Move exactly the
steps that are vulnerable to the MV3-kill failure mode or that are "just
data" — not everything adjacent to them.

## Verification checklist when porting this pattern

- Kill/reload the extension's service worker **during** a generation call
  (not before it) and confirm the app-side operation completes anyway and
  the extension's pending `appRequest` either still resolves on reconnect
  or fails with a clear, user-visible error — never a silent hang.
- Confirm the exact same generation code path produces identical output via
  both the direct-API-key method and the browser-tab method — they should
  diverge only at the "get text from the LLM" step, nothing upstream or
  downstream of it.
- Confirm settings entered once (in whichever UI surface — app window or
  extension side panel) are visible from the other surface without a
  restart, since both now read/write the same store via the storage proxy.

## Related skills

- [[extension-bridge-protocol]] — the wire format both the forward and
  reverse request channels are built from.
- [[browser-profile-control]] — why the extension exists at all (to reach a
  real, already-logged-in browser session) even after this split.
- [[readiness-splash-gate]] — the "AI settings configured" / "profile
  linked" checks this pipeline's settings naturally feed into.
