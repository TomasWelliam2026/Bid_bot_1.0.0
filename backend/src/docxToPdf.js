// Converts a raw .docx (as a Buffer) into the same kind of PDF the rest of
// this app already produces for a cover letter or job description -- read
// the docx as HTML (mammoth), then hand that HTML to the existing generic
// renderer (pdf.js's htmlToPdf) so headings/paragraphs/lists keep their
// shape. This is for documents this app did not author itself (e.g. one
// ChatGPT generated directly with its own code-interpreter tool, see
// jobright-monitor/background.js's captureChatGptAttachments) -- there is no
// JSON/structured source to render from a template, only the finished
// document, so a faithful re-render (not a from-scratch layout) is the goal.
import mammoth from 'mammoth';
import { htmlToPdf } from './pdf.js';

/** `meta` is passed straight through to htmlToPdf (title/subtitle/url). */
export async function convertDocxToPdf(docxBuffer, meta = {}) {
  const { value: html, messages } = await mammoth.convertToHtml({ buffer: docxBuffer });
  const rendered = htmlToPdf(html, meta);
  return { ...rendered, messages };
}
