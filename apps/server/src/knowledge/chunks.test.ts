import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHUNK_MAX, KnowledgeSearch, chunkDoc, excerpt, splitLength, splitSections } from './chunks.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';

/**
 * Knowledge documents are chunked by heading (≤2,000 characters, context header, secret scan);
 * knowledge_search ranks at chunk level by Turkish-aware lexical match (+ semantics when on), the old exact
 * substring match is kept; memory_ask/memory_context add at most 3 lexically matching document excerpts.
 */
describe('chunking', () => {
  it('keeps the heading path; a # inside a code block is not a heading; a heading-only section does not become a chunk', () => {
    const body = '# Setup\n\n## Server\nRuns on Dokploy.\n\n```sh\n# comment line\necho x\n```\n\n## Backup\n### Nightly\nTaken every night.';
    const sections = splitSections(body);
    expect(sections.map((s) => s.path.join(' › '))).toEqual(['Setup › Server', 'Setup › Backup › Nightly']);
    expect(sections[0]!.text).toContain('# comment line');
  });

  it('splits long text into at most CHUNK_MAX characters at paragraph, sentence and fixed-length boundaries', () => {
    const para = 'A sentence goes here. '.repeat(80).trim();
    const parts = splitLength(`${para}\n\n${para}\n\n${'x'.repeat(CHUNK_MAX * 2 + 10)}`);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.length <= CHUNK_MAX)).toBe(true);
    expect(parts.join('').replace(/\s/g, '').length).toBe(`${para}${para}${'x'.repeat(CHUNK_MAX * 2 + 10)}`.replace(/\s/g, '').length);
  });

  it('the chunk context header carries document, file and section; secrets stay out of the index and the excerpt', () => {
    const token = 'github_pat_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const chunks = chunkDoc({ slug: 'setup', title: 'Setup notes', version: 3, body: `## Access\nThe repo is fetched with the key ${token}.`, files: [{ path: 'references/backup.md', body: '# Backup\nTaken every night.' }] });
    expect(chunks.map((c) => c.header)).toEqual(['Setup notes › Access', 'Setup notes › references/backup.md › Backup']);
    expect(chunks[0]!.text).not.toContain(token);
    expect(excerpt(chunks[0]!)).not.toContain(token);
    expect(chunks.map((c) => c.id)).toEqual(['setup#0', 'setup#1']);
  });

  it('an inflected English query finds the best chunk (lexical arm, semantics off)', async () => {
    const doc = (slug: string, title: string, body: string) => ({ slug, title, body, version: 1, files: [], description: '', project: null, tags: [], kind: 'note', enabled: true, updatedAt: '2026-09-25T00:00:00Z' }) as never;
    const docs = [
      doc('server', 'Server', '## Backups\nServer backups are taken every night as a MariaDB dump.\n\n## Network\nTraefik runs as the reverse proxy.'),
      doc('design', 'Design language', '## Colors\nThe main color is dark green; cards and shadows are not used.'),
    ];
    const search = new KnowledgeSearch(null);
    const hits = await search.chunks(docs, 'how are the nightly backups taken');
    expect(hits[0]!.chunk.header).toBe('Server › Backups');
    expect(hits[0]!.lexicalRank).toBe(0);
    expect(hits[0]!.semanticRank).toBeNull();
    const byDoc = await search.docs(docs, 'is there a shadow in the colors');
    expect(byDoc[0]!.slug).toBe('design');
    expect(await search.chunks(docs, '   ')).toEqual([]);
  });

  it('an inflected Turkish query finds the best chunk (lexical arm, semantics off)', async () => {
    const doc = (slug: string, title: string, body: string) => ({ slug, title, body, version: 1, files: [], description: '', project: null, tags: [], kind: 'note', enabled: true, updatedAt: '2026-09-25T00:00:00Z' }) as never;
    const docs = [
      doc('sunucu', 'Sunucu', '## Yedekleme\nSunucu yedekleri her gece MariaDB dökümüyle alınır.\n\n## Ağ\nTraefik ters vekil olarak çalışır.'),
      doc('tasarim', 'Tasarım dili', '## Renkler\nAna renk koyu yeşil; kart ve gölge kullanılmaz.'),
    ];
    const search = new KnowledgeSearch(null);
    const hits = await search.chunks(docs, 'gece yedeklemeleri nasıl alınıyor');
    expect(hits[0]!.chunk.header).toBe('Sunucu › Yedekleme');
    expect(hits[0]!.lexicalRank).toBe(0);
    expect(hits[0]!.semanticRank).toBeNull();
    const byDoc = await search.docs(docs, 'renklerde gölge var mı');
    expect(byDoc[0]!.slug).toBe('tasarim');
    expect(await search.chunks(docs, '   ')).toEqual([]);
  });
});

describe('documents that match only semantically', () => {
  it('a lexical match is always returned; a semantic-only match only when within 0.05 of the best similarity', async () => {
    process.env.ARNEX_SEMANTIC = 'on';
    try {
      // Fake semantic index: the query is [1,0]; the chunk vector depends on the tag in the text
      const angle: Record<string, number> = { near: 0.5, similar: 0.47, far: 0.3, lexical: 0.2 };
      const fake = {
        embed: async (kind: string, text: string) => {
          if (kind === 'query') return Float32Array.from([1, 0]);
          const tag = Object.keys(angle).find((k) => text.includes(k))!;
          const c = angle[tag]!;
          return Float32Array.from([c, Math.sqrt(1 - c * c)]);
        },
        forget: () => undefined,
      };
      const doc = (slug: string, body: string) => ({ slug, title: slug, body, version: 1, files: [], description: '', project: null, tags: [], kind: 'note', enabled: true, updatedAt: '2026-09-25T00:00:00Z' }) as never;
      const docs = [doc('a', 'near text'), doc('b', 'similar text'), doc('c', 'far text'), doc('d', 'lexical mailboxes nightly')];
      const hits = await new KnowledgeSearch(fake as never).docs(docs, 'mailboxes');
      expect(hits.map((h) => h.slug).sort()).toEqual(['a', 'b', 'd']);
      expect(hits.find((h) => h.slug === 'a')!.best.similarity).toBeCloseTo(0.5, 5);
    } finally {
      process.env.ARNEX_SEMANTIC = 'off';
    }
  });
});

describe('knowledge_search and memory_ask', () => {
  let skill: import('../skills/registry.js').BuiltinSkill;
  let knowledge: import('./service.js').KnowledgeService;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-knowledge-chunks-'));
  beforeAll(async () => {
    const { SqliteStore } = await import('../store/sqlite.js');
    const { KnowledgeService } = await import('./service.js');
    const { MemoryService } = await import('../memory/service.js');
    const { knowledgeSkill } = await import('./skill.js');
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    const memory = new MemoryService(store);
    knowledge = new KnowledgeService(store, memory);
    skill = knowledgeSkill(knowledge, memory);
    await knowledge.create({ kind: 'note', title: 'Personal Email', body: '## Webmail\nRoundcube runs at webmail.example.org.\n\n## Backup\nMailboxes are backed up every night.' });
    await knowledge.create({ kind: 'note', title: 'Media Plugin', body: '## Setup\nThe plugin is copied to the /opt/mediaserver/plugins/Extensions/MediaPlugin directory.' });
  });
  afterAll(() => rmTemp(dir));
  const call = async (tool: string, input: Record<string, unknown>) => JSON.parse((await skill.handlers.get(tool)!(input, {})).text) as Record<string, unknown> & { items?: Array<Record<string, unknown>> };

  it('a multi-word inflected query comes back with the matching section (the old substring search could not find it)', async () => {
    const q = 'nightly mailbox backups';
    expect(await knowledge.list({ q })).toEqual([]);
    const r = await call('search', { query: q });
    expect(r.items![0]).toMatchObject({ slug: 'personal-email', match: { section: 'Personal Email › Backup', lexical: true, semantic: false } });
    expect(String((r.items![0]!.match as Record<string, unknown>).excerpt)).toContain('backed up every night');
  });

  it('the exact substring match (path, address) is kept; an empty query lists all documents', async () => {
    const r = await call('search', { query: 'Extensions/MediaPlugin' });
    expect(r.items!.map((i) => i.slug)).toContain('media-plugin');
    expect((await call('search', {})).total).toBe(2);
  });

  it('memory_ask quotes the lexically matching document section (at most 3)', async () => {
    const r = await call('memory_ask', { question: 'which address does webmail run at' });
    expect(r.documents).toEqual([expect.objectContaining({ slug: 'personal-email', section: 'Personal Email › Webmail' })]);
    const none = await call('memory_ask', { question: 'zzz qqq' });
    expect(none.documents).toBeUndefined();
  });
});
