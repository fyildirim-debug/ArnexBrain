import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REDACTED } from '../redact.js';
import { IMPORT_MAX_BYTES, ImportError, detectFormat, titleFromFilename, toMarkdown } from './importer.js';
import { chunkDoc } from './chunks.js';

/** Knowledge document from a file (PDF, DOCX, HTML, MD, TXT → markdown; secret scan) */
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name)));
const text = (s: string) => new TextEncoder().encode(s);

describe('format detection', () => {
  it('extension and file signature must agree; unsupported types and binary text are rejected', () => {
    expect(detectFormat('report.PDF', fixture('sample.pdf'))).toBe('pdf');
    expect(detectFormat('note.docx', fixture('sample.docx'))).toBe('docx');
    expect(() => detectFormat('fake.pdf', text('hello'))).toThrow(ImportError);
    expect(() => detectFormat('fake.docx', text('hello'))).toThrow(/Word/);
    expect(() => detectFormat('image.png', text('x'))).toThrow(/Unsupported/);
    expect(() => detectFormat('binary.txt', new Uint8Array([104, 0, 105]))).toThrow(/binary/);
  });

  it('empty files and files over 10 MB are rejected; the title is derived from the file name', async () => {
    await expect(toMarkdown('empty.txt', new Uint8Array())).rejects.toThrow(/empty/);
    await expect(toMarkdown('big.txt', new Uint8Array(IMPORT_MAX_BYTES + 1))).rejects.toThrow(/10 MB/);
    expect(titleFromFilename('C:\\docs\\Backup_Plan.v2.pdf')).toBe('Backup Plan.v2');
  });
});

describe('conversion', () => {
  it('PDF: every page gets a heading and the text is extracted', async () => {
    const r = await toMarkdown('sample.pdf', fixture('sample.pdf'));
    expect(r).toMatchObject({ format: 'pdf', pages: 2, redacted: 0 });
    expect(r.markdown).toContain('## Page 1');
    expect(r.markdown).toContain('dokploy.example.com');
    expect(r.markdown).toContain('## Page 2');
    // Chunking keeps the page context
    expect(chunkDoc({ slug: 'p', title: 'PDF', version: 1, body: r.markdown, files: [] }).map((c) => c.header)).toEqual(['PDF › Page 1', 'PDF › Page 2']);
  });

  it('DOCX: heading and paragraph become markdown; Turkish letters survive', async () => {
    const r = await toMarkdown('sample.docx', fixture('sample.docx'));
    expect(r.format).toBe('docx');
    expect(r.markdown).toMatch(/^# Yedekleme planı/m);
    expect(r.markdown).toContain('her gece alınır ve 14 gün saklanır');
  });

  it('HTML: script/style are dropped, links and lists become markdown', async () => {
    const r = await toMarkdown('page.html', text('<html><head><style>p{}</style><script>alert(1)</script></head><body><h2>Setup</h2><ul><li>One</li><li>Two</li></ul><p>See <a href="https://example.com">site</a></p></body></html>'));
    expect(r.markdown).toContain('## Setup');
    expect(r.markdown).toContain('-   One');
    expect(r.markdown).toContain('[site](https://example.com)');
    expect(r.markdown).not.toContain('alert');
  });

  it('secret patterns are removed and counted; the BOM is dropped', async () => {
    const token = 'github_pat_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const r = await toMarkdown('notes.md', text(`\uFEFF# Notes\n\nThe repo key was ${token}.`));
    expect(r.markdown.startsWith('# Notes')).toBe(true);
    expect(r.markdown).not.toContain(token);
    expect(r.markdown).toContain(REDACTED);
    expect(r.redacted).toBe(1);
    expect(r.warnings.join(' ')).toContain('Vault');
  });

  it('a corrupt PDF is rejected with a clear error', async () => {
    await expect(toMarkdown('broken.pdf', text('%PDF-1.4 corrupt content'))).rejects.toThrow(ImportError);
  });
});
