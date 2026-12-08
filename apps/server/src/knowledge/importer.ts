import mammoth from 'mammoth';
import TurndownService from 'turndown';
import { REDACTED, redactSecrets } from '../redact.js';

/**
 * Knowledge document from a file. PDF, Word
 * (docx), HTML, Markdown and plain text are converted to markdown; the result is then saved as a
 * document and enters the chunk-based hybrid search (chunks.ts). No model call.
 *
 *  - The format is determined by extension and file signature together (%PDF, PK zip signature); a mismatch is rejected.
 *  - In a PDF every page gets a "## Page N" heading: chunks are searched with their page context.
 *  - In HTML script/style/noscript/iframe are dropped; links and tables become markdown.
 *  - Secret scan: secret patterns in the converted text are removed and their count is reported
 *    (no secret enters the document body; the value must be saved to the Vault separately).
 */

export const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
/** In line with the document body limit (service.ts BODY_LIMIT 900,000) */
export const IMPORT_MAX_CHARS = 850_000;

export type ImportFormat = 'pdf' | 'docx' | 'html' | 'md' | 'txt';

export class ImportError extends Error {}

const EXT: Record<string, ImportFormat> = { pdf: 'pdf', docx: 'docx', html: 'html', htm: 'html', md: 'md', markdown: 'md', txt: 'txt', text: 'txt' };

export function detectFormat(filename: string, bytes: Uint8Array): ImportFormat {
  const ext = /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase() ?? '';
  const format = EXT[ext];
  if (!format) throw new ImportError(`Unsupported file type (.${ext || '?'}); upload PDF, DOCX, HTML, MD or TXT.`);
  const head = Buffer.from(bytes.subarray(0, 5)).toString('latin1');
  if (format === 'pdf' && head !== '%PDF-') throw new ImportError('The file has a PDF extension but is not a PDF.');
  if (format === 'docx' && !head.startsWith('PK\u0003\u0004')) throw new ImportError('The file has a DOCX extension but is not a Word (zip) file.');
  if ((format === 'md' || format === 'txt' || format === 'html') && bytes.subarray(0, 8192).includes(0)) throw new ImportError('The text file contains binary data.');
  return format;
}

const turndown = () => {
  const t = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  t.remove(['script', 'style', 'noscript', 'iframe', 'object', 'embed']);
  return t;
};

const utf8 = (bytes: Uint8Array) => new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');

/** Collapses extra blank lines and trailing whitespace */
function tidy(markdown: string): string {
  return markdown.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface ImportResult { markdown: string; format: ImportFormat; pages: number | null; redacted: number; warnings: string[] }

export async function toMarkdown(filename: string, bytes: Uint8Array): Promise<ImportResult> {
  if (!bytes.length) throw new ImportError('The file is empty.');
  if (bytes.length > IMPORT_MAX_BYTES) throw new ImportError(`The file can be at most ${IMPORT_MAX_BYTES / 1024 / 1024} MB.`);
  const format = detectFormat(filename, bytes);
  const warnings: string[] = [];
  let pages: number | null = null;
  let markdown: string;
  try {
    if (format === 'pdf') {
      const { extractText, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      const { totalPages, text } = await extractText(pdf, { mergePages: false });
      pages = totalPages;
      const list = Array.isArray(text) ? text : [text];
      markdown = list.map((p, i) => `## Page ${i + 1}\n\n${String(p ?? '').trim()}`).join('\n\n');
      if (!list.some((p) => String(p ?? '').trim())) warnings.push('The PDF text layer is empty (it may be a scanned image); no OCR is performed.');
    } else if (format === 'docx') {
      const r = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
      markdown = turndown().turndown(r.value);
      const notes = r.messages.filter((m) => m.type === 'error' || m.type === 'warning');
      if (notes.length) warnings.push(`${notes.length} warning(s) during Word conversion (unsupported formatting elements were skipped).`);
    } else if (format === 'html') {
      markdown = turndown().turndown(utf8(bytes));
    } else markdown = utf8(bytes);
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError(`Could not read the file (${format}): ${String((err as Error)?.message ?? err).slice(0, 160)}`);
  }
  markdown = tidy(markdown);
  if (!markdown) throw new ImportError('No text could be extracted from the file.');
  if (markdown.length > IMPORT_MAX_CHARS) {
    markdown = markdown.slice(0, IMPORT_MAX_CHARS);
    warnings.push(`The text was cut at ${IMPORT_MAX_CHARS.toLocaleString('en-US')} characters.`);
  }
  const safe = redactSecrets(markdown);
  const redacted = safe.redacted ? safe.text.split(REDACTED).length - 1 : 0;
  if (redacted) warnings.push(`${redacted} secret pattern(s) removed; save the value to the Vault separately if needed.`);
  return { markdown: safe.text, format, pages, redacted, warnings };
}

/** Document title from the file name: no extension, underscores become spaces */
export function titleFromFilename(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').trim();
  return (base || 'Imported document').slice(0, 120);
}
