import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** Same two field maps `db.js` used, kept identical so a patch body written
 *  against the old SQLite store needs no changes here. */
const USER_PATCH_FIELDS = {
  name: 'name',
  auto: 'auto',
  applicant: 'sheet_applicant',
  country: 'sheet_region',
  role: 'sheet_role',
  prompt: 'gpt_prompt',
  masterResume: 'master_resume',
  masterResumeMode: 'master_resume_mode',
  resumeStyle: 'resume_style',
  summary: 'summary',
};

const SHEET_SETTINGS_FIELDS = {
  webAppUrl: 'sheet_web_app_url',
  sheetUrl: 'sheet_url',
  sheetTabName: 'sheet_tab_name',
  secret: 'sheet_secret',
};

const USER_DEFAULTS = {
  auto: true,
  sheet_web_app_url: '',
  sheet_url: '',
  sheet_tab_name: 'Sheet1',
  sheet_region: '',
  sheet_applicant: '',
  sheet_secret: '',
  sheet_role: '',
  gpt_prompt: '',
  master_resume: '',
  master_resume_mode: 'use',
  resume_style: '',
  summary: '',
};

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readDir(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

/**
 * Drop-in replacement for `db.js`'s `Store` -- same public methods, same
 * shapes in and out -- backed by one JSON file per record/user/send instead
 * of SQLite. Everything is also kept in memory (these archives are small:
 * tens of thousands of records at most) so reads never touch disk; every
 * mutating call writes its one changed file synchronously before returning,
 * so a crash right after a response went out never loses that write.
 *
 * Layout under `dir`:
 *   meta.json              -- { nextRecordId, nextUserId, nextRecruiterSendId }
 *   settings.json          -- { [key]: value }
 *   records/<id>.json      -- one record (drafts live apart, see below)
 *   drafts/<id>.json       -- { job_des, cover, resume } while a record is pending
 *   users/<id>.json        -- one tab/profile
 *   recruiter_sends/<id>.json
 *   sheet_sends/<recordId>.json   -- { [userId]: sentAtIso }
 *   hidden_rows/<recordId>.json   -- [userId, ...]
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });

    this.meta = readJson(this.metaFile(), { nextRecordId: 1, nextUserId: 1, nextRecruiterSendId: 1 });
    this.settings = readJson(this.settingsFile(), {});

    this.records = new Map();
    for (const name of readDir(this.recordsDir())) {
      const record = readJson(path.join(this.recordsDir(), name));
      if (record) this.records.set(record.id, record);
    }

    this.users = new Map();
    for (const name of readDir(this.usersDir())) {
      const user = readJson(path.join(this.usersDir(), name));
      if (user) this.users.set(user.id, user);
    }

    this.recruiterSends = [];
    for (const name of readDir(this.recruiterSendsDir())) {
      const send = readJson(path.join(this.recruiterSendsDir(), name));
      if (send) this.recruiterSends.push(send);
    }

    this.sheetSends = new Map(); // recordId -> Map(userId -> sentAt)
    for (const name of readDir(this.sheetSendsDir())) {
      const recordId = Number(name.replace(/\.json$/, ''));
      const value = readJson(path.join(this.sheetSendsDir(), name), {});
      this.sheetSends.set(recordId, new Map(Object.entries(value).map(([k, v]) => [Number(k), v])));
    }

    this.hiddenRows = new Map(); // recordId -> Set(userId)
    for (const name of readDir(this.hiddenRowsDir())) {
      const recordId = Number(name.replace(/\.json$/, ''));
      const value = readJson(path.join(this.hiddenRowsDir(), name), []);
      this.hiddenRows.set(recordId, new Set(value));
    }

    this.ensureSeedDefaults();
  }

  /** A fresh install has no sheet secret yet -- give it one, the same as
   *  `db.js` did for a brand-new archive. An existing one (migrated from the
   *  SQLite file, see `migrate-sqlite.js`) already has it set. */
  ensureSeedDefaults() {
    if (!this.settings.sheet_secret) {
      this.settings.sheet_secret = randomBytes(16).toString('hex');
      this.settings.sheet_tab_name = this.settings.sheet_tab_name || 'Sheet1';
      this.writeSettings();
    }
  }

  // --- paths ---------------------------------------------------------------
  metaFile() { return path.join(this.dir, 'meta.json'); }
  settingsFile() { return path.join(this.dir, 'settings.json'); }
  recordsDir() { return path.join(this.dir, 'records'); }
  draftsDir() { return path.join(this.dir, 'drafts'); }
  usersDir() { return path.join(this.dir, 'users'); }
  recruiterSendsDir() { return path.join(this.dir, 'recruiter_sends'); }
  sheetSendsDir() { return path.join(this.dir, 'sheet_sends'); }
  hiddenRowsDir() { return path.join(this.dir, 'hidden_rows'); }

  writeMeta() { writeJson(this.metaFile(), this.meta); }
  writeSettings() { writeJson(this.settingsFile(), this.settings); }
  writeRecord(record) { writeJson(path.join(this.recordsDir(), `${record.id}.json`), record); }
  writeUser(user) { writeJson(path.join(this.usersDir(), `${user.id}.json`), user); }
  writeDraft(id, draft) { writeJson(path.join(this.draftsDir(), `${id}.json`), draft); }
  deleteDraftFile(id) { fs.rmSync(path.join(this.draftsDir(), `${id}.json`), { force: true }); }
  deleteRecordFile(id) { fs.rmSync(path.join(this.recordsDir(), `${id}.json`), { force: true }); }
  deleteUserFile(id) { fs.rmSync(path.join(this.usersDir(), `${id}.json`), { force: true }); }
  writeSheetSends(recordId) {
    const map = this.sheetSends.get(recordId);
    const file = path.join(this.sheetSendsDir(), `${recordId}.json`);
    if (!map || map.size === 0) return fs.rmSync(file, { force: true });
    writeJson(file, Object.fromEntries(map));
  }
  writeHiddenRows(recordId) {
    const set = this.hiddenRows.get(recordId);
    const file = path.join(this.hiddenRowsDir(), `${recordId}.json`);
    if (!set || set.size === 0) return fs.rmSync(file, { force: true });
    writeJson(file, [...set]);
  }

  /* --- settings ------------------------------------------------------------ */

  getSetting(key, fallback = null) {
    return key in this.settings ? this.settings[key] : fallback;
  }

  setSetting(key, value) {
    this.settings[key] = String(value);
    this.writeSettings();
  }

  /* --- sheet settings -------------------------------------------------------- */

  getSheetSettings() {
    return {
      webAppUrl: this.getSetting('sheet_web_app_url', ''),
      sheetUrl: this.getSetting('sheet_url', ''),
      sheetTabName: this.getSetting('sheet_tab_name', 'Sheet1'),
      secret: this.getSetting('sheet_secret', ''),
    };
  }

  updateSheetSettings(patch) {
    for (const [key, settingKey] of Object.entries(SHEET_SETTINGS_FIELDS)) {
      if (key in patch) this.setSetting(settingKey, patch[key]);
    }
    return this.getSheetSettings();
  }

  /* --- records --------------------------------------------------------------- */

  insert({ company, jobTitle, jobUrl, status, mode, createdAt, sent = false, userId = null, atsScore = null }) {
    const at = createdAt || new Date().toISOString();
    const id = this.meta.nextRecordId++;
    this.writeMeta();
    const record = {
      id,
      company,
      job_title: jobTitle,
      job_url: jobUrl || null,
      status,
      sent_status: sent ? 'sent' : 'unsent',
      sent_at: sent ? at : null,
      mode,
      dir_path: null,
      job_des_path: null,
      cover_path: null,
      resume_path: null,
      resume_docx_path: null,
      generated_docx_path: null,
      generated_pdf_path: null,
      generated_cover_docx_path: null,
      generated_cover_pdf_path: null,
      error: null,
      created_at: at,
      decided_at: null,
      ats_score: atsScore || null,
      user_id: userId,
    };
    this.records.set(id, record);
    this.writeRecord(record);
    return id;
  }

  saveDraft(id, { job_des, cover, resume }) {
    const store = (value) => {
      if (value === undefined || value === null || value === '') return null;
      return typeof value === 'string' ? value : JSON.stringify(value);
    };
    this.writeDraft(id, { job_des: store(job_des), cover: store(cover), resume: store(resume) });
  }

  getDraft(id) {
    const row = readJson(path.join(this.draftsDir(), `${id}.json`));
    if (!row) return null;
    const restore = (value) => {
      if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    };
    return { job_des: restore(row.job_des), cover: restore(row.cover), resume: restore(row.resume) };
  }

  dropDraft(id) {
    this.deleteDraftFile(id);
  }

  markSaved(id, { dir, files }) {
    const record = this.records.get(id);
    if (!record) return null;
    Object.assign(record, {
      status: 'saved',
      dir_path: dir,
      job_des_path: files.job_des || null,
      cover_path: files.cover || null,
      resume_path: files.resume || null,
      resume_docx_path: files.resume_docx || null,
      generated_docx_path: files.generated_docx || null,
      generated_pdf_path: files.generated_pdf || null,
      generated_cover_docx_path: files.generated_cover_docx || null,
      generated_cover_pdf_path: files.generated_cover_pdf || null,
      error: null,
      decided_at: new Date().toISOString(),
    });
    this.writeRecord(record);
    return this.get(id);
  }

  markSent(id, sent = true, userId = null) {
    const record = this.records.get(id);
    if (!record) return null;
    const at = sent ? new Date().toISOString() : null;

    if (userId == null || userId === record.user_id) {
      record.sent_status = sent ? 'sent' : 'unsent';
      record.sent_at = at;
      this.writeRecord(record);
    } else {
      let map = this.sheetSends.get(id);
      if (sent) {
        if (!map) {
          map = new Map();
          this.sheetSends.set(id, map);
        }
        map.set(userId, at);
      } else if (map) {
        map.delete(userId);
      }
      this.writeSheetSends(id);
    }
    return this.get(id);
  }

  hideFor(id, userId) {
    const sends = this.sheetSends.get(id);
    if (sends) {
      sends.delete(userId);
      this.writeSheetSends(id);
    }
    let hidden = this.hiddenRows.get(id);
    if (!hidden) {
      hidden = new Set();
      this.hiddenRows.set(id, hidden);
    }
    hidden.add(userId);
    this.writeHiddenRows(id);
    return this.get(id);
  }

  withTabData(rows) {
    return rows.map((row) => ({
      ...row,
      sheet_sends: [...(this.sheetSends.get(row.id)?.entries() ?? [])]
        .map(([user_id, sent_at]) => ({ user_id, sent_at }))
        .sort((a, b) => (a.sent_at > b.sent_at ? 1 : -1)),
      hidden_for: [...(this.hiddenRows.get(row.id) ?? [])],
    }));
  }

  markRejected(id) {
    const record = this.records.get(id);
    if (!record) return null;
    record.status = 'rejected';
    record.decided_at = new Date().toISOString();
    this.writeRecord(record);
    return this.get(id);
  }

  markFailed(id, message) {
    const record = this.records.get(id);
    if (!record) return null;
    record.status = 'failed';
    record.error = String(message).slice(0, 500);
    record.decided_at = new Date().toISOString();
    this.writeRecord(record);
    return this.get(id);
  }

  get(id) {
    const record = this.records.get(id);
    return record ? this.withTabData([record])[0] : null;
  }

  list({ status, limit = 200, order = 'desc' } = {}) {
    let rows = [...this.records.values()];
    if (status) rows = rows.filter((r) => r.status === status);
    rows.sort((a, b) => (order === 'asc' ? a.id - b.id : b.id - a.id));
    if (limit > 0) rows = rows.slice(0, limit);
    return this.withTabData(rows);
  }

  findByJob(company, jobTitle, userId) {
    const byTab = userId !== undefined;
    const c = String(company).trim().toLowerCase();
    const t = String(jobTitle).trim().toLowerCase();
    let best = null;
    for (const record of this.records.values()) {
      if (String(record.company).trim().toLowerCase() !== c) continue;
      if (String(record.job_title).trim().toLowerCase() !== t) continue;
      if (byTab && record.user_id !== userId) continue;
      if (!best || record.id > best.id) best = record;
    }
    return best;
  }

  remove(id) {
    const record = this.get(id);
    if (!record) return null;
    this.deleteDraftFile(id);
    this.sheetSends.delete(id);
    fs.rmSync(path.join(this.sheetSendsDir(), `${id}.json`), { force: true });
    this.hiddenRows.delete(id);
    fs.rmSync(path.join(this.hiddenRowsDir(), `${id}.json`), { force: true });
    this.records.delete(id);
    this.deleteRecordFile(id);
    return record;
  }

  removeAll() {
    const records = [...this.records.values()];
    for (const record of records) this.remove(record.id);
    return records;
  }

  counts() {
    const counts = { total: 0, pending: 0, saved: 0, rejected: 0, failed: 0 };
    for (const record of this.records.values()) {
      counts[record.status] = (counts[record.status] || 0) + 1;
      counts.total += 1;
    }
    return counts;
  }

  /* --- users ------------------------------------------------------------------ */

  listUsers() {
    return [...this.users.values()].sort((a, b) => a.id - b.id);
  }

  getUser(id) {
    return this.users.get(id) || null;
  }

  getUserByName(name) {
    const trimmed = String(name || '').trim().toLowerCase();
    if (!trimmed) return null;
    for (const user of this.users.values()) {
      if (user.name.trim().toLowerCase() === trimmed) return user;
    }
    return null;
  }

  createUser(name, { auto = true } = {}) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('a tab needs a name');
    if (this.getUserByName(trimmed)) throw new Error(`a tab named "${trimmed}" already exists`);
    const id = this.meta.nextUserId++;
    this.writeMeta();
    const user = {
      ...USER_DEFAULTS,
      id,
      name: trimmed,
      auto,
      sheet_applicant: trimmed,
      sheet_region: trimmed,
      created_at: new Date().toISOString(),
    };
    this.users.set(id, user);
    this.writeUser(user);
    return user;
  }

  findOrCreateUser(name, opts = {}) {
    const existing = this.getUserByName(name);
    if (existing) return existing;
    return this.createUser(name, opts);
  }

  addRecruiterSend(send) {
    const text = (value) => String(value ?? '');
    const id = this.meta.nextRecruiterSendId++;
    this.writeMeta();
    const row = {
      id,
      email_address: text(send.email_address),
      company_name: text(send.company_name),
      email_title: text(send.email_title),
      email_content: text(send.email_content),
      arrived_date: text(send.arrived_date),
      subject: text(send.subject),
      body: text(send.body),
      profile_id: Number.isInteger(send.profile_id) ? send.profile_id : null,
      profile_name: text(send.profile_name),
      sent_at: text(send.sent_at) || new Date().toISOString(),
    };
    this.recruiterSends.push(row);
    writeJson(path.join(this.recruiterSendsDir(), `${id}.json`), row);
    return row;
  }

  listRecruiterSends() {
    return [...this.recruiterSends].sort((a, b) => (a.sent_at < b.sent_at ? 1 : a.sent_at > b.sent_at ? -1 : b.id - a.id));
  }

  updateUser(id, patch) {
    const user = this.users.get(id);
    if (!user) return null;
    for (const [key, column] of Object.entries(USER_PATCH_FIELDS)) {
      if (!(key in patch)) continue;
      user[column] = key === 'auto' ? Boolean(patch[key]) : String(patch[key] ?? '');
    }
    this.writeUser(user);
    return user;
  }

  countRecordsForUser(id) {
    let n = 0;
    for (const record of this.records.values()) if (record.user_id === id) n += 1;
    return n;
  }

  deleteUser(id) {
    for (const [recordId, map] of this.sheetSends) {
      if (map.delete(id)) this.writeSheetSends(recordId);
    }
    for (const [recordId, set] of this.hiddenRows) {
      if (set.delete(id)) this.writeHiddenRows(recordId);
    }
    this.users.delete(id);
    this.deleteUserFile(id);
  }

  close() {
    // Everything is written synchronously as it changes -- nothing to flush.
  }
}
