// One-time: carries an existing `jobsaver.db` (node:sqlite, see the old
// db.js -- kept in git history, not deleted, purely as this migration's
// reference) into the new JSON store (store.js). Safe to run more than
// once: it only ever adds rows that aren't already in the target store by
// id, so re-running after an interrupted run picks up where it left off
// rather than duplicating anything.
//
//   npm run migrate-sqlite
//
// Reads config.dbFile, writes into config.storeDir. Does not touch or
// delete the old .db file -- remove it yourself once you've confirmed the
// server is happy running on the JSON store.

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { Store } from './store.js';

if (!fs.existsSync(config.dbFile)) {
  console.log(`[migrate] no SQLite file at ${config.dbFile} -- nothing to migrate`);
  process.exit(0);
}

const db = new DatabaseSync(config.dbFile, { readOnly: true });
const store = new Store(config.storeDir);

function already(set, id) {
  return set.has(id);
}

const existingUsers = new Set(store.listUsers().map((u) => u.id));
const users = db.prepare('SELECT * FROM users ORDER BY id ASC').all();
for (const u of users) {
  if (already(existingUsers, u.id)) continue;
  store.users.set(u.id, {
    id: u.id,
    name: u.name,
    auto: Boolean(u.auto),
    sheet_web_app_url: u.sheet_web_app_url || '',
    sheet_url: u.sheet_url || '',
    sheet_tab_name: u.sheet_tab_name || 'Sheet1',
    sheet_region: u.sheet_region || '',
    sheet_applicant: u.sheet_applicant || '',
    sheet_secret: u.sheet_secret || '',
    sheet_role: u.sheet_role || '',
    gpt_prompt: u.gpt_prompt || '',
    master_resume: u.master_resume || '',
    master_resume_mode: u.master_resume_mode || 'use',
    resume_style: u.resume_style || '',
    summary: u.summary || '',
    created_at: u.created_at,
  });
  store.writeUser(store.users.get(u.id));
  store.meta.nextUserId = Math.max(store.meta.nextUserId, u.id + 1);
}

const existingRecords = new Set([...store.records.keys()]);
const records = db.prepare('SELECT * FROM records ORDER BY id ASC').all();
for (const r of records) {
  if (already(existingRecords, r.id)) continue;
  store.records.set(r.id, {
    id: r.id,
    company: r.company,
    job_title: r.job_title,
    job_url: r.job_url,
    status: r.status,
    sent_status: r.sent_status,
    sent_at: r.sent_at,
    mode: r.mode,
    dir_path: r.dir_path,
    job_des_path: r.job_des_path,
    cover_path: r.cover_path,
    resume_path: r.resume_path,
    resume_docx_path: r.resume_docx_path,
    error: r.error,
    created_at: r.created_at,
    decided_at: r.decided_at,
    ats_score: r.ats_score,
    user_id: r.user_id,
  });
  store.writeRecord(store.records.get(r.id));
  store.meta.nextRecordId = Math.max(store.meta.nextRecordId, r.id + 1);
}

for (const d of db.prepare('SELECT * FROM drafts').all()) {
  store.writeDraft(d.record_id, { job_des: d.job_des, cover: d.cover, resume: d.resume });
}

for (const s of db.prepare('SELECT * FROM sheet_sends').all()) {
  let map = store.sheetSends.get(s.record_id);
  if (!map) {
    map = new Map();
    store.sheetSends.set(s.record_id, map);
  }
  map.set(s.user_id, s.sent_at);
  store.writeSheetSends(s.record_id);
}

for (const h of db.prepare('SELECT * FROM hidden_rows').all()) {
  let set = store.hiddenRows.get(h.record_id);
  if (!set) {
    set = new Set();
    store.hiddenRows.set(h.record_id, set);
  }
  set.add(h.user_id);
  store.writeHiddenRows(h.record_id);
}

const existingSends = new Set(store.recruiterSends.map((s) => s.id));
for (const s of db.prepare('SELECT * FROM recruiter_sends ORDER BY id ASC').all()) {
  if (already(existingSends, s.id)) continue;
  store.recruiterSends.push(s);
  store.writeMeta();
}
store.meta.nextRecruiterSendId = Math.max(
  store.meta.nextRecruiterSendId,
  ...store.recruiterSends.map((s) => s.id + 1),
  1,
);

for (const key of ['sheet_web_app_url', 'sheet_url', 'sheet_tab_name', 'sheet_secret']) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (row && !store.getSetting(key)) store.setSetting(key, row.value);
}

store.writeMeta();
db.close();

console.log(
  `[migrate] carried over ${users.length} user(s), ${records.length} record(s) into ${config.storeDir}`,
);
