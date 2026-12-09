import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { W } from '../store/rows.js';
import { VaultService } from '../vault/service.js';
import { MemoryService } from '../memory/service.js';
import { MemoryAiControl } from '../memory/control.js';
import { KnowledgeService } from './service.js';
import { FACTS_MAX, knowledgeSkill } from './skill.js';
import { rmTemp } from '../test/tmp.js';

/**
 * knowledge_memory_process facts[]: facts the client knows for certain are written like
 * knowledge_memory_save without calling the model; text is optional (one of the two is required). The
 * same tests also run with storage v3 on (ARNEX_STORAGE_V3_TEST=on): facts are written under a single piece of evidence.
 */
let dir: string, store: SqliteStore, memory: MemoryService, control: MemoryAiControl;
let call: (input: Record<string, unknown>) => Promise<{ ok: boolean; data: Record<string, unknown> }>;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-ingest-facts-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store);
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
  control = new MemoryAiControl(store, memory, vault);
  const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, control.ai);
  call = async (input) => {
    const r = await skill.handlers.get('memory_process')!(input, { clientId: 'claude-code' });
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(r.text) as Record<string, unknown>;
    } catch {
      data = { message: r.text };
    }
    return { ok: r.ok, data };
  };
});
afterEach(() => { vi.unstubAllGlobals(); rmTemp(dir); });

const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
/** There must be no model call: every call is recorded and returns an error */
const noModel = () => {
  const mock = vi.fn(async () => new Response('', { status: 500 }));
  vi.stubGlobal('fetch', mock);
  return mock;
};

describe('knowledge_memory_process facts[]', () => {
  it('facts only: written like knowledge_memory_save without calling the model (source mcp); returns a result per fact', async () => {
    const fetch = noModel();
    const r = await call({ facts: [
      { text: 'Alex runs the Acme app on port 8081.', key: 'acme-port', category: 'infrastructure', project: 'Acme', tags: ['port'] },
      { text: 'Alex prefers the Zed editor.', key: 'editor-preference', category: 'preference', pinned: true },
    ] });
    expect(r.ok).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(r.data.facts).toEqual([
      expect.objectContaining({ i: 0, applied: true, created: true, key: 'acme-port', category: 'infrastructure' }),
      expect.objectContaining({ i: 1, applied: true, created: true, key: 'editor-preference', category: 'preference' }),
    ]);
    expect(String(r.data.note)).toContain('2/2 facts written without calling the model');
    expect(await memory.get('acme-port')).toMatchObject({ text: 'Alex runs the Acme app on port 8081.', source: 'mcp', project: 'Acme', tags: ['port'] });
    expect((await memory.get('editor-preference')).pinned).toBe(true);
    // When the same key arrives again no new row is created, it is overwritten (like knowledge_memory_save)
    const again = await call({ facts: [{ text: 'Alex runs the Acme app on port 8082.', key: 'acme-port', category: 'infrastructure', project: 'Acme' }] });
    expect((again.data.facts as Array<Record<string, unknown>>)[0]).toMatchObject({ applied: true, updated: true, key: 'acme-port' });
    expect((await memory.all()).filter((e) => e.key.startsWith('acme-port'))).toHaveLength(1);
    const s = memory.storageNow();
    expect(!!s).toBe(process.env.ARNEX_STORAGE_V3_TEST === 'on');
    if (s) {
      // Storage v3: facts are written under a single piece of evidence (mcp-memory, tool memory_process); versions are tied to it
      const eps = await Promise.all((await s.episodes.list([W.eq('kind', 'mcp-memory')], { limit: 10 })).map((row) => s.episodes.open(row)));
      expect(eps.map((e) => [e.meta.tool, e.meta.facts, e.state, e.actor])).toEqual([['memory_process', 2, 'na', 'claude-code'], ['memory_process', 1, 'na', 'claude-code']]);
      expect(r.data.factsEpisodeId).toBe(eps[0]!.id);
    }
  });

  it('a fact whose quote is not in the text of the same call is skipped; the others are written and text is processed by the model', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (!init?.body) return new Response('', { status: 404 });
      sent.push(String(init.body));
      return chat({ actions: [] });
    }));
    const text = 'Alex moved the Acme server to port 8081. He also decided that backups are taken at 03:00 at night.';
    const r = await call({ text, facts: [
      { text: 'The Acme server runs on port 8081.', key: 'acme-port', category: 'infrastructure', quote: '“moved the Acme server to port 8081.”' },
      { text: 'The Acme server runs on port 9090.', key: 'acme-port-new', category: 'infrastructure', quote: 'moved the Acme server to port 9090' },
      { text: 'Acme backups are taken at night.', key: 'acme-backup', quote: 'at night' },
      { text: '   ', key: 'empty' },
    ] });
    expect(r.ok).toBe(true);
    const facts = r.data.facts as Array<Record<string, unknown>>;
    expect(facts.map((f) => [f.key, f.applied])).toEqual([['acme-port', true], ['acme-port-new', false], ['acme-backup', false], ['empty', false]]);
    expect(facts[0]!.quote).toBe('“moved the Acme server to port 8081.”');
    expect(String(facts[1]!.reason)).toContain('evidence quote is not in the text');
    expect(String(facts[2]!.reason)).toContain('too short');
    expect(String(facts[3]!.reason)).toContain('text is missing');
    await expect(memory.get('acme-port-new')).rejects.toThrow();
    // The free text is still processed by the model; the model sees the entry the client wrote (so it does not propose it again)
    expect(r.data).toMatchObject({ mode: 'ai', ungrounded: 0 });
    expect(sent).toHaveLength(1);
    const user = (JSON.parse(sent[0]!).messages as Array<{ content: string }>).at(-1)!.content;
    expect(user).toContain('- [acme-port] The Acme server runs on port 8081.');
    expect(user).not.toContain('acme-port-new');
    const s = memory.storageNow();
    if (s) {
      // The queue item shows the evidence of the facts and the keys written (they are also given to the model if the brain reprocesses it)
      const [ingest] = await Promise.all((await s.episodes.list([W.eq('kind', 'ingest')], { limit: 5 })).map((row) => s.episodes.open(row)));
      expect(ingest!.meta).toMatchObject({ tool: 'memory_process', clientKeys: ['acme-port'], factsEpisode: r.data.factsEpisodeId });
      expect(ingest!.state).toBe('done');
    }
  });

  it('verifies a quote against Turkish text (case and diacritic folding)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [] }) : new Response('', { status: 404 }))));
    const r = await call({ text: 'Alex Acme sunucusunu İstanbul bölgesine taşıdı.', facts: [
      { text: 'Acme sunucusu İstanbul bölgesinde çalışır.', key: 'acme-bolge', category: 'infrastructure', quote: 'ACME SUNUCUSUNU ISTANBUL BOLGESINE TASIDI' },
    ] });
    expect((r.data.facts as Array<Record<string, unknown>>)[0]).toMatchObject({ applied: true, key: 'acme-bolge' });
    expect((await memory.get('acme-bolge')).text).toBe('Acme sunucusu İstanbul bölgesinde çalışır.');
  });

  it('at most 10 facts: more are rejected without writing anything; text or facts is required; a quote cannot be verified without text', async () => {
    const fetch = noModel();
    const many = Array.from({ length: FACTS_MAX + 1 }, (_, i) => ({ text: `Fact number ${i + 10} is on record.`, key: `fact-${i}` }));
    const over = await call({ facts: many });
    expect(over.ok).toBe(false);
    expect(String(over.data.message)).toContain(`at most ${FACTS_MAX} facts`);
    expect(await memory.all()).toEqual([]);
    const ten = await call({ facts: many.slice(0, FACTS_MAX) });
    expect(ten.ok).toBe(true);
    expect((await memory.all()).length).toBe(FACTS_MAX);
    const none = await call({ facts: [] });
    expect(none.ok).toBe(false);
    expect(String(none.data.message)).toContain('at least one is required');
    expect((await call({})).ok).toBe(false);
    const quoted = await call({ facts: [{ text: 'The Acme server runs on port 8081.', key: 'acme-port', quote: 'Acme server runs on port 8081' }] });
    expect(quoted.ok).toBe(false);
    expect(String((quoted.data.facts as Array<Record<string, unknown>>)[0]!.reason)).toContain('no text to verify it against');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a fact carrying a secret is rejected like knowledge_memory_save; if none is written the evidence becomes rejected', async () => {
    noModel();
    const r = await call({ facts: [{ text: 'Server password: password=Sup3rSecretValue!2026', key: 'password' }] });
    expect(r.ok).toBe(false);
    const [f] = r.data.facts as Array<Record<string, unknown>>;
    expect(f).toMatchObject({ i: 0, applied: false });
    expect(await memory.all()).toEqual([]);
    const s = memory.storageNow();
    if (s) {
      const [ep] = await Promise.all((await s.episodes.list([W.eq('kind', 'mcp-memory')], { limit: 5 })).map((row) => s.episodes.open(row)));
      expect(ep!.state).toBe('rejected');
      expect(ep!.body).not.toContain('Sup3rSecretValue');
    }
  });

  it('when the same key (in its shortened form) occurs in several facts of one call none of them is written; the others are', async () => {
    const fetch = noModel();
    const r = await call({ facts: [
      { text: 'Acme runs on port 8081.', key: 'acme-port', category: 'infrastructure' },
      { text: 'Acme runs on port 9090.', key: 'Acme Port', category: 'infrastructure' },
      { text: 'Alex prefers the Zed editor.', key: 'editor-preference', category: 'preference' },
    ] });
    expect(r.ok).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    const facts = r.data.facts as Array<Record<string, unknown>>;
    expect(facts.map((f) => [f.i, f.key, f.applied])).toEqual([[0, 'acme-port', false], [1, 'acme-port', false], [2, 'editor-preference', true]]);
    for (const f of facts.slice(0, 2)) expect(String(f.reason)).toContain("2 facts in the same call have the key 'acme-port'");
    await expect(memory.get('acme-port')).rejects.toThrow();
    expect((await memory.get('editor-preference')).text).toBe('Alex prefers the Zed editor.');
    expect(String(r.data.note)).toContain('1/3 facts written without calling the model');
  });

  it('if processing the text throws, the facts[] results come back together with the error (no secret leaks)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => chat({ actions: [] })));
    vi.spyOn(control.ai, 'process').mockRejectedValueOnce(new Error('something broke: password=Sup3rSecretValue!2026'));
    const r = await call({ text: 'Alex takes the Acme backups at night.', facts: [{ text: 'Acme backups are taken at night.', key: 'acme-backup', category: 'infrastructure' }] });
    expect(r.ok).toBe(false);
    expect((r.data.facts as Array<Record<string, unknown>>)[0]).toMatchObject({ applied: true, key: 'acme-backup' });
    expect(String(r.data.error)).toContain('Unexpected error');
    expect(JSON.stringify(r.data)).not.toContain('Sup3rSecretValue');
    expect((await memory.get('acme-backup')).text).toBe('Acme backups are taken at night.');
    const s = memory.storageNow();
    if (s) {
      // The text stays in the queue (lease released); the brain reprocesses it later
      expect(r.data).toMatchObject({ queued: true });
      const [ingest] = await s.episodes.list([W.eq('kind', 'ingest')], { limit: 5 });
      expect(ingest!.state).toBe('new');
      expect(r.data.episodeId).toBe(ingest!.$id);
    }
  });

  it('when the same text is sent again the model is not called (cached); facts are still written', async () => {
    const plan = vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [{ action: 'create', key: 'acme-backup', text: 'Acme backups are taken at 03:00 at night.', category: 'infrastructure', evidence: 'the Acme backups are taken at 03:00 at night', confidence: 0.95 }] }) : new Response('', { status: 404 })));
    vi.stubGlobal('fetch', plan);
    const text = 'Alex decided that the Acme backups are taken at 03:00 at night.';
    const first = await call({ text });
    expect(first.data).toMatchObject({ mode: 'ai', ungrounded: 0 });
    expect((await memory.get('acme-backup')).text).toBe('Acme backups are taken at 03:00 at night.');
    const second = await call({ text, facts: [{ text: 'Acme backups are uploaded to a Drive folder.', key: 'acme-backup-location', category: 'infrastructure' }] });
    expect(second.data).toMatchObject({ mode: 'ai', cached: true, previous: { applied: 1 } });
    expect((second.data.facts as Array<Record<string, unknown>>)[0]).toMatchObject({ applied: true, key: 'acme-backup-location' });
    expect(plan.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
  });
});

describe('knowledge_memory_process write failure', () => {
  it('if writing an action fails transiently the text stays in the queue (queued) and the fact is written later', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => init?.body
      ? chat({ actions: [{ action: 'create', key: 'backup-time', text: 'Backups run every night at 02:30 UTC.', category: 'infrastructure', evidence: 'Backups are taken every night at 02:30 UTC', confidence: 0.97 }] })
      : new Response('', { status: 404 })));
    const save = vi.spyOn(memory, 'save').mockRejectedValueOnce(new Error('Appwrite HTTP 503'));
    const r = await call({ text: 'Backups are taken every night at 02:30 UTC.' });
    expect(r.ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect((await memory.all()).some((m) => m.key === 'backup-time')).toBe(false);
    const s = await memory.storage();
    if (s) {
      // v3: the input does not count as finished, it stays in the queue and the client gets queued
      expect(r.data).toMatchObject({ queued: true });
      const rows = await s.rows.list('episodes', { where: [W.eq('kind', 'ingest')], limit: 10 });
      expect(rows.map((x) => x.state)).toEqual(['new']);
    }
    // When the same text is sent again it is reprocessed and written, because the cache does not keep the failed round
    save.mockRestore();
    const again = await call({ text: 'Backups are taken every night at 02:30 UTC.' });
    expect(again.data.cached).toBeUndefined();
    expect((await memory.all()).find((m) => m.key === 'backup-time')?.text).toBe('Backups run every night at 02:30 UTC.');
  });
});

