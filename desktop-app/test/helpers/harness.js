// This harness used to run one copy of the real job pipeline per test: the
// extension's background.js loaded by the desktop app's CDP-mode engine,
// driving a headless Chrome of its own against fake job boards. CDP mode
// (and the local ext-pairing socket) was removed -- see .claude plan
// remove-cdp-local-ext-pairing -- so startHarness below has nothing left to
// build against; it throws instead of silently hanging or crashing on a
// missing module.
//
// Business-logic coverage (dedup checks, resume generation, recruiter flow,
// …) that used to run through this harness is currently unavailable. Every
// test file that still imports this is marked { skip: '...' } at its
// top-level test() calls, pointing back here, rather than deleted or left
// to fail -- rewriting this onto a fake-backend + fake-paired-extension
// (extsrv) harness is a follow-up, not done in this pass.

const PROFILE = {
  id: 7,
  name: "US (JYZ)",
  sheet: { country: "US", role: "Data Engineer", applicant: "JYZ" },
  resume: { summary: "Hi,\n\nI'm a senior data engineer (Snowflake, Spark, Airflow).\nOpen to fully remote roles only." }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startHarness() {
  throw new Error(
    "CDP mode was removed (see .claude plan: remove-cdp-local-ext-pairing) -- " +
      "this harness needs rewriting onto an extsrv-based fake backend+extension; " +
      "business-logic coverage here is temporarily unavailable, not a real failure"
  );
}

module.exports = { startHarness, sleep, PROFILE };
