import fs from 'node:fs/promises';
import path from 'node:path';
import { resumeDocx } from './docx.js';
import { convertDocxToPdf } from './docxToPdf.js';
import { renderHtmlToPdf } from './htmlPdf.js';
import { htmlToPdf } from './pdf.js';
import { styledResume } from './resumeTemplate.js';

/** The three documents a submission carries, in the order they are filed. */
export const KINDS = ['job_des', 'cover', 'resume'];

/** What each document is called on the title block of its PDF. */
const LABEL = {
  job_des: 'Job description',
  cover: 'Cover letter',
  resume: 'Resume',
};

/**
 * What each document is called in the archive.
 *
 * The description carries the company name: it is the one document that gets
 * passed on by itself, and `description.pdf` says nothing about which posting
 * it belongs to once it has left the folder. The job description is the
 * posting's own text, the same for every profile that applies to it, so it
 * stays named by company alone. A resume and cover letter are the applicant's
 * own, so each is named by the profile instead -- two profiles applying to
 * the same company on the same day must never collide into one file.
 */
function fileBase(kind, company, profile) {
  if (kind === 'job_des') return `${safeName(company, 'unknown company')}_description`;
  const applicant = safeName(profile, 'unassigned');
  if (kind === 'resume') return applicant;
  if (kind === 'cover') return `${applicant}_cover_letter`;
  // generated_docx/generated_pdf and generated_cover_docx/generated_cover_pdf
  // -- files ChatGPT itself produced, not ones this app rendered from a
  // template (see the block below) -- named the same way as everything else
  // here: by the applicant, since they are theirs, just not built by this
  // app from structured data.
  if (kind === 'generated_cover') return `${applicant}_chatgpt_cover_letter`;
  return `${applicant}_chatgpt_file`;
}

/** Every column of the record that holds a path -- the resume's own .docx
 *  (rendered from the same structured data as resume_path), and, when
 *  ChatGPT generated a file of its own, that file and its PDF twin
 *  (convertDocxToPdf below), plus a cover letter ChatGPT generated as its
 *  own separate file the same way -- tracked and managed (served, deleted)
 *  the same way as everything else a record files, not just left on disk. */
export const FILED_KINDS = [
  ...KINDS,
  'resume_docx',
  'generated_docx',
  'generated_pdf',
  'generated_cover_docx',
  'generated_cover_pdf',
];

/**
 * Local calendar date -- the archive is browsed by day, so not UTC. A caller
 * that has no date passes null as readily as nothing, so both mean today.
 */
export function todayFolder(date) {
  const day = date || new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/**
 * A path segment Windows will accept: no reserved characters, no trailing dot
 * or space, and never empty or a reserved device name.
 */
export function safeName(value, fallback = 'unknown') {
  const cleaned = String(value ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  if (!cleaned) return fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) return `${cleaned}_`;
  return cleaned;
}

const exists = async (file) => {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
};


/**
 * Render the documents a submission carries and file them under
 * {root}/{today}/{company}/. Returns the directory and each written path.
 *
 * `profile` is the applicant's own name (the dashboard tab's) -- it goes into
 * the resume's and cover letter's own filenames (fileBase), not the folder,
 * so every profile's documents for the same company on the same day sit
 * side by side instead of one profile's save silently being "kept" as
 * another's.
 */
export async function storeSubmission({ root, company, jobTitle, jobUrl, documents, date, profile }) {
  const carried = KINDS.filter((kind) => {
    const content = documents[kind];
    return content && (typeof content !== 'string' || content.trim());
  });
  const generatedFiles = Array.isArray(documents.generatedFiles) ? documents.generatedFiles.filter((f) => f?.base64) : [];

  // A submission with nothing to render leaves no trace on disk. The record is
  // still the log entry it always was; there is just no folder to point it at.
  if (carried.length === 0 && generatedFiles.length === 0) return { dir: null, files: {}, stats: {} };

  const dir = path.join(root, todayFolder(date), safeName(company, 'unknown company'));
  await fs.mkdir(dir, { recursive: true });

  const written = {};
  const stats = {};

  for (const kind of carried) {
    const content = documents[kind];

    // A file that is already there is left exactly as it is, and not rendered
    // again: the same application filed twice on the same day is the same
    // document, and rendering it a second time would only cost the work of
    // producing bytes nobody asked to replace. The record still points at it.
    const file = path.join(dir, `${fileBase(kind, company, profile)}.pdf`);
    if (await exists(file)) {
      console.log(`[keep] ${path.basename(file)} is already in ${dir}`);
      written[kind] = file;
      stats[kind] = { ext: 'pdf', kept: true };
      continue;
    }

    // All three are filed as A4 PDFs. A resume brings its own stylesheet, so it
    // goes through the renderer that reads one and keeps the page's design; a
    // job description or cover letter is markup from elsewhere with no styling
    // of its own, and gets the generic document layout instead.
    const page = kind === 'resume' ? styledResume(content) : null;
    const rendered = page
      ? renderHtmlToPdf(page, { url: jobUrl || '' })
      : htmlToPdf(content, {
          title: LABEL[kind],
          subtitle: [company, jobTitle].filter(Boolean).join(' - '),
          url: jobUrl || '',
        });
    const { pdf, pages: pageCount, lost } = rendered;

    if (lost) {
      // Say it out loud rather than shipping a page of silent question marks.
      console.warn(
        `[pdf] ${LABEL[kind]} for ${company}: ${lost} character(s) the built-in font cannot draw ` +
          'were replaced — set PDF_FONT to a Unicode .ttf to keep them',
      );
    }

    await fs.writeFile(file, pdf);
    written[kind] = file;
    stats[kind] = { pages: pageCount, lost, ext: 'pdf' };
  }

  // The resume again, as a .docx -- the same document in the form an
  // application form asks for when it will not take a PDF. Whatever the resume
  // arrived as: the structured payload is laid out as the page lays it out,
  // and markup is read into the same blocks the PDF is drawn from.
  if (carried.includes('resume')) {
    const file = path.join(dir, `${fileBase('resume', company, profile)}.docx`);
    if (await exists(file)) {
      console.log(`[keep] ${path.basename(file)} is already in ${dir}`);
      written.resume_docx = file;
      stats.resume_docx = { ext: 'docx', kept: true };
    } else {
      await fs.writeFile(file, resumeDocx(documents.resume));
      written.resume_docx = file;
      stats.resume_docx = { ext: 'docx' };
    }
  }

  // Files ChatGPT generated itself -- its own code-interpreter/canvas tool
  // producing downloadable .docx/.pdf files directly -- rather than this app
  // rendering them from structured data. See captureChatGptAttachments in
  // jobright-monitor/background.js: it hands back every file from ChatGPT's
  // own reply, by its own real name, not just one. Confirmed live: ChatGPT
  // can generate a resume .docx + .pdf pair AND a separately named cover
  // letter file (e.g. "..._Cover_Letter.pdf") in the same reply -- split out
  // by filename (anything with "cover" in it) before filing each set, so the
  // cover letter isn't silently dropped as a second, unwanted resume file.
  if (generatedFiles.length) {
    const isCover = (f) => /cover/i.test(f.name || '');
    await fileGeneratedDocument(generatedFiles.filter((f) => !isCover(f)), 'generated', 'Resume');
    await fileGeneratedDocument(generatedFiles.filter(isCover), 'generated_cover', 'Cover letter');
  }

  // Both of these: the resume ChatGPT generated directly, and -- separately
  // -- a cover letter it generated directly, are filed the same way: one
  // .docx and one .pdf, saved as-is. Only the first of each extension is
  // kept if more than one came back for the same document -- this app, like
  // everywhere else in this file, files one resume (and one cover letter)
  // per record. When ChatGPT only produced the .docx, a .pdf twin is still
  // rendered from it by conversion -- most places that take a resume (or
  // cover letter) still want a PDF, and there's no structured source to
  // render from a template here, just the finished document.
  async function fileGeneratedDocument(files, kind, label) {
    if (!files.length) return;
    const byExt = (ext) => files.filter((f) => (f.name || '').toLowerCase().endsWith(`.${ext}`));
    const docxFiles = byExt('docx');
    const pdfFiles = byExt('pdf');
    const extra = files.length - docxFiles.length - pdfFiles.length;
    if (docxFiles.length > 1 || pdfFiles.length > 1 || extra > 0) {
      console.warn(
        `[${kind}] ${files.length} files arrived for this record ` +
          `(${docxFiles.length} .docx, ${pdfFiles.length} .pdf, ${extra} other) -- keeping only the first of each ` +
          `-- names: ${files.map((f) => f.name).join(', ')}`,
      );
    }
    // Named after ChatGPT's own filename for this document, not this app's
    // usual `${applicant}_...` scheme -- the user asked for the archive to
    // keep exactly what ChatGPT called the file. Only sanitized for
    // filesystem safety (safeName), never renamed otherwise. The .docx and
    // .pdf ChatGPT hands back for the same document don't always share a
    // stem (e.g. "Resume.docx" + "Resume_TwoPage.pdf"), so each keeps its
    // own name rather than forcing one onto the other.
    const stem = (f) => safeName(path.basename(f.name || '', path.extname(f.name || '')), fileBase(kind, company, profile));
    const docxBase = docxFiles.length ? stem(docxFiles[0]) : null;
    const pdfBase = pdfFiles.length ? stem(pdfFiles[0]) : docxBase;

    if (docxFiles.length) {
      const docxFile = path.join(dir, `${docxBase}.docx`);
      if (await exists(docxFile)) {
        console.log(`[keep] ${path.basename(docxFile)} is already in ${dir}`);
      } else {
        await fs.writeFile(docxFile, Buffer.from(docxFiles[0].base64, 'base64'));
      }
      written[`${kind}_docx`] = docxFile;
      stats[`${kind}_docx`] = { ext: 'docx' };
    }

    const pdfFile = path.join(dir, `${pdfBase}.pdf`);
    if (await exists(pdfFile)) {
      written[`${kind}_pdf`] = pdfFile;
      stats[`${kind}_pdf`] = { ext: 'pdf', kept: true };
    } else if (pdfFiles.length) {
      // ChatGPT generated the PDF itself -- filed as-is, no conversion needed.
      await fs.writeFile(pdfFile, Buffer.from(pdfFiles[0].base64, 'base64'));
      written[`${kind}_pdf`] = pdfFile;
      stats[`${kind}_pdf`] = { ext: 'pdf' };
    } else if (docxFiles.length) {
      try {
        const { pdf, pages: pageCount, lost } = await convertDocxToPdf(Buffer.from(docxFiles[0].base64, 'base64'), {
          title: label,
          subtitle: [company, jobTitle].filter(Boolean).join(' - '),
          url: jobUrl || '',
        });
        await fs.writeFile(pdfFile, pdf);
        written[`${kind}_pdf`] = pdfFile;
        stats[`${kind}_pdf`] = { pages: pageCount, lost, ext: 'pdf' };
        if (lost) {
          console.warn(
            `[pdf] ${base}: ${lost} character(s) the built-in font cannot draw were replaced ` +
              '— set PDF_FONT to a Unicode .ttf to keep them',
          );
        }
      } catch (error) {
        console.warn(`[pdf] could not convert ${base}.docx to PDF: ${error.message}`);
      }
    }
  }

  return { dir, files: written, stats };
}

/**
 * Delete the PDFs a record points at, and prune the folders they leave empty.
 *
 * Paths come out of the database, so each one is checked to be inside `root`
 * before anything is unlinked -- a delete must never be able to reach out of
 * the archive. Returns what was actually removed.
 */
export async function removeFiles(paths, root) {
  const base = path.resolve(root);
  const removed = [];
  const dirs = new Set();

  for (const file of paths) {
    if (!file) continue;
    const target = path.resolve(file);
    const inside = target === base || target.startsWith(base + path.sep);
    if (!inside) {
      console.warn(`[delete] refused to touch ${target} — outside ${base}`);
      continue;
    }
    try {
      await fs.unlink(target);
      removed.push(target);
      dirs.add(path.dirname(target));
    } catch (error) {
      // Already gone is the outcome we wanted anyway.
      if (error.code !== 'ENOENT') console.warn(`[delete] ${target}: ${error.message}`);
    }
  }

  // Company folder, then the date folder above it -- only while they are empty.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    for (const candidate of [dir, path.dirname(dir)]) {
      const resolved = path.resolve(candidate);
      if (resolved === base || !resolved.startsWith(base + path.sep)) continue;
      try {
        await fs.rmdir(resolved);
      } catch {
        break; // not empty (or gone): leave the rest of the tree alone
      }
    }
  }

  return removed;
}
