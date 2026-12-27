// Server-owned resume/cover-letter generation -- ported from Bid_bot_1.0.0's
// desktop-app/src/bid-profiles.js (see .claude/skills/ai-profile-data-pipeline).
// The extension never calls ChatGPT itself: it sends a GENERATE_CONTENT
// appRequest (installId, profileId/name, job description text) over the
// socket ext-link-server.js manages, and gets back the model's raw reply as
// text. This is what lets the API key live only on the server (the user's
// explicit requirement) and survives an MV3 service-worker restart mid-call
// (the server process has no such lifecycle).
//
// This module does NOT parse the reply into resume/cover-letter fields --
// that structured-JSON contract (name/title/contact/resume{...}/cover_letter)
// belongs to jobright-monitor/background.js's parseModelAnswer/buildResumeHtml,
// which also need the profile's local resume-style template to render it.
// Splitting the two correctly: this module gets the raw text that the exact
// same prompt background.js used to send would have produced; the extension
// still owns turning that text into a filed resume.

// Identical to jobright-monitor/background.js's own DEFAULT_PROMPT -- keep
// these two in sync; this is the one the extension's parseModelAnswer/
// buildResumeHtml are written against.
const DEFAULT_PROMPT = [
  'You are an expert resume writer. Given the job description and the master',
  'resume below, write a tailored resume and a cover letter for the job.',
  'Use only experience found in the master resume -- never invent employers,',
  'titles, dates or achievements.',
  '',
  'Return ONLY this JSON object, no prose and no code fence, in exactly this form:',
  '',
  '{',
  '  "name": "Full name",',
  '  "title": "Headline title",',
  '  "contact": {',
  '    "email": "email",',
  '    "phone": "phone",',
  '    "linkedin": "https://linkedin.com/in/...",',
  '    "location": "City, ST ZIP"',
  '  },',
  '  "resume": {',
  '    "summary": "one paragraph",',
  '    "skills": ["Label: a, b, c"],',
  '    "experience": [',
  '      {',
  '        "company": "Company",',
  '        "position": "Job title",',
  '        "location": "Location",',
  '        "duration": "Start - End",',
  '        "content": ["bullet", "bullet"]',
  '      }',
  '    ],',
  '    "education": [',
  '      { "degree": "Degree in field of study", "school": "School", "year": "Year" }',
  '    ]',
  '  },',
  '  "cover_letter": "the cover letter for this job, plain text",',
  '  "ATS_score": "how well this resume matches the job description, as a score out of 100"',
  '}',
  '',
  'experience holds one object per role, most recent first, 3 to 7 roles.',
  'education holds one object per degree. Add "certifications": ["Certification name"]',
  'inside "resume" only when the master resume lists any.',
  'Use double-quoted strings and keys. Plain text only -- no HTML, no markdown.',
].join('\n');

const FETCH_TIMEOUT_MS = 10 * 60 * 1000;

/** Builds the two chat messages the same way generateResume() in
 *  background.js used to -- system = the profile's own prompt (or the
 *  built-in default), user = the job description, with the master resume
 *  folded in under the same `=== ... ===` markers, unless the profile's
 *  master-resume mode is "none". */
export function buildMessages(profile, descriptionText) {
  const prompt = (profile.gpt_prompt || '').trim() || DEFAULT_PROMPT;
  const useMaster = profile.master_resume_mode !== 'none';
  const masterResume = useMaster ? (profile.master_resume || '').trim() : '';
  const userContent = masterResume
    ? `=== JOB DESCRIPTION ===\n${descriptionText || ''}\n\n=== MASTER RESUME ===\n${masterResume}`
    : descriptionText || '';
  return [
    { role: 'system', content: prompt },
    { role: 'user', content: userContent },
  ];
}

/** Direct OpenAI call -- the only path that needs an API key, which this
 *  module reads from the server's own settings, never from the extension. */
async function completeChatDirect(messages, { apiKey, model }) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: model || 'gpt-4o-mini', messages }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('the model returned an empty answer');
  return { text, model: data.model || model };
}

/** The "use my own ChatGPT tab" path -- the one step that genuinely needs a
 *  real browser, so it goes back down to the extension that asked for this
 *  generation in the first place, via the same socket, as a mechanical
 *  CHATGPT_TAB_RUN request (type a prompt into the tab, read the reply back
 *  -- see jobright-monitor/bridge.js/background.js's own CHATGPT_TAB_RUN
 *  case, already wired to answer this). */
async function completeChatViaTab(messages, settings, { makeAppRequest }) {
  // Split, not joined into one string: buildMessages' system message (the
  // profile's own prompt plus, when carried, its master resume) only needs
  // typing once per chat -- the extension's own askChatGptTab only sends it
  // on the message that actually starts a new one (a fresh batch tab every
  // 10 asks, or an explicit new session), and sends just the job description
  // on every other ask in that same chat. See askChatGptTab/
  // nextChatGptBatchTab in jobright-monitor/background.js.
  const instructions = messages.find((m) => m.role === 'system')?.content || '';
  const prompt = messages.find((m) => m.role === 'user')?.content || '';
  const reply = await makeAppRequest(
    {
      type: 'CHATGPT_TAB_RUN',
      instructions,
      prompt,
      sessionMode: settings.chatgptSession,
      modelLabel: settings.model,
      timeoutMs: FETCH_TIMEOUT_MS,
      batch: true,
    },
    { timeoutMs: FETCH_TIMEOUT_MS + 5000 },
  );
  if (reply?.stopped) throw new Error('generation was stopped');
  if (!reply?.ok) throw new Error(reply?.error || 'the ChatGPT tab gave no answer');
  // `files` is only present when ChatGPT's own reply included a generated,
  // downloadable file (e.g. a .docx from its code-interpreter tool) -- see
  // captureChatGptAttachments in jobright-monitor/background.js, which reads
  // the real file bytes back out of the tab rather than just its prose reply.
  return { text: reply.text, model: settings.model || 'chatgpt', files: reply.files || [] };
}

/**
 * Generates a resume + cover letter's raw text for one job description,
 * against one profile (a `users` row from store.js). `settings` is the
 * server's AI settings (apiKey, model, aiMethod). For `aiMethod === 'auto'`,
 * a tab round trip back to the requesting extension is needed -- pass
 * `makeAppRequest` (the server's own appRequest helper, see server.js) so
 * this module never has to know the wire format itself.
 */
export async function generateContent(profile, descriptionText, settings, tabCtx = null) {
  const messages = buildMessages(profile, descriptionText);
  return settings.aiMethod === 'auto'
    ? completeChatViaTab(messages, settings, tabCtx)
    : completeChatDirect(messages, settings);
}

/** Direct-API connectivity check, same shape as `testConnection` in the
 *  earlier extension-owned version -- used by the bot app's Server panel to
 *  confirm a newly-entered key/model actually works before it is saved. */
export async function testDirectConnection({ apiKey, model }) {
  await completeChatDirect([{ role: 'user', content: 'Reply with the single word OK.' }], { apiKey, model });
  return true;
}

// Text models, by family: gpt-…, chatgpt-…, and the o-series (o3, o4-mini) --
// identical to jobright-monitor/background.js's own WRITES_TEXT/NOT_FOR_WRITING/
// SNAPSHOT, kept in sync: these are real OpenAI API model ids (what the
// Direct API call method actually sends), not the labels ChatGPT's own web
// UI shows in its model picker (what the "extension's own ChatGPT tab"
// method matches against instead, via listChatGptModels in background.js) --
// the two are not interchangeable, confirmed live by a 400 from OpenAI when
// a ChatGPT-tab label ("GPT-6.2 Sol") was sent to this endpoint as a model id.
const WRITES_TEXT = /^(gpt-|chatgpt-|o\d)/i;
const NOT_FOR_WRITING =
  /audio|realtime|tts|transcribe|whisper|embedding|image|dall-e|moderation|search|instruct|computer-use|codex|sora|deep-research|-pro\b/i;
const SNAPSHOT = /-(\d{4}-\d{2}-\d{2}|\d{4})$/;

/** The real OpenAI API model ids a key can use -- backs the bot app's Model
 *  dropdown when its Method is "Direct API call". */
export async function listOpenAiModels(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('no API key is registered on this server yet');
  const res = await fetch('https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} \u2014 ${data?.error?.message || res.statusText}`);
  const all = Array.isArray(data?.data) ? data.data : [];
  const usable = all
    .filter((m) => typeof m?.id === 'string' && WRITES_TEXT.test(m.id) && !NOT_FOR_WRITING.test(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id));
  return usable.filter((m) => !SNAPSHOT.test(m.id)).map((m) => m.id);
}
