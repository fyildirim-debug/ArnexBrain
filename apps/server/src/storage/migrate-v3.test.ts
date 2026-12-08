import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { FileStore } from '../store/file.js';
import { W, type StoredRow } from '../store/rows.js';
import { V3, V3_TABLES } from '../store/schema.js';
import type { SecretRow, Store } from '../store/types.js';
import { MemoryService, SOURCES, type MemoryEntry } from '../memory/service.js';
import { MemoryAiControl } from '../memory/control.js';
import { VaultService } from '../vault/service.js';
import { KnowledgeService } from '../knowledge/service.js';
import { StorageV3, attachStorage } from './v3.js';
import { Migrator, MIGRATE_JOB } from './migrate-v3.js';
import { runIntegrity } from './integrity.js';
import { decodeBackup, encodeBackup, exportStore, restoreBackup } from '../backup.js';
import { unpackJson } from '../store/rows.js';
import { decrypt } from '../crypto.js';
import { gunzipSync } from 'node:zlib';
import { rmTemp } from '../test/tmp.js';

/**
 * Migration v3 round trip: the legacy world is built with the HEAD code paths (v3 off); dry run, apply,
 * integrity, re-running, resuming after an interruption, live writes, read equivalence, rollback
 * compatibility and restore from a backup are checked. The file store and fake Appwrite give the same result.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-migrate-'));
const savedEnv = process.env.ARNEX_STORAGE_V3_TEST;
beforeAll(() => { delete process.env.ARNEX_STORAGE_V3_TEST; });
afterAll(() => {
  if (savedEnv !== undefined) process.env.ARNEX_STORAGE_V3_TEST = savedEnv;
  rmTemp(dir);
});

const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
const LONG = (i: number) => `acme-app-production-environment-server-address-${String(i).padStart(2, '0')}`;
const QUERIES = ['server ip address', 'acme production server', 'where was the head office before', 'dokploy panel'];

/** Legacy world: only the HEAD code paths (storage: null) */
async function legacyWorld(store: Store) {
  const memory = new MemoryService(store, { vectorPath: null, storage: null });
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-key' } });
  const knowledge = new KnowledgeService(store, memory);
  const control = new MemoryAiControl(store, memory, vault);
  // 1) A fact with 35 revisions (the history blob is cut at 30)
  const ip = (await memory.save({ key: 'server-ip', text: 'Server IP address 10.0.0.1.', category: 'infrastructure', project: 'Infrastructure' })).entry;
  for (let i = 2; i <= 35; i++) await memory.save({ key: 'server-ip', text: `Server IP address 10.0.0.${i}.`, category: 'infrastructure', project: 'Infrastructure' });
  // 2) 10 keys longer than 36 characters; one is renamed (the old key stays in history)
  const long: MemoryEntry[] = [];
  for (let i = 0; i < 10; i++) long.push((await memory.save({ key: LONG(i), text: `Acme production server ${i} runs on myserver.`, project: 'Acme' })).entry);
  await memory.update(long[0]!.id, { key: 'acme-production-server' });
  // 3) Links: relation, typed relation, Vault and document; a memory: tag on the document side; a dangling tag
  const app = (await memory.save({ key: 'dokploy-panel', text: 'The Dokploy panel runs at deploy.example.com.', project: 'Dokploy' })).entry;
  await memory.update(app.id, { tags: ['related:server-ip', 'rel:depends_on:server-ip', 'vault:vault-1', 'doc:dokploy-notes', 'related:no-such-key'] }, SOURCES.link);
  await memory.update(ip.id, { tags: ['related:dokploy-panel'] }, SOURCES.link);
  await knowledge.create({ slug: 'dokploy-notes', title: 'Dokploy notes', kind: 'note', body: 'Panel notes.', tags: ['memory:dokploy-panel', 'memory:acme-production-server'] });
  // 4) Merge (AI flow: backup blob + merged-into)
  // (same steps as connect() in ai.ts: first the backup, then the target and source are updated)
  const one = (await memory.save({ key: 'office-one', text: 'The Alpha panel is the responsibility of the Berlin team.', project: 'Alpha' })).entry;
  const two = (await memory.save({ key: 'office-two', text: 'The Berlin team takes over Alpha management.', project: 'Alpha' })).entry;
  await memory.backupMerge([one, two]);
  await memory.update(one.id, { text: 'The Berlin team manages the Alpha panel.' }, SOURCES.merge);
  await memory.update(two.id, { tags: ['merged-into:office-one'] }, SOURCES.merge);
  expect((await memory.get('office-two')).tags).toContain('merged-into:office-one');
  expect(await store.listSecrets('memory-merge-backup')).toHaveLength(2);
  void control;
  void chat;
  // 5) A fact replaced by a new one (superseded-by + valid-until)
  const oldOffice = (await memory.save({ key: 'head-office', text: 'The head office is in Berlin.', project: 'Office' })).entry;
  const newOffice = (await memory.save({ key: 'new-head-office', text: 'Izmir is the new management address.', project: 'Office' })).entry;
  await memory.retire(oldOffice, newOffice, 'The head office address changed.');
  // 6) Trash: from the panel, with an AI replacement; the trashed id also has a head (written back by hand)
  const t1 = (await memory.save({ key: 'temporary-note', text: 'Temporary meeting note for Tuesday.' })).entry;
  await memory.remove(t1.id, { by: 'panel', reason: 'removed by hand' });
  const t2 = (await memory.save({ key: 'old-version', text: 'ArnexBrain version 0.1.0.' })).entry;
  await memory.remove(t2.id, { by: 'ai-supersede', replacementKey: 'server-ip', reason: 'newer information' });
  const t3 = (await memory.save({ key: 'rewritten', text: 'A fact that was trashed and written back by hand.' })).entry;
  await memory.remove(t3.id, { by: 'mcp' });
  await store.putMemory({ ...t3, tags: JSON.stringify(t3.tags) });
  memory.invalidate();
  // 7) Themes and areas (with their stale ones)
  const at = '2026-09-01T00:00:00.000Z';
  await memory.saveTheme({ id: 't-old', name: 'Old theme', summary: 'Old summary.', members: ['server-ip', 'dokploy-panel', 'acme-production-server'], conflicts: [], updatedAt: at });
  await memory.saveTheme({ id: 't-new', name: 'Infrastructure', summary: 'Server and panel.', members: ['server-ip', 'dokploy-panel', 'acme-production-server', 'new-head-office'], conflicts: [{ a: 'server-ip', b: 'dokploy-panel', reason: 'trial' }], updatedAt: at }, ['t-old']);
  await memory.saveTheme({ id: 't-other', name: 'Acme', summary: 'Acme servers.', members: [LONG(1), LONG(2), LONG(3), 'deleted-member'], conflicts: [], updatedAt: at });
  await memory.saveArea({ id: 'a-old', name: 'Old area', summary: 'Old.', members: ['server-ip', 'dokploy-panel'], updatedAt: at });
  await memory.saveArea({ id: 'a-new', name: 'New area', summary: 'New.', members: ['server-ip', 'dokploy-panel', 'new-head-office'], updatedAt: at }, ['a-old']);
  // 8) Activity journal: pending + dead letter
  for (let i = 0; i < 6; i++) await control.journal.add({ at: new Date(Date.parse('2026-09-20T10:00:00Z') + i * 1000).toISOString(), skill: 'dokploy', tool: 'deploy', ok: i % 2 === 0, args: `{"n":${i}}`, result: `result ${i}`, client: 'Claude Desktop' });
  // The two oldest events fail three times with a content error → dead letter; four wait
  for (let n = 0; n < 3; n++) await control.journal.fail(await control.journal.take(2), 'bad reply');
  await control.journal.save();
  // 9) Brain events
  for (let i = 0; i < 3; i++) await control.record('test', i !== 1, 'glm-5.3-flash', { message: `event ${i}` });
  // 10) Hand-made edge cases: an unreadable blob, an id in the old format
  await store.putSecret('memory-history', 'broken-record', 'v1.corrupt.data.xx');
  const legacyId = { id: 'Legacy_Id-1', key: 'legacy-id', text: 'A fact with a legacy-format id.', category: 'fact', project: null, tags: '[]', pinned: false, source: 'seed', revision: 1, createdAt: at, updatedAt: at };
  await store.putMemory(legacyId);
  memory.invalidate();
  return { memory, control, knowledge };
}

/** Snapshot for read equivalence */
async function capture(memory: MemoryService, control: MemoryAiControl, skipIds: Set<string>) {
  const all = await memory.all(true);
  const history: Record<string, unknown> = {};
  for (const e of all) {
    if (skipIds.has(e.id)) continue;
    const h = await memory.history(e.id);
    if (h.length) history[e.id] = h;
  }
  const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
  const stale = await memory.staleSummaries();
  return {
    all: [...all].sort((a, b) => a.id.localeCompare(b.id)),
    history,
    deleted: (await memory.deleted()).filter((d) => !skipIds.has(d.entry.id)),
    themes: byId(await memory.themes()),
    areas: byId(await memory.storedAreas()),
    stale: { themes: byId(stale.themes), areas: byId(stale.areas) },
    events: await control.history(),
    dead: (await control.journal.dead()).flatMap((d) => d.events.map(({ id: _id, ...e }) => ({ ...e, reason: d.reason }))).sort((a, b) => a.at.localeCompare(b.at)),
    graph: await memory.graph(),
    bundles: await Promise.all(QUERIES.map(async (q) => {
      const b = await memory.contextBundle(q, 8000, { track: false });
      return { q, keys: b.entries.map((e) => e.key), related: b.related.map((e) => e.key), text: b.compiledText, fingerprint: b.fingerprint };
    })),
  };
}

const secretsOf = async (store: Store): Promise<SecretRow[]> => (await store.listSecrets()).sort((a, b) => `${a.skill}/${a.key}`.localeCompare(`${b.skill}/${b.key}`));
async function tableRows(store: Store, table: string): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  await store.rows.scan(table, { limit: 100 }, (p) => { out.push(...p); }).catch(() => undefined);
  return out;
}
async function counts(store: Store): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of V3_TABLES) out[t.id] = (await tableRows(store, t.id)).length;
  return out;
}

const kinds: Array<[string, () => Promise<Store>]> = [
  ['FileStore', async () => {
    const s = new FileStore(path.join(dir, `m-${Math.random().toString(36).slice(2)}.json`));
    await s.init();
    return s;
  }],
  ['AppwriteStore (fake REST)', async () => fakeAppwrite().store()],
];

describe.each(kinds)('migration v3 round trip: %s', (_name, make) => {
  it('dry run is read-only and stable; apply writes the plan, verifies, integrity is clean; the second run adds nothing; reads are equivalent; the legacy path reads the same', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = await make();
    const { memory: legacy, control: legacyControl } = await legacyWorld(store);
    const trashHeadId = (await legacy.all(true)).find((e) => e.key === 'rewritten')!.id;
    const skip = new Set([trashHeadId]);
    const before = await capture(legacy, legacyControl, skip);
    const secretsBefore = await secretsOf(store);
    expect(before.all.length).toBe(18);
    expect(Object.keys(before.history).length).toBeGreaterThan(15);
    expect((before.history[before.all.find((e) => e.key === 'server-ip')!.id] as unknown[]).length).toBe(30);

    // ---- activation and dry run (a)
    const logs: string[] = [];
    const storage = attachStorage(store, new StorageV3(store, { log: (l) => logs.push(l) }));
    expect(await storage.activate()).toBe(true);
    const m = storage.migrator();
    const beforeDry = await counts(store);
    const r1 = await m.dryRun();
    const r2 = await m.dryRun();
    expect(r1.state).toBe('planned');
    expect(r1.hashes.source).toBe(r2.hashes.source);
    expect(r1.reportHash).toBe(r2.reportHash);
    expect(r1.hashes).toEqual(r2.hashes);
    const afterDry = await counts(store);
    expect(afterDry).toEqual({ ...beforeDry, episodes: beforeDry.episodes! + 2, jobs: beforeDry.jobs! + 1 });
    expect(await secretsOf(store)).toEqual(secretsBefore);
    expect(logs.find((l) => l.startsWith('[storage] migration v3 dry run:'))).toMatch(/memories 18 · plan \+\d+ versions\/\+\d+ aliases\/\+\d+ edges\/\+5 summaries\/\+9 evidence\/18 heads · 0 blocking, \d+ warnings · report [0-9a-f]{12}$/);
    const codes = r1.issues.map((i) => `${i.level}:${i.code}`);
    expect(codes).toEqual(expect.arrayContaining(['warn:undecodable', 'warn:dangling-tag', 'info:trash-id-has-head', 'info:member-unresolved']));
    expect(r1.counts.sources).toMatchObject({ memories: 18, trash: 3, themes: 3, areas: 2, journalPending: 4, journalDead: 2, aiHistory: expect.any(Number) });
    expect(r1.counts.plan.heads).toBe(18);
    expect(r1.counts.different).toEqual({ versions: 0, aliases: 0, edges: 0, summaries: 0, 'summary-edges': 0, episodes: 0 });
    const report = await storage.episodes.list([W.eq('kind', 'migration-report')], { limit: 5 });
    expect(report).toHaveLength(2);

    // ---- apply (b)
    const applied = await m.apply();
    expect(applied.state).toBe('applied');
    expect(applied.verify).toMatchObject({ equal: true, missing: 0, mismatched: 0, collided: 0 });
    expect(applied.integrity).toEqual({ headMismatch: 0, chainBroken: 0, edgeDiff: 0, aliasDiff: 0, orphanVersions: 0 });
    const created = applied.counts as Record<string, { created: number; existed: number; collided: number }>;
    for (const phase of ['versions', 'aliases', 'edges', 'summaries', 'summary-edges', 'episodes']) {
      expect(created[phase]!.created, phase).toBe(r1.counts.new[phase]);
      expect(created[phase]!.collided, phase).toBe(0);
    }
    expect((applied.counts as Record<string, { linked: number }>).heads.linked).toBe(18);
    expect(await secretsOf(store)).toEqual(secretsBefore);
    expect(logs.some((l) => /^\[storage\] migration v3 applied \(\d+ s\): .* · verification: hash equal, missing 0$/.test(l))).toBe(true);
    expect(logs.find((l) => l.startsWith('[storage] integrity:'))).toMatch(/head mismatch 0 · writers 1 chain broken 0 · edge diff 0 · alias diff 0 · orphan versions 0 · dead jobs 0$/);
    const integrity = await runIntegrity(storage, { log: () => undefined });
    expect(integrity).toMatchObject({ headMismatch: 0, chainBroken: 0, hashMismatch: 0, bodyBad: 0, edgeDiff: 0, aliasDiff: 0, orphanVersions: 0, snapshotBad: 0 });
    for (const h of await store.listMemories()) expect(h.versionId, h.key).toBeTruthy();

    // ---- the second run adds nothing (c)
    const afterApply = await counts(store);
    const again = await m.apply();
    for (const phase of ['versions', 'aliases', 'edges', 'summaries', 'summary-edges', 'episodes']) expect((again.counts as Record<string, { created: number }>)[phase]!.created, phase).toBe(0);
    expect(again.verify).toMatchObject({ equal: true, missing: 0 });
    expect(await counts(store)).toEqual(afterApply);

    // ---- read equivalence (e): v3 readers, legacy blob merging off
    expect(storage.legacyMerge).toBe(false);
    const v3memory = new MemoryService(store, { vectorPath: null, storage });
    const v3control = new MemoryAiControl(store, v3memory, new VaultService(store));
    const after = await capture(v3memory, v3control, skip);
    expect(after.all).toEqual(before.all);
    // History is the same for every fact that has one; those with empty history on the legacy path (blob never written) show the baseline version in v3
    expect(Object.fromEntries(Object.keys(before.history).map((id) => [id, after.history[id]]))).toEqual(before.history);
    for (const [id, h] of Object.entries(after.history)) if (!(id in before.history)) expect((h as Array<{ reason: string }>).map((x) => x.reason), id).toEqual(['baseline']);
    expect(after.deleted).toEqual(before.deleted);
    expect(after.themes).toEqual(before.themes);
    expect(after.areas).toEqual(before.areas);
    expect(after.stale).toEqual(before.stale);
    expect(after.events).toEqual(before.events);
    expect(after.dead).toEqual(before.dead);
    expect(after.graph).toEqual(before.graph);
    expect(after.bundles).toEqual(before.bundles);
    // Documented improvements: an old key and a key of 36+ characters resolve through an alias
    expect((await v3memory.get(LONG(0))).key).toBe('acme-production-server');
    expect((await v3memory.get('Legacy_Id-1')).key).toBe('legacy-id');
    // Pending journal events in the v3 queue
    expect((await v3control.journal.stats()).pending).toBe(4);

    // ---- rollback compatibility: the legacy code path reads the same records
    const rollback = new MemoryService(store, { vectorPath: null, storage: null });
    expect([...(await rollback.all(true))].sort((a, b) => a.id.localeCompare(b.id))).toEqual(before.all);
    expect(await rollback.deleted()).toEqual(await legacy.deleted());
    expect(await rollback.history(before.all.find((e) => e.key === 'server-ip')!.id)).toEqual(before.history[before.all.find((e) => e.key === 'server-ip')!.id]);
    vi.restoreAllMocks();
  });
});

describe('migration v3 (file store): resuming after interruption, live writes, backup', () => {
  async function world(name: string) {
    const file = path.join(dir, `${name}.json`);
    const store = new FileStore(file);
    await store.init();
    await legacyWorld(store);
    return { store, file };
  }
  const idSet = async (store: Store) => {
    const out: Record<string, string[]> = {};
    for (const t of V3_TABLES) {
      const rows = await tableRows(store, t.id);
      // Live (per-process) rows are not part of the comparison: writer start, report, job rows
      out[t.id] = rows.filter((r) => !(t.id === V3.jobs) && !(t.id === V3.episodes && r.writerId !== 'legacy')).map((r) => `${r.$id}:${String(r.snapshotHash ?? r.contentHash ?? r.hash ?? r.pairHash ?? '')}`).sort();
    }
    return out;
  };

  it('an interrupted apply resumes from its phase in a new process; the result equals a single-pass apply (d)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { file } = await world('interruption');
    fs.copyFileSync(file, path.join(dir, 'interruption-single.json'));
    // Single-pass apply (copy)
    const single = new FileStore(path.join(dir, 'interruption-single.json'));
    await single.init();
    const s1 = new StorageV3(single, { quiet: true });
    await s1.activate();
    await s1.migrator().dryRun();
    await s1.migrator().apply();
    // Interrupted apply: an error after the first batch of the edge phase
    const interrupted = new FileStore(file);
    await interrupted.init();
    const s2 = new StorageV3(interrupted, { quiet: true });
    await s2.activate();
    await s2.migrator().dryRun();
    const broken = new Migrator(s2, { log: () => undefined, afterBatch: (phase) => { if (phase === 'edges') throw new Error('connection lost'); } });
    await expect(broken.apply()).rejects.toThrow('connection lost');
    const mid = unpackJson<{ state: string; phase: string }>((await interrupted.rows.get(V3.jobs, MIGRATE_JOB))!.payload, { state: '', phase: '' });
    expect(mid).toMatchObject({ state: 'applying', phase: 'edges' });
    // New process (new writer): when the lease of the previous process (90 s) ends it continues at boot without waiting for the gate
    const restarted = new FileStore(file);
    await restarted.init();
    const s3 = new StorageV3(restarted, { log: () => undefined });
    const later = Date.now() + 120_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await s3.boot({ backupOk: true });
    const done = unpackJson<{ state: string; verify: unknown }>((await restarted.rows.get(V3.jobs, MIGRATE_JOB))!.payload, { state: '', verify: null });
    expect(done).toMatchObject({ state: 'applied', verify: { equal: true, missing: 0 } });
    expect(await idSet(restarted)).toEqual(await idSet(single));
    vi.restoreAllMocks();
  });

  it('a live write during apply is not overwritten; integrity shows zero difference (f); the backup contains the tables and returns to an empty store as is (g)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store } = await world('live');
    const v1 = await exportStore(store);
    expect(v1.tables).toBeUndefined();
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    await storage.activate();
    const live = new MemoryService(store, { vectorPath: null, storage });
    await storage.migrator().dryRun();
    let wrote = false;
    const m = new Migrator(storage, {
      log: () => undefined,
      afterBatch: async (phase) => {
        if (phase !== 'aliases' || wrote) return;
        wrote = true;
        await live.update('dokploy-panel', { text: 'The Dokploy panel was updated during the migration.' }, 'panel');
      },
    });
    const done = await m.apply();
    expect(wrote).toBe(true);
    expect(done.verify).toMatchObject({ equal: true, missing: 0 });
    expect((await live.get('dokploy-panel')).text).toBe('The Dokploy panel was updated during the migration.');
    const head = (await store.getMemory((await live.get('dokploy-panel')).id))!;
    const versions = await storage.versions.forFact(head.id);
    // Live write: the head is chained to the version with the same old content (written by the migration), with the update version on top
    const top = versions.find((v) => v.$id === head.versionId)!;
    expect(top).toMatchObject({ op: 'update', origin: 'live' });
    expect(versions.find((v) => v.$id === top.prevVersionId)?.op).toMatch(/^(legacy-history|baseline)$/);
    const integrity = await runIntegrity(storage, { log: () => undefined });
    expect(integrity).toMatchObject({ headMismatch: 0, chainBroken: 0, edgeDiff: 0, aliasDiff: 0, orphanVersions: 0 });
    expect((await live.history('dokploy-panel')).at(-1)!.entry.text).toBe('The Dokploy panel was updated during the migration.');

    // Backup: tables and head pointers; restoring into an empty store gives the same
    const data = await exportStore(store);
    expect(Object.keys(data.tables ?? {}).sort()).toEqual(V3_TABLES.map((t) => t.id).sort());
    expect(Object.keys(data.memoryHeads ?? {})).toHaveLength(18);
    expect(decodeBackup(encodeBackup(data)).version).toBe(1);
    const target = new FileStore(path.join(dir, 'live-target.json'));
    await target.init();
    const report = await restoreBackup(target, decodeBackup(encodeBackup(data)));
    expect(report.heads).toEqual({ restored: 18, skipped: 0 });
    for (const t of V3_TABLES) expect((await tableRows(target, t.id)).map((r) => r.$id).sort(), t.id).toEqual((await tableRows(store, t.id)).map((r) => r.$id).sort());
    const strip = (rows: Array<Record<string, unknown>>) => rows.map(({ stamp: _s, ...r }) => r).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(strip(await target.listMemories() as unknown as Array<Record<string, unknown>>)).toEqual(strip(await store.listMemories() as unknown as Array<Record<string, unknown>>));
    // The restored store is consistent on its own: integrity is clean
    const ts = new StorageV3(target, { quiet: true });
    await ts.activate();
    expect(await runIntegrity(ts, { log: () => undefined })).toMatchObject({ headMismatch: 0, chainBroken: 0, edgeDiff: 0, aliasDiff: 0, orphanVersions: 0 });
    // An old (pre-v3) backup is also restored into an empty store
    const old = new FileStore(path.join(dir, 'live-v1.json'));
    await old.init();
    const r1 = await restoreBackup(old, v1);
    expect(r1.memories.restored).toBe(18);
    expect(r1.tables).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('a trash record permanently deleted before the migration does not come back with its text through the migration; the text is also deleted from the legacy blobs, other blobs are left untouched', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store } = await world('permanent-delete');
    const secrets = await secretsOf(store);
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    await storage.activate();
    const v3 = new MemoryService(store, { vectorPath: null, storage });
    const target = (await v3.deleted()).find((d) => d.entry.key === 'temporary-note')!;
    expect(target).toBeDefined();
    const id = target.entry.id;
    await v3.purgeDeleted(id);
    expect((await v3.deleted()).map((d) => d.entry.key)).not.toContain('temporary-note');
    // Even before the migration is applied, history does not show text from the legacy blob
    expect(JSON.stringify(await v3.history(id))).not.toContain('Temporary meeting');
    // Legacy blobs: the trash blob was deleted, in the history blob the text was replaced with the marker (structure kept)
    expect(await store.getSecret('memory-ai-trash', id)).toBeNull();
    const { PURGED_TEXT, VersionRepo } = await import('./versions.js');
    const rollback = new MemoryService(store, { vectorPath: null, storage: null });
    const legacyHistory = await store.getSecret('memory-history', id);
    const revisions = JSON.parse(gunzipSync(Buffer.from(decrypt(legacyHistory!.value).slice(5), 'base64')).toString()) as Array<{ entry: { key: string; text: string } }>;
    expect(revisions.length).toBeGreaterThan(0);
    expect(revisions.every((r) => r.entry.key === 'temporary-note' && r.entry.text === PURGED_TEXT)).toBe(true);
    expect((await rollback.deleted()).map((d) => d.entry.key)).not.toContain('temporary-note');
    await storage.migrator().dryRun();
    await storage.migrator().apply();
    const rows = await storage.versions.forFact(id);
    expect(rows.some((r) => r.op === 'purge')).toBe(true);
    for (const r of rows.filter((x) => x.op !== 'purge')) expect(VersionRepo.decode(r)!.text).toBe(PURGED_TEXT);
    expect((await v3.deleted()).map((d) => d.entry.key)).not.toContain('temporary-note');
    expect(await runIntegrity(storage, { log: () => undefined })).toMatchObject({ orphanVersions: 0, snapshotBad: 0 });
    // Blobs other than the deleted fact's stay as they are
    const others = (list: SecretRow[]) => list.filter((r) => !(r.key === id || r.key.startsWith(`${id}-`)));
    expect(others(await secretsOf(store))).toEqual(others(secrets));
    vi.restoreAllMocks();
  });

  it('gate: not applied on the same boot; applied on a later boot (if the backup succeeded and there is no hold)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { file } = await world('gate');
    const logs: string[] = [];
    const openBoot = async (backupOk: boolean) => {
      const store = new FileStore(file);
      await store.init();
      const s = new StorageV3(store, { log: (l) => logs.push(l) });
      await s.boot({ backupOk });
      const st = unpackJson<{ state: string }>((await store.rows.get(V3.jobs, MIGRATE_JOB))!.payload, { state: '' }).state;
      await s.shutdown(100);
      return st;
    };
    expect(await openBoot(true)).toBe('planned');
    expect(logs.filter((l) => l.startsWith('[storage]') || l.startsWith('[memory-ai]')).map((l) => l.replace(/\(.*$/, '').replace(/:.*$/, '').replace(/ [0-9a-f]{12}$/, '').trim())).toEqual([
      '[storage] schema v3 ready', '[storage] v3 active · writer', '[memory-ai] brain lock acquired', '[storage] migration v3 dry run', '[storage] migration v3 waiting',
    ]);
    expect(logs.at(-1)).toBe('[storage] migration v3 waiting (next boot or after 12 hours)');
    // Not applied on a boot whose backup could not be taken
    logs.length = 0;
    expect(await openBoot(false)).toBe('planned');
    expect(logs.at(-1)).toBe('[storage] migration v3 waiting (the backup of this boot could not be taken)');
    // Hold from the panel
    {
      const store = new FileStore(file);
      await store.init();
      const s = new StorageV3(store, { quiet: true });
      await s.saveSettings({ hold: true });
    }
    logs.length = 0;
    expect(await openBoot(true)).toBe('planned');
    expect(logs.at(-1)).toBe('[storage] migration v3 waiting (held from the panel)');
    {
      const store = new FileStore(file);
      await store.init();
      await new StorageV3(store, { quiet: true }).saveSettings({ hold: false });
    }
    logs.length = 0;
    expect(await openBoot(true)).toBe('applied');
    expect(logs.some((l) => l.startsWith('[storage] migration v3 applying: phase versions'))).toBe(true);
    expect(logs.some((l) => l.startsWith('[storage] migration v3 applied'))).toBe(true);
    // An applied migration is not retried on the next boot
    logs.length = 0;
    expect(await openBoot(true)).toBe('applied');
    expect(logs.some((l) => l.includes('migration v3 dry run'))).toBe(false);
    vi.restoreAllMocks();
  });
});
