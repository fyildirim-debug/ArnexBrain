import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';

let memory: import('./service.js').MemoryService;
let skill: import('../skills/registry.js').BuiltinSkill;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-mem-'));
/** The same tests also run with storage v3 on (ARNEX_STORAGE_V3_TEST=on) */
const V3 = process.env.ARNEX_STORAGE_V3_TEST === 'on';
/** Number of summary blob rows on the legacy path, of summary table rows in v3 */
const summaryRows = async (store: import('../store/types.js').Store, level: 'theme' | 'area') => V3
  ? store.rows.count('summaries', [{ op: 'equal', col: 'level', values: [level] }])
  : (await store.listSecrets(level === 'theme' ? 'memory-themes' : 'memory-areas')).length;

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { MemoryService } = await import('./service.js');
  const { KnowledgeService } = await import('../knowledge/service.js');
  const { knowledgeSkill } = await import('../knowledge/skill.js');
  const store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  memory = new MemoryService(store);
  skill = knowledgeSkill(new KnowledgeService(store, memory), memory);
});
afterAll(() => rmTemp(dir));

const call = async (tool: string, input: Record<string, unknown>) => {
  const r = await skill.handlers.get(tool)!(input, {});
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(r.text) as Record<string, unknown>;
  } catch {
    data = { message: r.text };
  }
  return { ok: r.ok, data, text: r.text };
};

describe('persistent memory', () => {
  it('saves a fact, derives a key and puts it into the instructions', async () => {
    const r = await call('memory_save', { text: 'Alex runs the Dokploy panel at deploy.example.com.', category: 'infrastructure' });
    expect(r.ok).toBe(true);
    expect(r.data.created).toBe(true);
    expect(typeof r.data.key).toBe('string');
    const text = await memory.instructionsText();
    expect(text).toContain('**Infrastructure**');
    expect(text).toContain('deploy.example.com');
  });

  it('the same key adds no row: it overwrites and the revision goes up', async () => {
    const first = await call('memory_save', { text: 'ArnexBrain version is 0.1.0.', key: 'arnexbrain-version', category: 'project' });
    expect(first.data.created).toBe(true);
    const second = await call('memory_save', { text: 'ArnexBrain version is 0.2.0.', key: 'arnexbrain-version', category: 'project' });
    expect(second.data.created).toBeUndefined();
    expect(second.data.updated).toBe(true);
    expect(second.data.revision).toBe(2);
    expect(second.data.replaced).toBe('ArnexBrain version is 0.1.0.');
    expect((await memory.list({ q: 'arnexbrain version' })).length).toBe(1);
  });

  it('does not save very similar text twice even without a key', async () => {
    const a = await call('memory_save', { text: 'Alex writes commit messages in English and keeps them short.', category: 'preference' });
    expect(a.data.created).toBe(true);
    const b = await call('memory_save', { text: 'Alex keeps commit messages short and writes them in English.', category: 'preference' });
    expect(b.data.updated).toBe(true);
    expect((await memory.list({ q: 'commit' })).length).toBe(1);
  });

  it('updates and deletes; an entry is reachable by key too', async () => {
    const up = await call('memory_update', { id: 'arnexbrain-version', text: 'ArnexBrain version is 0.3.0.', pinned: true });
    expect(up.ok).toBe(true);
    expect(up.data.revision).toBe(3);
    expect((await memory.get('arnexbrain-version')).pinned).toBe(true);

    const pinnedFirst = await memory.instructionsText();
    expect(pinnedFirst.indexOf('0.3.0')).toBeGreaterThan(-1);

    const del = await call('memory_delete', { ids: ['arnexbrain-version', 'missing-entry'] });
    expect(del.ok).toBe(true);
    expect(del.data.deleted).toEqual(['arnexbrain-version']);
    expect(del.data.missing).toEqual(['missing-entry']);
    await expect(memory.get('arnexbrain-version')).rejects.toThrow('No such memory entry');
  });

  it('does not save a named secret; saves a fact that looks like an id (Drive, YouTube)', async () => {
    const secret = await call('memory_save', { text: 'Dokploy admin password: Abc123!x', category: 'infrastructure' });
    expect(secret.ok).toBe(false);
    expect(secret.text).toContain('Vault');
    const drive = await call('memory_save', { text: 'Acme backup Drive folder id 1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvW', category: 'project' });
    expect(drive.ok).toBe(true);
    const env = await call('memory_save', { text: 'The Acme project uses PRIMARY_KEY=id.', category: 'project' });
    expect(env.ok).toBe(true);
  });

  it('validates: empty text, long text, invalid category', async () => {
    expect((await call('memory_save', { text: '   ' })).ok).toBe(false);
    expect((await call('memory_save', { text: 'x'.repeat(601) })).ok).toBe(false);
    expect((await call('memory_save', { text: 'valid text', category: 'none' })).ok).toBe(false);
    expect((await call('memory_delete', { ids: [] })).ok).toBe(false);
  });

  it('lists, filters and returns statistics', async () => {
    const all = await call('memory_list', {});
    expect((all.data.items as unknown[]).length).toBeGreaterThan(0);
    const filtered = await call('memory_list', { category: 'infrastructure' });
    expect((filtered.data.items as { category: string }[]).every((i) => i.category === 'infrastructure')).toBe(true);
    const stats = await memory.stats();
    expect(stats.total).toBe((all.data.items as unknown[]).length);
  });

  it('rule_add writes a document, not a fact', async () => {
    const r = await call('rule_add', { title: 'Writing rules', text: 'Write in English.' });
    expect(r.ok).toBe(true);
    expect(r.data.slug).toBe('writing-rules');
    expect((await call('memory_list', { query: 'Write in English.' })).data.items).toEqual([]);
  });

  it('the neuron graph returns explicit related links and project links', async () => {
    await memory.save({ key: 'graph-a', text: 'Graph main entry.', project: 'Graph', tags: ['related:graph-b'] });
    await memory.save({ key: 'graph-b', text: 'Graph linked entry.', project: 'Graph' });
    const graph = await memory.graph();
    expect(graph.nodes.map((n) => n.key)).toEqual(expect.arrayContaining(['graph-a', 'graph-b']));
    expect(graph.edges.some((e) => e.kind === 'related' && e.source === 'graph-a' && e.target === 'graph-b')).toBe(true);
  });

  it('reads typed relations from rel:<type>:<key> tags; a type may contain an underscore', async () => {
    const { relationsOf } = await import('./service.js');
    await memory.save({ key: 'rel-app', text: 'The Relation app runs on the Relation server.', tags: ['rel:depends_on:rel-server', 'rel:unknown_type:rel-server'] });
    await memory.save({ key: 'rel-server', text: 'The Relation server is a virtual machine.' });
    expect(relationsOf(await memory.get('rel-app'))).toEqual([{ type: 'depends_on', key: 'rel-server' }]);
    expect((await memory.graph()).edges).toContainEqual({ source: 'rel-app', target: 'rel-server', kind: 'related', rel: 'depends_on' });
    expect((await memory.contextBundle('Relation app', 5000)).compiledText).toContain('relation: depends on → rel-server');
  });

  it('recognises a question about the past in Turkish and in English', async () => {
    const { temporalIntent } = await import('./service.js');
    for (const q of ['eskiden hangi sunucudaydı', 'geçen ay adresi neydi', 'what was the address before the change', 'which server did we use previously', 'where was it hosted last year']) expect(temporalIntent(q), q).toBe(true);
    for (const q of ['Dokploy paneli hangi adreste', 'where is the Dokploy panel']) expect(temporalIntent(q), q).toBe(false);
  });

  it('produces a revision history and a compiled context', async () => {
    await memory.save({ key: 'context-a', text: 'The live ArnexBrain MCP address is brain.example.com.', project: 'ArnexBrain', category: 'infrastructure', tags: ['related:context-b'] });
    await memory.save({ key: 'context-b', text: 'ArnexBrain is protected with OAuth.', project: 'ArnexBrain', category: 'infrastructure' });
    await memory.update('context-a', { text: 'The live ArnexBrain MCP address is https://brain.example.com/mcp.' }, 'test');
    const revisions = await memory.history('context-a');
    expect(revisions.length).toBe(2);
    const bundle = await memory.contextBundle('live ArnexBrain MCP', 5000);
    expect(bundle.entries.map((e) => e.key)).toEqual(expect.arrayContaining(['context-a']));
    expect(bundle.entries.map((e) => e.key)).toContain('context-b');
    expect(bundle.compiledText).toContain('context-a');
    const tool = await call('memory_context', { question: 'live ArnexBrain MCP' });
    expect(tool.ok).toBe(true);
    expect(tool.data.fingerprint).toEqual(expect.any(String));
  });
});

describe('entry id, deduplication and cache', () => {
  async function fresh(name: string) {
    const { SqliteStore } = await import('../store/sqlite.js');
    const { MemoryService } = await import('./service.js');
    const store = new SqliteStore(path.join(dir, `${name}.db`));
    await store.init();
    return { store, memory: new MemoryService(store) };
  }

  it('a new entry under the old key of a renamed entry does not overwrite the old row', async () => {
    const { store, memory: m } = await fresh('rename');
    const first = (await m.save({ key: 'old-name', text: 'The first fact text stays here.' })).entry;
    await m.update(first.id, { key: 'new-name' });
    const second = await m.save({ key: 'old-name', text: 'A completely different second fact.' });
    expect(second.created).toBe(true);
    expect(second.entry.id).not.toBe(first.id);
    expect(second.entry.id).toMatch(/^[0-9a-f]{32}$/);
    expect(await m.get('new-name')).toMatchObject({ id: first.id, text: 'The first fact text stays here.' });
    expect((await m.get('old-name')).text).toBe('A completely different second fact.');
    expect(await store.listMemories()).toHaveLength(2);
    // Saving the same key again updates the row with the new id; no third row is added
    const again = await m.save({ key: 'old-name', text: 'A completely different second fact, updated.' });
    expect(again).toMatchObject({ created: false });
    expect(again.entry.id).toBe(second.entry.id);
    expect(await store.listMemories()).toHaveLength(2);
    // A key cannot be changed to one that is used by another entry
    await expect(m.update(first.id, { key: 'old-name' })).rejects.toThrow('already used by another entry');
  });

  it('a new entry under the key of a trashed entry does not overwrite the trash copy', async () => {
    const { memory: m } = await fresh('trash-id');
    const old = (await m.save({ key: 'trash-key', text: 'First fact that goes to the trash.' })).entry;
    await m.remove(old.id);
    const again = (await m.save({ key: 'trash-key', text: 'New fact arriving with the same key.' })).entry;
    expect(again.id).not.toBe(old.id);
    await m.remove(again.id);
    const trash = await m.deleted();
    expect(trash.map((t) => t.entry.text).sort()).toEqual(['First fact that goes to the trash.', 'New fact arriving with the same key.']);
    // The first entry can be restored; the second is refused because the key is in use, neither is overwritten
    await m.restoreDeleted(old.id);
    await expect(m.restoreDeleted(again.id)).rejects.toThrow('in use');
    expect((await m.get('trash-key')).text).toBe('First fact that goes to the trash.');
  });

  it('with an explicit, different key similar text does not overwrite another entry', async () => {
    const { memory: m } = await fresh('near-dup');
    const a = (await m.save({ key: 'acme-database', text: 'The Acme project uses the Appwrite database.', project: 'Acme' })).entry;
    const b = await m.save({ key: 'acme-database-backup', text: 'The Acme project uses the Appwrite database as well.', project: 'Acme' });
    expect(b.created).toBe(true);
    expect((await m.get(a.id)).text).toBe('The Acme project uses the Appwrite database.');
    expect(await m.previewMatch({ key: 'another-key', text: 'The Acme project uses the Appwrite database.', project: 'Acme' })).toBeNull();
    // Without a key a near duplicate (≥ 0.75, same project) updates the existing entry
    const c = await m.save({ text: 'The Acme project uses the Appwrite database.', project: 'Acme' });
    expect(c.created).toBe(false);
    expect((await m.all()).length).toBe(2);
  });

  it('link and verification tags are kept when the same fact is saved again', async () => {
    const { memory: m } = await fresh('system-tags');
    const e = (await m.save({ key: 'connection', text: 'The Dokploy panel is at deploy.example.com.', tags: ['old'] })).entry;
    await m.update(e.id, { tags: ['old', 'related:other', 'vault:v1', 'verified:2026-09-01'] });
    const r = await m.save({ key: 'connection', text: 'The Dokploy panel runs at deploy.example.com.', tags: ['new'] });
    expect(r.entry.tags).toEqual(expect.arrayContaining(['related:other', 'vault:v1', 'verified:2026-09-01', 'new']));
    expect(r.entry.tags).not.toContain('old');
  });

  it('writes do not re-list the table; the cache updates only the entry written', async () => {
    const { store, memory: m } = await fresh('cache');
    const list = vi.spyOn(store, 'listMemories');
    await m.all();
    const saved = [];
    for (let i = 0; i < 5; i++) saved.push((await m.save({ key: `cache-${i}`, text: `Cache fact ${i} ${'q'.repeat(i)}.` })).entry);
    await m.update(saved[0]!.id, { text: 'Cache fact zero was updated.', pinned: true });
    await m.remove(saved[1]!.id);
    await m.restoreDeleted(saved[1]!.id);
    await m.remove(saved[2]!.id);
    const all = await m.all();
    expect(list).toHaveBeenCalledTimes(1);
    expect(all.map((e) => e.key).sort()).toEqual(['cache-0', 'cache-1', 'cache-3', 'cache-4']);
    // The pinned entry comes first, with current content
    expect(all[0]).toMatchObject({ key: 'cache-0', text: 'Cache fact zero was updated.' });
    expect((await m.contextFor('Cache fact')).length).toBeGreaterThan(0);
    // An explicit refresh re-reads the table and gives the same result
    m.invalidate();
    expect((await m.all()).map((e) => e.key).sort()).toEqual(all.map((e) => e.key).sort());
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('a row written outside the cache (restore) is not overwritten when saved under the same key: it is updated', async () => {
    const { rowId } = await import('../crypto.js');
    const { store, memory: m } = await fresh('stale-cache');
    await m.save({ key: 'another-fact', text: 'The first fact that warms the cache.' });
    await m.all();
    // A row written straight to the store by restoreBackup while the server runs
    await store.putMemory({
      id: rowId('memory', 'server-ip'), key: 'server-ip', text: 'The server IP address is 203.0.113.10.', category: 'infrastructure', project: null,
      tags: JSON.stringify(['related:another-fact', 'verified:2026-09-01']), pinned: true, source: 'mcp', revision: 7,
      createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-02T00:00:00.000Z',
    });
    const r = await m.save({ key: 'server-ip', text: 'The server IP address is 198.51.100.143.' });
    expect(r.created).toBe(false);
    expect(r.replaced).toBe('The server IP address is 203.0.113.10.');
    expect(r.entry).toMatchObject({ id: rowId('memory', 'server-ip'), pinned: true, revision: 8, createdAt: '2025-01-01T00:00:00.000Z' });
    expect(r.entry.tags).toEqual(expect.arrayContaining(['related:another-fact', 'verified:2026-09-01']));
    expect(await store.listMemories()).toHaveLength(2);
    // The create-only path sees the existing row too
    await store.putMemory({ id: rowId('memory', 'outside-entry'), key: 'outside-entry', text: 'A fact written from outside.', category: 'fact', project: null, tags: '[]', pinned: false, source: 'mcp', revision: 1, createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' });
    await expect(m.save({ key: 'outside-entry', text: 'A fact trying to overwrite it.' }, 'mcp', { createOnly: true })).rejects.toThrow('only a new entry');
    expect((await store.getMemory(rowId('memory', 'outside-entry')))!.text).toBe('A fact written from outside.');
  });

  it('when a cluster changes the old theme and area are not deleted; they are marked stale and stay out of context', async () => {
    const { store, memory: m } = await fresh('stale-themes');
    const at = '2026-09-01T00:00:00.000Z';
    await m.saveTheme({ id: 't-old', name: 'Old theme', summary: 'Old summary.', members: ['a', 'b', 'c'], conflicts: [], updatedAt: at });
    await m.saveTheme({ id: 't-new', name: 'New theme', summary: 'New summary.', members: ['a', 'b', 'c', 'd'], conflicts: [], updatedAt: at }, ['t-old']);
    expect((await m.themes()).map((t) => t.id)).toEqual(['t-new']);
    expect((await m.themesFor(['a'])).map((t) => t.name)).toEqual(['New theme']);
    expect(await summaryRows(store, 'theme')).toBe(2);
    // Even when not given explicitly, a current theme whose members overlap by more than half is the old form of the same cluster
    await m.saveTheme({ id: 't-last', name: 'Last theme', summary: 'Last summary.', members: ['a', 'b', 'c', 'd', 'e'], conflicts: [], updatedAt: at });
    expect((await m.themes()).map((t) => t.id)).toEqual(['t-last']);
    const stale = await m.staleSummaries();
    expect(stale.themes.map((t) => [t.id, t.supersededBy]).sort()).toEqual([['t-new', 't-last'], ['t-old', 't-new']]);
    expect(stale.themes.every((t) => t.summary && t.staleAt)).toBe(true);
    // An unrelated theme is left alone
    await m.saveTheme({ id: 't-other', name: 'Other', summary: 'Other summary.', members: ['x', 'y', 'z'], conflicts: [], updatedAt: at });
    expect((await m.themes()).map((t) => t.id).sort()).toEqual(['t-last', 't-other']);
    await m.saveArea({ id: 'a-old', name: 'Old area', summary: 'Old.', members: ['a', 'b'], updatedAt: at });
    await m.saveArea({ id: 'a-new', name: 'New area', summary: 'New.', members: ['a', 'b', 'c'], updatedAt: at }, ['a-old']);
    expect((await m.areasFor(['a'])).map((x) => x.id)).toEqual(['a-new']);
    expect((await m.staleSummaries()).areas.map((x) => x.id)).toEqual(['a-old']);
    expect(await summaryRows(store, 'area')).toBe(2);
  });
});
