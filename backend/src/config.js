import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** backend/, regardless of the process's working directory. */
const backendRoot = fileURLToPath(new URL('..', import.meta.url));

const num = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
};

export const config = {
  port: num(process.env.PORT, 4500),

  /**
   * Address to bind. `0.0.0.0` is every interface on this machine, so the
   * dashboard running on another computer can reach the API -- bound to
   * loopback the server would only ever answer itself. Set HOST=127.0.0.1 to
   * keep it to this machine alone.
   */
  host: process.env.HOST || '0.0.0.0',

  /** Root of the archive. Documents land in {dataRoot}/{YYYY-MM-DD}/{company}/. */
  dataRoot: process.env.DATA_ROOT || 'D:/data',

  /** Where the JSON store (store.js) keeps its records/users/settings --
   *  the backend's own folder, not the archive (dataRoot, above, holds only
   *  the rendered PDFs/DOCX files `storage.js` produces). */
  storeDir: process.env.STORE_DIR || path.join(backendRoot, 'database', 'store'),

  /** Legacy SQLite file, read once by migrate-sqlite.js if present. */
  dbFile: process.env.DB_FILE || path.join(backendRoot, 'database', 'jobsaver.db'),

  /**
   * Shared secret a browser extension must present in its WebSocket `hello`
   * (see ext-link-server.js) before the server will relay anything to it.
   * Unset on first run, the server mints one itself and persists it in the
   * store -- read it back with GET /api/admin/ext-token. Set this instead to
   * pin a known value (e.g. carried over from a previous install).
   */
  extConnectorToken: process.env.EXT_CONNECTOR_TOKEN || '',

  /**
   * Starting mode when the database has no stored preference:
   * true  — automatic: a submission is rendered and filed on arrival.
   * false — human check: it waits in the queue for someone to approve it.
   */
  autoByDefault: bool(process.env.AUTO_SAVE, true),

  /**
   * Optional .ttf to embed in every PDF. Leave unset for the built-in
   * Helvetica, which covers Latin text only -- point this at a Unicode face
   * (e.g. C:/Windows/Fonts/malgun.ttf) when postings arrive in CJK.
   */
  pdfFont: process.env.PDF_FONT || '',
  pdfFontBold: process.env.PDF_FONT_BOLD || '',

  /** Job description HTML can be large; the default 100kb limit is too small. */
  bodyLimit: process.env.BODY_LIMIT || '25mb',

  corsOrigin: process.env.CORS_ORIGIN || '*',

  /**
   * Shared secret the caller must send as `x-api-key`. Unset (the default for
   * a purely local setup) leaves every route open, matching today's
   * behaviour; set it once this server is reachable from outside this
   * machine (e.g. through a tunnel), since nothing else here checks who is
   * calling.
   */
  apiKey: process.env.API_KEY || '',
};

export const corsOrigins =
  config.corsOrigin === '*'
    ? '*'
    : config.corsOrigin.split(',').map((origin) => origin.trim()).filter(Boolean);
