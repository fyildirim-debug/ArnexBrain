import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { analyze, foldTr, identifiers, words } from './analyzer.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-analyzer-'));
afterAll(() => rmTemp(dir));

describe('text analyzer', () => {
  it('lowercases dotted İ and dotless I correctly, then folds to ASCII', () => {
    expect(foldTr('İstanbul İZMİR Işık ÇĞÖŞÜ âîû')).toBe('istanbul izmir isik cgosu aiu');
    // A naive tokenizer splits "İstanbul" into "stanbul" and "İZMİR" into "zmi"
    expect(analyze('İstanbul İZMİR')).toEqual(['istan', 'izmir']);
  });

  it('maps inflected Turkish forms to the same prefix-5 term', () => {
    const term = (w: string) => analyze(w)[0];
    expect(new Set(['sunucu', 'sunucuda', 'sunucusunun', 'sunucuya'].map(term))).toEqual(new Set(['sunuc']));
    expect(term('yedeklerin')).toBe(term('yedekleme'));
    expect(analyze('bu ve bir ile de')).toEqual([]);
  });

  it('drops English stop words and maps English inflections to the same prefix-5 term', () => {
    const term = (w: string) => analyze(w)[0];
    expect(new Set(['deploy', 'deployed', 'deploying', 'deployment'].map(term))).toEqual(new Set(['deplo']));
    expect(analyze('what is the address of the server')).toEqual(['addre', 'serve']);
    expect(analyze('the and for with from this that')).toEqual([]);
  });

  it('does not turn the suffix after an apostrophe into a term of its own', () => {
    expect(words("Rusya'dan acme'ın example.com'da")).toEqual(['rusya', 'acme', 'example', 'com']);
    expect(words("Alex's server at example.com")).toEqual(['alex', 'server', 'example', 'com']);
  });

  it('keeps tokens with a digit, dot, hyphen or underscore as exact terms too', () => {
    expect(identifiers("IP 203.0.113.4, glm-5.3-flash, knowledge_memory_ask: example.com'da git-commit-signature v2 https://brain.example.com/mcp")).toEqual([
      '203.0.113.4',
      'glm-5.3-flash',
      'knowledge_memory_ask',
      'example.com',
      'git-commit-signature',
      'v2',
      'brain.example.com',
    ]);
    const terms = analyze('the knowledge_memory_ask tool');
    expect(terms).toContain('=knowledge_memory_ask');
    expect(terms).toEqual(expect.arrayContaining(['knowl', 'memor', 'ask', 'tool']));
    expect(identifiers('... - _ plain text')).toEqual([]);
  });
});

describe('memory keys do not change', () => {
  // Key generation does not use the analyzer. The outputs below are pinned; the odd-looking ones
  // (i-stanbul, zmir) are kept on purpose: the keys of existing entries must not change.
  it('memoryKeySlug produces the same key for existing inputs', async () => {
    const { memoryKeySlug } = await import('../memory/service.js');
    const cases: Array<[string, string]> = [
      ['git-commit-signature', 'git-commit-signature'],
      ['Git Commit Signature', 'git-commit-signature'],
      ['Git Commit İmzası', 'git-commit-i-mzasi'],
      ['ArnexBrain Sürüm', 'arnexbrain-surum'],
      ['acme_postgres', 'acme-postgres'],
      ['Şirket  Adresi!!', 'sirket-adresi'],
      ['myserver.ip', 'myserver-ip'],
      ['ÇĞİÖŞÜ çğıöşü', 'cgi-osu-cgiosu'],
      ['İstanbul Sunucusu', 'i-stanbul-sunucusu'],
      ['IŞIK ve ığdır', 'isik-ve-igdir'],
      ['opencode-go-subscription', 'opencode-go-subscription'],
      ['Âlem ve îmân û', 'alem-ve-iman-u'],
      ['--baş--son--', 'bas-son'],
      ['x'.repeat(120), 'x'.repeat(96)],
    ];
    for (const [input, key] of cases) expect(memoryKeySlug(input), input).toBe(key);
  });

  it('the key derived from the text of an entry saved without a key stays the same', async () => {
    const { SqliteStore } = await import('../store/sqlite.js');
    const { MemoryService } = await import('../memory/service.js');
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    const memory = new MemoryService(store);
    const cases: Array<[string, string]> = [
      ['Alex runs the Dokploy panel at deploy.example.com.', 'alex-runs-dokploy-panel-deploy'],
      ['The Acme project uses PostgreSQL 16 and is hosted in the Frankfurt region.', 'acme-project-uses-postgresql-and'],
      ['Alex Dokploy panelini deploy.example.com adresinde çalıştırır.', 'alex-dokploy-panelini-deploy-example'],
      ['İzmir ofisindeki NAS Synology DS920+ modelidir.', 'zmir-ofisindeki-nas-synology-ds920'],
      ['Acme projesi PostgreSQL 16 kullanır ve İstanbul bölgesinde barınır.', 'acme-projesi-postgresql-kullanir-stanbul'],
    ];
    for (const [text, key] of cases) expect((await memory.save({ text })).entry.key, text).toBe(key);
  });
});
