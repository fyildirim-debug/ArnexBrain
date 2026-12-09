/**
 * Memory tools: knowledge_memory_ask default local mode (no model call), query traces,
 * knowledge_memory_list paging and weighted RRF in hybrid search.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-memtools-'));
afterAll(() => rmTemp(dir));
afterEach(() => vi.unstubAllGlobals());

async function setup(name: string, withAi = false) {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { MemoryService } = await import('./service.js');
  const { KnowledgeService } = await import('../knowledge/service.js');
  const { VaultService } = await import('../vault/service.js');
  const { MemoryAiService } = await import('./ai.js');
  const { knowledgeSkill } = await import('../knowledge/skill.js');
  const store = new SqliteStore(path.join(dir, `${name}.db`));
  await store.init();
  const memory = new MemoryService(store);
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'model answer', memoryKeys: [] }) } }] })));
  const ai = withAi ? new MemoryAiService(memory, new VaultService(store), fetcher as unknown as typeof fetch) : undefined;
  const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, ai);
  const call = async (tool: string, input: Record<string, unknown>, ctx: { userId?: string; clientId?: string } = {}) => {
    const r = await skill.handlers.get(tool)!(input, ctx);
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(r.text) as Record<string, unknown>;
    } catch {
      data = { message: r.text };
    }
    return { ok: r.ok, data, text: r.text };
  };
  return { store, memory, skill, call, ai, fetcher };
}

describe('knowledge_memory_ask', () => {
  it('default local mode: returns the compiled entries without calling a model', async () => {
    const { memory, call, ai, fetcher } = await setup('ask-local', true);
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    const answer = vi.spyOn(ai!, 'answer');
    await memory.save({ key: 'dokploy-panel', text: 'The Dokploy admin panel runs at deploy.example.com.', category: 'infrastructure', project: 'Dokploy' });
    await memory.save({ key: 'another-fact', text: 'Alex lives in Izmir.', category: 'person' });
    const r = await call('memory_ask', { question: 'What was the address of the Dokploy panel?' });
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ mode: 'local', model: null, redacted: false });
    expect(r.data.memoryKeys).toEqual(expect.arrayContaining(['dokploy-panel']));
    expect(String(r.data.answer)).toContain('[dokploy-panel]');
    expect(String(r.data.answer)).toContain('deploy.example.com');
    expect(String(r.data.note)).toContain('No model was called');
    // Zero OpenCode Go calls
    expect(answer).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    // The same when mode: local is given explicitly
    expect((await call('memory_ask', { question: 'Dokploy panel', mode: 'local' })).data.mode).toBe('local');
    expect(answer).not.toHaveBeenCalled();
  });

  it('the model is called only with mode: ai; without the service it fails with a clear error', async () => {
    const { memory, call, ai } = await setup('ask-ai', true);
    await memory.save({ key: 'opencode-go', text: 'OpenCode Go is used only for persistent memory.' });
    const answer = vi.spyOn(ai!, 'answer');
    const r = await call('memory_ask', { question: 'Where is OpenCode Go used?', mode: 'ai' });
    expect(r.ok).toBe(true);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(['ai', 'fallback']).toContain(r.data.mode);
    const none = await setup('ask-ai-none');
    const missing = await none.call('memory_ask', { question: 'question x', mode: 'ai' });
    expect(missing.ok).toBe(false);
    expect(missing.text).toContain('without mode');
    // On a server without the model service the default path works
    expect((await none.call('memory_ask', { question: 'question x' })).data).toMatchObject({ mode: 'local', model: null, memoryKeys: [] });
    expect((await none.call('memory_ask', { question: '   ' })).ok).toBe(false);
  });

  it('is not marked read-only (it writes the usage counter and a trace) and not destructive either; mode is optional', async () => {
    const { skill } = await setup('ask-annot');
    const tool = skill.manifest.tools.find((t) => t.name === 'memory_ask')!;
    expect(tool).toMatchObject({ readOnly: false, destructive: false });
    expect(tool.params.mode).toMatchObject({ required: false, enum: ['local', 'ai'] });
    expect(tool.params.question?.required).toBe(true);
    expect(tool.description).not.toMatch(/answers with OpenCode Go|with OpenCode Go and the persistent memory context/i);
    expect(skill.manifest.instructions).not.toMatch(/if it is not JSON/i);
  });
});

describe('query traces', () => {
  it('the memory_ask and memory_context question (secrets redacted) and the returned keys go to the audit table, not to memory', async () => {
    const { store, memory, call } = await setup('trace');
    await memory.save({ key: 'acme-address', text: 'The Acme app is live at acme.example.com.', project: 'Acme' });
    const before = (await memory.all()).length;
    await call('memory_ask', { question: 'What is the Acme address? api_key=abcdefghijklmnopqrstuv' }, { userId: 'alex@example.com', clientId: 'client-1' });
    await call('memory_context', { question: 'Acme app', maxChars: 3000 }, { clientId: 'client-2' });
    await vi.waitFor(async () => expect((await store.listAudit(50)).filter((a) => a.tool.endsWith('·trace'))).toHaveLength(2));
    const rows = (await store.listAudit(50)).filter((a) => a.tool.endsWith('·trace'));
    const ask = rows.find((r) => r.tool === 'memory_ask·trace')!;
    expect(ask).toMatchObject({ skill: 'knowledge', clientId: 'client-1', userId: 'alex@example.com', ok: true });
    expect(ask.argsPreview).toContain('What is the Acme address?');
    expect(ask.argsPreview).not.toContain('abcdefghijklmnopqrstuv');
    expect(JSON.parse(ask.resultPreview)).toMatchObject({ mode: 'local', keys: ['acme-address'] });
    const context = rows.find((r) => r.tool === 'memory_context·trace')!;
    expect(JSON.parse(context.argsPreview)).toEqual({ query: 'Acme app' });
    expect(JSON.parse(context.resultPreview).keys).toEqual(['acme-address']);
    expect((await memory.all()).length).toBe(before);
  });

  it('a long key list is shortened without breaking the JSON', async () => {
    const { store, memory } = await setup('trace-long');
    const keys = Array.from({ length: 40 }, (_, i) => `a-very-long-memory-entry-key-number-${i}`);
    await memory.trace('memory_context', 'question', { keys }, {}, 5);
    const row = (await store.listAudit(5))[0]!;
    const out = JSON.parse(row.resultPreview) as { keys: string[]; truncated?: boolean };
    expect(out.truncated).toBe(true);
    expect(out.keys.length).toBeLessThan(40);
    expect(out.keys[0]).toBe(keys[0]);
  });
});

describe('knowledge_memory_list paging', () => {
  it('50 entries by default; total, nextCursor and the partial page notice', async () => {
    const { memory, call } = await setup('list');
    for (let i = 0; i < 63; i++) await memory.save({ key: `entry-${String(i).padStart(2, '0')}`, text: `Paging fact number ${i} ${'z'.repeat(i % 7)}.`, category: i % 2 ? 'fact' : 'project' });
    const first = await call('memory_list', {});
    expect(first.ok).toBe(true);
    expect(first.data).toMatchObject({ total: 63, of: 63, count: 50, cursor: '0', nextCursor: '50', partial: true });
    expect(String(first.data.note)).toContain('PARTIAL PAGE');
    expect(String(first.data.note)).toContain('cursor: "50"');
    const second = await call('memory_list', { cursor: first.data.nextCursor });
    expect(second.data).toMatchObject({ total: 63, count: 13, nextCursor: null, partial: true });
    expect(String(second.data.note)).toContain('This is the last page');
    const keys = [...(first.data.items as Array<{ key: string }>), ...(second.data.items as Array<{ key: string }>)].map((e) => e.key);
    expect(new Set(keys).size).toBe(63);
    // Filter and limit
    const filtered = await call('memory_list', { category: 'project', limit: 10 });
    expect(filtered.data).toMatchObject({ total: 32, count: 10, nextCursor: '10', partial: true });
    const all = await call('memory_list', { limit: 500 });
    expect(all.data).toMatchObject({ total: 63, count: 63, nextCursor: null, partial: false });
    expect(String(all.data.note)).not.toContain('PARTIAL');
    const beyond = await call('memory_list', { cursor: '900' });
    expect(beyond.data).toMatchObject({ count: 0, nextCursor: null });
    expect(String(beyond.data.note)).toContain('past the end of the list');
    expect((await call('memory_list', { cursor: 'abc' })).ok).toBe(false);
  });

  it('tool definition: limit and cursor are optional, a call without arguments is valid', async () => {
    const { skill } = await setup('list-definition');
    const { validateToolInput } = await import('../skills/params.js');
    const tool = skill.manifest.tools.find((t) => t.name === 'memory_list')!;
    expect(tool.readOnly).toBe(true);
    expect(tool.params.limit).toMatchObject({ type: 'integer', required: false });
    expect(tool.params.cursor).toMatchObject({ type: 'string', required: false });
    expect(validateToolInput(tool, {}).ok).toBe(true);
    expect(validateToolInput(tool, { query: 'x', limit: 20, cursor: '20' }).ok).toBe(true);
  });
});

describe('hybrid search: weighted RRF', () => {
  it('the semantic and lexical arms are fused with RRF, 50 candidates per arm', async () => {
    const { memory } = await setup('rrf');
    await memory.save({ key: 'both', text: 'Backups go to the backup-01 server.' });
    await memory.save({ key: 'semantic', text: 'Nightly copies are kept on a remote machine.' });
    await memory.save({ key: 'filler', text: 'The coffee machine stays in the kitchen.' });
    await memory.save({ key: 'lexical', text: 'The name backup-01 is an old label.' });
    const all = await memory.all();
    const byKey = (k: string) => all.find((e) => e.key === k)!;
    // Semantic arm: filler > semantic > both; the lexical arm only finds both and lexical
    const search = vi.spyOn(memory.semantic, 'search').mockResolvedValue(['filler', 'semantic', 'both'].map((k, i) => ({ entry: byKey(k), score: 0.9 - i / 10 })));
    const got = (await memory.contextFor('backup-01')).map((e) => e.key);
    expect(search).toHaveBeenCalledWith(expect.any(Array), 'backup-01', 50);
    // The entry found by both arms (both) moves to the front; the weight (ARNEX_LEXICAL_WEIGHT) only affects
    // the order of those found by one arm, none of them drops out
    expect(got[0]).toBe('both');
    expect([...got].sort()).toEqual(['both', 'filler', 'lexical', 'semantic']);
    // With the model off (error) only the lexical rank
    search.mockRejectedValue(new Error('no model'));
    expect((await memory.contextFor('backup-01')).map((e) => e.key)).toEqual(expect.arrayContaining(['both', 'lexical']));
    expect((await memory.contextFor('backup-01')).map((e) => e.key)).not.toContain('semantic');
    // semantic: false never calls the semantic arm
    search.mockClear();
    await memory.contextFor('backup-01', 8000, { semantic: false });
    expect(search).not.toHaveBeenCalled();
  });
});

describe('hybrid search: time arm', () => {
  it('a "yesterday" question pulls the entries written yesterday forward, a question with a date the entry that mentions it; a range that covers everything weakens', async () => {
    const { memory } = await setup('time');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // In Turkey time: 20 September (old), 23 September (yesterday), 24 September (today)
      vi.setSystemTime(new Date('2026-09-20T09:00:00Z'));
      for (let i = 0; i < 6; i++) await memory.save({ key: `old-${i}`, text: `Old note ${i}: the Acme panel setting changed.` });
      vi.setSystemTime(new Date('2026-09-23T10:00:00Z'));
      await memory.save({ key: 'dns-record', text: 'A Cloudflare DNS record was added.' });
      await memory.save({ key: 'mail-rule', text: 'The Stalwart mail rule was updated.' });
      vi.setSystemTime(new Date('2026-09-24T10:00:00Z'));
      await memory.save({ key: 'server-move', text: 'The server was moved on the night of 2026-09-10; only a note was taken on the 24th.' });
      vi.setSystemTime(new Date('2026-09-24T20:00:00Z'));
      for (const q of ['what did we do yesterday', 'dün ne yaptık']) {
        const got = (await memory.contextFor(q, 8000, { semantic: false })).map((e) => e.key);
        expect(got.slice(0, 2).sort(), q).toEqual(['dns-record', 'mail-rule']);
      }
      // An old entry that contains the words of the question leads the lexical arm, but for a contentless question the time arm dominates
      vi.setSystemTime(new Date('2026-09-20T09:30:00Z'));
      await memory.save({ key: 'old-summary', text: 'When asked about yesterday ("dün ne yaptık") the old summary is read.' });
      vi.setSystemTime(new Date('2026-09-24T20:00:00Z'));
      for (const q of ['what did we do yesterday', 'dün ne yaptık']) {
        const got = (await memory.contextFor(q, 8000, { semantic: false })).map((e) => e.key);
        expect(got.slice(0, 2).sort(), q).toEqual(['dns-record', 'mail-rule']);
      }
      // An entry whose text mentions the date is found even though it was not written on that date
      expect((await memory.contextFor('what happened on 2026-09-10', 8000, { semantic: false }))[0]!.key).toBe('server-move');
      expect((await memory.contextFor("2026-09-10'da ne oldu", 8000, { semantic: false }))[0]!.key).toBe('server-move');
      // Without a time expression the arm stays out: the result equals the plain lexical rank
      const plain = (await memory.contextFor('Acme panel setting', 8000, { semantic: false })).map((e) => e.key);
      expect(plain.every((k) => k.startsWith('old-'))).toBe(true);
      // A range that covers the whole corpus ("this month") does not discriminate: the lexical match stays first
      expect((await memory.contextFor('this month Stalwart mail rule', 8000, { semantic: false }))[0]!.key).toBe('mail-rule');
    } finally {
      vi.useRealTimers();
    }
  });
});
