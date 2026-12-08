import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { FileStore } from '../store/file.js';
import { W } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { Store } from '../store/types.js';
import { MemoryService, SOURCES } from '../memory/service.js';
import { withWrite } from './context.js';
import { PURGED_TEXT, VersionRepo } from './versions.js';
import { factHash } from '../store/heads.js';
import { StorageV3, attachStorage } from './v3.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-facts-'));
afterAll(() => rmTemp(dir));

const kinds: Array<[string, () => Promise<Store>]> = [
  ['FileStore', async () => {
    const s = new FileStore(path.join(dir, `f-${Math.random().toString(36).slice(2)}.json`));
    await s.init();
    return s;
  }],
  ['AppwriteStore (fake REST)', async () => fakeAppwrite().store()],
];

async function setup(make: () => Promise<Store>) {
  const store = await make();
  const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
  expect(await storage.activate()).toBe(true);
  const memory = new MemoryService(store, { vectorPath: null });
  const versions = async (factId: string) => storage.versions.forFact(factId);
  const openEdges = async () => storage.rows.list(V3.edges, { where: [W.eq('status', 'open')], limit: 1000 });
  return { store, storage, memory, versions, openEdges };
}

describe.each(kinds)('facts (v3): %s', (_name, make) => {
  it('version chain: create, update, touch, rename, trash, restore; head pointer and unbounded history', async () => {
    const { store, storage, memory, versions } = await setup(make);
    const a = (await memory.save({ key: 'server-ip', text: 'Server IP address 10.0.0.1.', category: 'infrastructure' })).entry;
    for (let i = 2; i <= 35; i++) await memory.save({ key: 'server-ip', text: `Server IP address 10.0.0.${i}.`, category: 'infrastructure' });
    // A touch in the same millisecond does not change the snapshot (the version id stays the same, no row is written);
    // this can happen on a fast machine: let the clock advance
    await new Promise((r) => setTimeout(r, 3));
    await memory.save({ key: 'server-ip', text: 'Server IP address 10.0.0.35.', category: 'infrastructure' }); // touch (same text)
    const head = (await store.getMemory(a.id))!;
    expect(head.revision).toBe(35);
    const rows = await versions(a.id);
    expect(rows.map((r) => r.op)).toEqual(['create', ...Array(34).fill('update'), 'touch']);
    expect(head.versionId).toBe(rows.at(-1)!.$id);
    expect(head.contentHash).toBe(rows.at(-1)!.snapshotHash);
    // Every version links to the previous one; history is not limited to 30, the last record is the current state
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.prevVersionId).toBe(rows[i - 1]!.$id);
    const history = await memory.history('server-ip');
    expect(history).toHaveLength(36);
    expect(history.at(-1)!.entry).toMatchObject({ text: 'Server IP address 10.0.0.35.', revision: 35 });
    expect(history.map((h) => h.reason).slice(0, 2)).toEqual(['create', 'update']);
    // The record format did not change: internal fields do not enter the record
    expect(Object.keys(await memory.get('server-ip')).sort()).toEqual(['category', 'createdAt', 'id', 'key', 'pinned', 'project', 'revision', 'source', 'tags', 'text', 'updatedAt']);
    // Rename → trash → restore
    await memory.update(a.id, { key: 'main-server-ip' });
    await withWrite({ episodeId: 'ep-test-1' }, () => memory.remove('main-server-ip', { reason: 'trial' }));
    expect(await store.getMemory(a.id)).toBeNull();
    const trashed = await memory.deleted();
    expect(trashed.map((t) => [t.entry.key, t.reason, t.by])).toEqual([['main-server-ip', 'trial', 'mcp']]);
    // The history of a trashed fact can also be read (by id or key)
    expect((await memory.history(a.id)).at(-1)!.reason).toBe('trial');
    expect((await memory.history('main-server-ip')).length).toBe(38);
    const trashRow = (await versions(a.id)).find((r) => r.op === 'trash')!;
    expect(trashRow.episodeId).toBe('ep-test-1');
    expect(VersionRepo.meta(trashRow)).toEqual({ replacementKey: '', by: 'mcp' });
    const restored = await memory.restoreDeleted(a.id);
    expect(restored.revision).toBe(37);
    expect(await memory.deleted()).toEqual([]);
    const after = await versions(a.id);
    expect(after.at(-1)).toMatchObject({ op: 'restore', prevVersionId: trashRow.$id });
    expect((await store.getMemory(a.id))!.versionId).toBe(after.at(-1)!.$id);
    expect((await memory.history(a.id)).length).toBe(39);
    // Frozen blobs were not written
    expect(await store.listSecrets('memory-history')).toEqual([]);
    expect(await store.listSecrets('memory-ai-trash')).toEqual([]);
    void storage;
  });

  it('the baseline version is written once for an old head; an external write (old code) is closed with a reconcile version', async () => {
    const { store, memory, versions } = await setup(make);
    const now = '2025-05-05T05:05:05.000Z';
    const id = 'b'.repeat(32);
    await store.putMemory({ id, key: 'old-head', text: 'A fact written before the migration.', category: 'fact', project: null, tags: '[]', pinned: false, source: 'mcp', revision: 3, createdAt: now, updatedAt: now });
    await memory.update(id, { text: 'Updated after the migration.' });
    await memory.update(id, { text: 'Updated once more.' });
    const rows = await versions(id);
    expect(rows.map((r) => [r.op, r.revision])).toEqual([['baseline', 3], ['update', 4], ['update', 5]]);
    expect(rows[0]!.recordedAt).toMatch(/^2025-05-05T05:05:05/);
    // The legacy code path changes the head (versionId stays the same, the content changes) → the next write reconciles
    const cur = (await store.getMemory(id))!;
    const { versionId: _v, contentHash: _h, stamp: _s, ...plain } = cur;
    await store.putMemory({ ...plain, text: 'Old code wrote this.', revision: 6, updatedAt: new Date().toISOString() });
    memory.invalidate();
    await memory.update(id, { text: 'v3 rewrote it.' });
    const after = await versions(id);
    expect(after.map((r) => r.op)).toEqual(['baseline', 'update', 'update', 'reconcile', 'update']);
    expect(after[3]!.prevVersionId).toBe(after[2]!.$id);
    expect((await memory.history(id)).map((h) => h.entry.text)).toEqual(['A fact written before the migration.', 'Updated after the migration.', 'Updated once more.', 'Old code wrote this.', 'v3 rewrote it.']);
  });

  it('CAS conflict: the version is orphaned; the AI path is 409, the owner path refreshes and retries once', async () => {
    const { store, memory, versions } = await setup(make);
    const e = (await memory.save({ key: 'race', text: 'Fact before the race.' })).entry;
    const other = new MemoryService(store, { vectorPath: null });
    const original = store.updateMemoryIf.bind(store);
    let sneak = true;
    const spy = vi.spyOn(store, 'updateMemoryIf').mockImplementation(async (row, stamp) => {
      // After the version is written, just before the head changes, another writer changes the head
      if (sneak) {
        sneak = false;
        await other.update(e.id, { text: 'A write that slipped in.' }, 'panel');
      }
      return original(row, stamp);
    });
    await expect(memory.update(e.id, { tags: ['related:x'] }, SOURCES.link)).rejects.toThrow('changed in the meantime');
    expect((await memory.get('race')).text).toBe('A write that slipped in.');
    // A version that is not linked to a head does not enter history
    const orphan = (await versions(e.id)).find((r) => r.actor === SOURCES.link);
    expect(orphan).toBeDefined();
    expect((await memory.history('race')).some((h) => h.entry.source === SOURCES.link)).toBe(false);
    // The owner path (mcp) retries once in the same situation and succeeds
    sneak = true;
    const r = await memory.save({ key: 'race', text: "The owner's last word." }, 'mcp');
    expect(r.entry.text).toBe("The owner's last word.");
    expect((await memory.get('race')).text).toBe("The owner's last word.");
    spy.mockRestore();
  });

  it('aliases: when x → y is renamed get(x) returns y; the new x gets the alias; save(x) does not touch y', async () => {
    const { memory } = await setup(make);
    const y = (await memory.save({ key: 'old-key', text: 'The first fact text is here.' })).entry;
    await memory.update(y.id, { key: 'new-key' });
    expect((await memory.get('old-key')).id).toBe(y.id);
    const x = await memory.save({ key: 'old-key', text: 'A completely different second fact.' });
    expect(x.created).toBe(true);
    expect(x.entry.id).not.toBe(y.id);
    expect((await memory.get('old-key')).id).toBe(x.entry.id);
    expect((await memory.get('new-key')).text).toBe('The first fact text is here.');
    // A key longer than 36 characters also resolves through an alias
    const long = (await memory.save({ key: 'acme-app-production-environment-server-address', text: 'Acme production server myserver.' })).entry;
    await memory.update(long.id, { key: 'acme-production-server' });
    expect((await memory.get('acme-app-production-environment-server-address')).id).toBe(long.id);
  });

  it('edges: a link opens (with an evidence/job source), a symmetric link removed from one side stays open, merge, trash closes, restore opens a new epoch', async () => {
    const { memory, storage, openEdges } = await setup(make);
    const a = (await memory.save({ key: 'app', text: 'The Acme application uses Appwrite.' })).entry;
    const b = (await memory.save({ key: 'appwrite-server', text: 'Appwrite runs at appwrite.example.com.' })).entry;
    await withWrite({ episodeId: 'ep-link', jobId: 'job-link', confidence: 0.91 }, async () => {
      await memory.update(a.id, { tags: ['related:appwrite-server', 'rel:depends_on:appwrite-server', 'vault:v-1', 'doc:acme-notes'] }, SOURCES.link);
      await memory.update(b.id, { tags: ['related:app'] }, SOURCES.link);
    });
    let open = await openEdges();
    const types = open.map((e) => e.type).sort();
    expect(types).toEqual(['depends_on', 'doc', 'related', 'vault']);
    const related = open.find((e) => e.type === 'related')!;
    expect(related).toMatchObject({ episodeId: 'ep-link', jobId: 'job-link', createdBy: SOURCES.link, confidence: 0.91, epoch: 0 });
    expect(String(related.srcId) < String(related.dstId)).toBe(true);
    expect(open.find((e) => e.type === 'depends_on')).toMatchObject({ srcId: a.id, dstId: b.id, weight: 1 });
    // One side removes the tag: the symmetric link stays open because the other side still carries it
    await memory.update(a.id, { tags: ['rel:depends_on:appwrite-server', 'vault:v-1', 'doc:acme-notes'] });
    expect((await openEdges()).some((e) => e.type === 'related')).toBe(true);
    await memory.update(b.id, { tags: [] });
    expect((await openEdges()).some((e) => e.type === 'related')).toBe(false);
    // Trash: every open edge touching the fact closes; restore reopens with epoch+1
    await memory.remove(a.id);
    expect((await openEdges()).filter((e) => e.srcId === a.id || e.dstId === a.id)).toEqual([]);
    await memory.restoreDeleted(a.id);
    open = await openEdges();
    expect(open.filter((e) => e.srcId === a.id).map((e) => [e.type, e.epoch]).sort()).toEqual([['depends_on', 1], ['doc', 1], ['vault', 1]]);
    // Closed rows stay as history
    const all = await storage.rows.list(V3.edges, { where: [W.eq('srcId', a.id)], limit: 100 });
    expect(all.filter((e) => e.status === 'closed' && e.type !== 'related').map((e) => e.type).sort()).toEqual(['depends_on', 'doc', 'vault']);
    // Merge → merged_into
    const c = (await memory.save({ key: 'copy', text: 'Acme uses Appwrite (copy).' })).entry;
    await memory.update(c.id, { tags: ['merged-into:app'] }, SOURCES.merge);
    expect((await openEdges()).find((e) => e.type === 'merged_into')).toMatchObject({ srcId: c.id, dstId: a.id });
  });

  it('summaries: old themes and areas are not deleted, they are marked stale; row counts; a renamed member keeps matching', async () => {
    const { storage, memory } = await setup(make);
    const at = '2026-09-01T00:00:00.000Z';
    for (const k of ['a', 'b', 'c', 'd', 'e']) await memory.save({ key: k, text: `Fact ${k} ${'z'.repeat(k.charCodeAt(0) % 5)}.` });
    await memory.saveTheme({ id: 't-old', name: 'Old theme', summary: 'Old summary.', members: ['a', 'b', 'c'], conflicts: [], updatedAt: at });
    await memory.saveTheme({ id: 't-new', name: 'New theme', summary: 'New summary.', members: ['a', 'b', 'c', 'd'], conflicts: [], updatedAt: at }, ['t-old']);
    expect((await memory.themes()).map((t) => t.id)).toEqual(['t-new']);
    expect(await storage.rows.count(V3.summaries, [W.eq('level', 'theme')])).toBe(2);
    await memory.saveTheme({ id: 't-last', name: 'Last theme', summary: 'Last summary.', members: ['a', 'b', 'c', 'd', 'e'], conflicts: [], updatedAt: at });
    expect((await memory.themes()).map((t) => t.id)).toEqual(['t-last']);
    const stale = await memory.staleSummaries();
    expect(stale.themes.map((t) => [t.id, t.supersededBy]).sort()).toEqual([['t-new', 't-last'], ['t-old', 't-new']]);
    // A new version of the same sid: the old version is in history, it does not enter the stale list
    await memory.saveTheme({ id: 't-last', name: 'Last theme', summary: 'Last summary, current.', members: ['a', 'b', 'c', 'd', 'e'], conflicts: [], updatedAt: at });
    expect((await memory.staleSummaries()).themes.map((t) => t.id).sort()).toEqual(['t-new', 't-old']);
    expect((await memory.summaryVersions('t-last')).map((v) => v.summary)).toEqual(['Last summary.', 'Last summary, current.']);
    // Membership edges: summary row → fact
    const current = (await storage.rows.list(V3.summaries, { where: [W.eq('sid', 't-last'), W.eq('status', 'current')], limit: 5 }))[0]!;
    expect((await storage.edges.summaryMembers(current.$id)).length).toBe(5);
    // A renamed member shows in the theme under its new key
    await memory.update('a', { key: 'a-new' });
    memory.invalidate();
    expect((await memory.themesFor(['a-new'])).map((t) => t.id)).toEqual(['t-last']);
    // Areas
    await memory.saveArea({ id: 'a-old', name: 'Old area', summary: 'Old.', members: ['b', 'c'], updatedAt: at });
    await memory.saveArea({ id: 'a-new', name: 'New area', summary: 'New.', members: ['b', 'c', 'd'], updatedAt: at }, ['a-old']);
    expect((await memory.areasFor(['b'])).map((x) => x.id)).toEqual(['a-new']);
    expect((await memory.staleSummaries()).areas.map((x) => x.id)).toEqual(['a-old']);
    expect(await storage.rows.count(V3.summaries, [W.eq('level', 'area')])).toBe(2);
    expect(await memory.storedAreas()).toEqual([expect.not.objectContaining({ conflicts: expect.anything() })]);
  });

  it('versions written in the same millisecond are ordered by row order (forFact and history), independent of the database return order', async () => {
    const { storage, memory } = await setup(make);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.parse('2026-09-24T10:00:00.000Z'));
    const a = (await memory.save({ key: 'same-time', text: 'First state.' })).entry;
    await memory.save({ key: 'same-time', text: 'Second state.' });
    await memory.save({ key: 'same-time', text: 'Third state.' });
      const rows = await storage.versions.forFact(a.id);
      expect(new Set(rows.map((r) => r.recordedAt)).size).toBe(1);
      expect(rows.map((r) => Number(r.revision))).toEqual([1, 2, 3]);
    // Even if the database returns rows with equal times in another order (the order is undefined in Appwrite) the result is the same
      const list = storage.rows.list.bind(storage.rows);
      const reversed = vi.spyOn(storage.rows, 'list').mockImplementation(async (table, q) => {
        const out = await list(table, q);
        return table === V3.versions ? [...out].reverse() : out;
      });
      expect((await storage.versions.forFact(a.id)).map((r) => Number(r.revision))).toEqual([1, 2, 3]);
      reversed.mockRestore();
    // History also builds its own order: oldest first even if the versions arrive in reverse order
      const forFact = storage.versions.forFact.bind(storage.versions);
      const scrambled = vi.spyOn(storage.versions, 'forFact').mockImplementation(async (id) => [...(await forFact(id))].reverse());
    expect((await memory.history('same-time')).map((h) => h.entry.text)).toEqual(['First state.', 'Second state.', 'Third state.']);
      scrambled.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('permanent delete: leaves the trash list, the text in the versions is replaced with the marker; the id stays, the digest is recomputed from the deleted snapshot', async () => {
    const { memory, storage, versions } = await setup(make);
    const e = (await memory.save({ key: 'to-delete', text: 'A private fact that was requested to be deleted.' })).entry;
    await memory.update(e.id, { text: 'A private fact that was requested to be deleted, second state.' });
    await memory.remove(e.id);
    const before = await versions(e.id);
    await withWrite({ actor: 'alex@example.com' }, () => memory.purgeDeleted(e.id));
    expect(await memory.deleted()).toEqual([]);
    const after = await versions(e.id);
    expect(after.map((r) => r.$id)).toEqual([...before.map((r) => r.$id), expect.any(String)]);
    expect(after.at(-1)).toMatchObject({ op: 'purge', snapshot: null, prevVersionId: before.at(-1)!.$id, actor: 'alex@example.com' });
    for (const r of after.slice(0, -1)) {
      // No digest of the old text remains anywhere: the digest is the (keyed) digest of the deleted snapshot
      expect(r.snapshotHash).not.toBe(before.find((b) => b.$id === r.$id)!.snapshotHash);
      expect(r.snapshotHash).toBe(factHash(VersionRepo.decode(r)!));
      expect(VersionRepo.decode(r)!.text).toBe(PURGED_TEXT);
    }
    expect(JSON.stringify((await memory.history(e.id)).map((h) => h.entry.text))).not.toContain('private fact');
    await expect(memory.restoreDeleted(e.id)).rejects.toThrow('not found');
    // A new record with the same key gets another id (it does not mix with the old history)
    expect((await memory.save({ key: 'to-delete', text: 'New fact.' })).entry.id).not.toBe(e.id);
    void storage;
  });
});
