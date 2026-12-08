import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FileStore } from '../store/file.js';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { AppwriteStore } from '../store/appwrite.js';
import { W, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { Store } from '../store/types.js';
import { bodyMac, decrypt, encrypt } from '../crypto.js';
import { canonicalFact, factHash } from '../store/heads.js';
import { MemoryService } from '../memory/service.js';
import { MemoryAiControl } from '../memory/control.js';
import { OperationJournal } from '../memory/journal.js';
import { VaultService } from '../vault/service.js';
import { StorageV3, attachStorage } from './v3.js';
import { CHECK_JOB, MIGRATE_JOB, MigrationConflict, Migrator, type MigrationPayload } from './migrate-v3.js';
import { PURGED_TEXT, VersionRepo } from './versions.js';
import { ChainCheck, runIntegrity } from './integrity.js';
import { episodeHash } from './episodes.js';
import { AppendQueue, QueueDropped } from './queue.js';
import { BrainLock, LEASE_MS } from './jobs.js';
import { INGEST_LEASE_MS, INGEST_MAX_ATTEMPTS, claimIngest, deadIngest, discardIngest, enqueueIngest, nextIngest, releaseIngest, retryIngest } from './ingest.js';
import { rmTemp } from '../test/tmp.js';

/**
 * Permanent regression tests: what is written on the legacy path after the migration (boot window,
 * rollback, legacy path from the panel), real permanent deletion, a bad memory_process entry not
 * clogging the queue, integrity/backup scaling, the evidence buffer byte limit, dry-run/verification states,
 * the lease check of the brain lock, no raw input in evidence fields and schema setup timeout.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-robustness-'));
const savedEnv = process.env.ARNEX_STORAGE_V3_TEST;
beforeAll(() => { delete process.env.ARNEX_STORAGE_V3_TEST; });
afterAll(() => {
  if (savedEnv !== undefined) process.env.ARNEX_STORAGE_V3_TEST = savedEnv;
  rmTemp(dir);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fileStore(name: string): Promise<FileStore> {
  const store = new FileStore(path.join(dir, `${name}-${Math.random().toString(36).slice(2)}.json`));
  await store.init();
  return store;
}
const payloadOf = async (store: Store): Promise<MigrationPayload | null> => {
  const row = await store.rows.get(V3.jobs, MIGRATE_JOB).catch(() => null);
  return row ? JSON.parse(String(row.payload)).d as MigrationPayload : null;
};
const decodeHistory = (value: string) => JSON.parse(gunzipSync(Buffer.from(decrypt(value).slice(5), 'base64')).toString()) as Array<{ entry: { key: string; text: string } }>;
const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

/** A world with v3 set up and the migration applied (the previous process) */
async function appliedWorld(name: string) {
  const store = await fileStore(name);
  const s1 = attachStorage(store, new StorageV3(store, { quiet: true }));
  expect(await s1.boot({ backupOk: true })).toBe(true);
  await s1.migrator().apply();
  expect((await payloadOf(store))?.state).toBe('applied');
  const m1 = new MemoryService(store, { vectorPath: null, storage: s1 });
  const x = (await m1.save({ key: 'to-delete-x', text: 'Fact X.' })).entry;
  const y = (await m1.save({ key: 'to-update-y', text: 'Y first version.' })).entry;
  await s1.shutdown(100);
  return { store, x, y };
}

describe('what is written on the legacy path after the migration is not orphaned', () => {
  it('boot window: if v3 is set up, writes wait for activation and do not fall to the legacy blob', async () => {
    const { store, x, y } = await appliedWorld('window');
    // New process: storage attached, boot backup running (boot not called yet)
    const s2 = attachStorage(store, new StorageV3(store, { quiet: true }));
    s2.expectBoot();
    const m2 = new MemoryService(store, { vectorPath: null });
    let removed = false;
    const remove = m2.remove(x.id, { by: 'mcp' }).then((e) => { removed = true; return e; });
    const update = m2.update(y.id, { text: 'Y updated in the boot window.' }, 'mcp');
    await new Promise((r) => setTimeout(r, 50));
    expect(removed).toBe(false);
    expect(await store.getSecret('memory-ai-trash', x.id)).toBeNull();
    // The boot backup finishes: v3 activates, pending writes continue on the v3 path
    expect(await s2.boot({ backupOk: true })).toBe(true);
    await remove;
    await update;
    await m2.update(y.id, { text: 'Y third version.' }, 'mcp');
    expect(await store.getSecret('memory-ai-trash', x.id)).toBeNull();
    expect(await store.getSecret('memory-history', y.id)).toBeNull();
    expect(s2.legacyMerge).toBe(false);
    const m3 = new MemoryService(store, { vectorPath: null, storage: s2 });
    expect((await m3.deleted()).map((d) => d.entry.key)).toEqual(['to-delete-x']);
    expect((await m3.history(y.id)).map((h) => h.entry.text)).toEqual(['Y first version.', 'Y updated in the boot window.', 'Y third version.']);
    expect((await m3.restoreDeleted(x.id)).key).toBe('to-delete-x');
    await s2.shutdown(100);
  });

  it('boot window timeout: the write goes through the legacy path and is logged loudly; at boot the fingerprint has changed, the missing rows are imported', async () => {
    const { store, x, y } = await appliedWorld('window-timeout');
    const logs: string[] = [];
    const s2 = attachStorage(store, new StorageV3(store, { log: (l) => logs.push(l), bootWaitMs: 30 }));
    s2.expectBoot();
    const m2 = new MemoryService(store, { vectorPath: null });
    await m2.remove(x.id, { by: 'mcp' });
    await m2.update(y.id, { text: 'Y updated on the legacy path.' }, 'mcp');
    // Time ran out: legacy path (blobs written), warning once
    expect(await store.getSecret('memory-ai-trash', x.id)).not.toBeNull();
    expect(logs.filter((l) => l.includes('v3 boot did not finish within 30 s') || l.includes('v3 boot did not finish within 0 s'))).toHaveLength(1);
    expect(await s2.boot({ backupOk: true })).toBe(true);
    expect(logs.some((l) => l.startsWith('[storage] !!! migration v3 data written on the legacy path after apply'))).toBe(true);
    const after = await payloadOf(store);
    expect(after).toMatchObject({ state: 'applied', verify: { equal: true, missing: 0 } });
    expect(s2.legacyMerge).toBe(false);
    const m3 = new MemoryService(store, { vectorPath: null, storage: s2 });
    expect((await m3.deleted()).map((d) => d.entry.key)).toEqual(['to-delete-x']);
    // The version written on the legacy path was linked to the v3 chain: the first version written in v3 does not drop out of history, no orphan versions
    expect((await m3.history(y.id)).map((h) => h.entry.text)).toEqual(['Y first version.', 'Y updated on the legacy path.']);
    expect(await runIntegrity(s2, { log: () => undefined })).toMatchObject({ headMismatch: 0, orphanVersions: 0, aliasDiff: 0, edgeDiff: 0 });
    expect((await m3.restoreDeleted('to-delete-x')).key).toBe('to-delete-x');
    // Fingerprint refreshed: the next boot does not import again
    logs.length = 0;
    const s3 = new StorageV3(store, { log: (l) => logs.push(l) });
    await s3.boot({ backupOk: true });
    expect(logs.some((l) => l.includes('migration v3 dry run'))).toBe(false);
    await s2.shutdown(100);
    await s3.shutdown(100);
  });

  it('rollback / ARNEX_STORAGE_V3=off: trash, history, journal and brain events written by old code after an applied migration are imported at the next boot', async () => {
    const store = await fileStore('rollback');
    const legacy = new MemoryService(store, { vectorPath: null, storage: null });
    await legacy.save({ key: 'old-fact', text: 'Old fact text.' });
    await legacy.save({ key: 'second-fact', text: 'Second fact text.' });
    const s1 = new StorageV3(store, { quiet: true });
    expect(await s1.activate()).toBe(true);
    await s1.migrator().dryRun();
    expect((await s1.migrator().apply()).state).toBe('applied');
    await s1.shutdown(100);
    // Rollback window: the old image (code that does not know v3) trashes, updates, writes to the journal and brain events
    const old = new MemoryService(store, { vectorPath: null, storage: null });
    await old.remove('second-fact', { by: 'panel' });
    await old.update('old-fact', { text: 'Old fact text (updated during rollback).' }, 'panel');
    const oldControl = new MemoryAiControl(store, old, new VaultService(store));
    await oldControl.journal.add({ at: new Date().toISOString(), skill: 'dokploy', tool: 'deploy', ok: true, args: '{"app":"x"}', result: 'done', client: 'old-image' });
    await oldControl.journal.save();
    await oldControl.record('test', true, null, { message: 'old image event' });
    // Forward again: new boot
    const logs: string[] = [];
    const s2 = new StorageV3(store, { log: (l) => logs.push(l) });
    expect(await s2.boot({ backupOk: true })).toBe(true);
    expect(logs.some((l) => l.includes('data written on the legacy path'))).toBe(true);
    expect(await payloadOf(store)).toMatchObject({ state: 'applied' });
    expect(s2.legacyMerge).toBe(false);
    const v3 = new MemoryService(store, { vectorPath: null, storage: s2 });
    expect((await v3.deleted()).map((t) => t.entry.key)).toEqual(['second-fact']);
    expect((await v3.history('old-fact')).map((h) => h.entry.text)).toContain('Old fact text (updated during rollback).');
    const control = new MemoryAiControl(store, v3, new VaultService(store));
    expect((await control.journal.stats()).pending).toBe(1);
    expect((await control.history()).some((e) => JSON.stringify(e.detail).includes('old image event'))).toBe(true);
    expect(await runIntegrity(s2, { log: () => undefined })).toMatchObject({ headMismatch: 0, orphanVersions: 0, aliasDiff: 0, edgeDiff: 0 });
    expect((await v3.history('old-fact')).map((h) => h.entry.text)).toEqual(['Old fact text.', 'Old fact text (updated during rollback).']);
    expect((await v3.restoreDeleted('second-fact')).key).toBe('second-fact');
    // The daily job checks too: if old code writes again it is imported in the daily job
    await old.save({ key: 'third-fact', text: 'Third fact from the legacy path.' });
    await old.remove('third-fact', { by: 'panel' });
    await s2.daily();
    expect((await new MemoryService(store, { vectorPath: null, storage: s2 }).deleted()).map((t) => t.entry.key)).toContain('third-fact');
    await s2.shutdown(100);
  });

  it('returning to the legacy path while the migration is applying is 409; what was written on the legacy path is imported on returning to v3 (panel text is correct)', async () => {
    const store = await fileStore('mode-midway');
    const legacy = new MemoryService(store, { vectorPath: null, storage: null });
    await legacy.save({ key: 'a-fact', text: 'First fact.' });
    const b = (await legacy.save({ key: 'b-fact', text: 'Second fact (will be trashed on the legacy path).' })).entry;
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    await storage.migrator().dryRun();
    let rejected: unknown = null;
    const m = new Migrator(storage, {
      log: () => undefined,
      afterBatch: async (phase) => {
        if (phase === 'versions' && !rejected) rejected = await storage.setMode('legacy').then(() => 'accepted', (err: unknown) => err);
      },
    });
    const done = await m.apply();
    expect(rejected).toBeInstanceOf(MigrationConflict);
    expect((rejected as MigrationConflict).status).toBe(409);
    expect(done.state).toBe('applied');
    expect(storage.settings.mode).toBe('v3');
    expect(storage.active).toBe(true);
    // After applying, return to the legacy path and trash on the legacy path; it is imported on returning to v3
    await storage.setMode('legacy');
    expect((await payloadOf(store))?.state).toBe('stale');
    const lm = new MemoryService(store, { vectorPath: null, storage });
    await lm.remove(b.id, { by: 'panel' });
    await storage.setMode('v3');
    expect(await payloadOf(store)).toMatchObject({ state: 'applied' });
    expect(storage.legacyMerge).toBe(false);
    const mem = new MemoryService(store, { vectorPath: null, storage });
    expect((await mem.deleted()).map((d) => d.entry.key)).toEqual(['b-fact']);
    expect((await mem.restoreDeleted(b.id)).key).toBe('b-fact');
  });
});

describe('permanent delete is a real deletion', () => {
  it('in v3 permanent deletion also deletes from the legacy blobs; it does not appear in the trash on the legacy path and cannot be restored; it is gone after returning to v3 too', async () => {
    const store = await fileStore('permanent-delete');
    const legacy = new MemoryService(store, { vectorPath: null, storage: null });
    const e = (await legacy.save({ key: 'secret-fact', text: 'A very private fact text XYZ.' })).entry;
    await legacy.update(e.id, { text: 'A very private fact text XYZ, second version.' });
    // Merge backup (legacy AI merge)
    await legacy.backupMerge([await legacy.get(e.id)]);
    const other = (await legacy.save({ key: 'other-fact', text: 'Other fact.' })).entry;
    await legacy.backupMerge([other]);
    await legacy.remove(e.id);
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const memory = new MemoryService(store, { vectorPath: null, storage });
    expect((await memory.deleted()).map((d) => d.entry.text)).toEqual(['A very private fact text XYZ, second version.']);
    await memory.purgeDeleted(e.id);
    expect(await memory.deleted()).toEqual([]);
    // Legacy blobs: trash deleted; in history and the merge backup the text was replaced with the marker (structure kept)
    expect(await store.getSecret('memory-ai-trash', e.id)).toBeNull();
    const hist = decodeHistory((await store.getSecret('memory-history', e.id))!.value);
    expect(hist.length).toBe(2);
    expect(hist.every((h) => h.entry.key === 'secret-fact' && h.entry.text === PURGED_TEXT)).toBe(true);
    const backups = await store.listSecrets('memory-merge-backup');
    expect(backups).toHaveLength(2);
    for (const b of backups) {
      const entry = JSON.parse(decrypt(b.value)) as { id: string; text: string };
      expect(entry.text).toBe(entry.id === e.id ? PURGED_TEXT : 'Other fact.');
    }
    const secrets = JSON.stringify(await Promise.all((await store.listSecrets()).map(async (r) => { try { return decrypt(r.value); } catch { return ''; } })));
    expect(secrets).not.toContain('XYZ');
    // Back to the legacy path from the panel: not in the trash, cannot be restored
    await storage.setMode('legacy');
    const m2 = new MemoryService(store, { vectorPath: null, storage });
    expect(await m2.deleted()).toEqual([]);
    await expect(m2.restoreDeleted(e.id)).rejects.toThrow(/not found/i);
    // Even if the legacy blob is written back by hand (e.g. from an old backup) the v3 marker also applies on the legacy path
    await store.putSecret('memory-ai-trash', e.id, encrypt(JSON.stringify({ entry: { ...e, text: 'A very private fact text XYZ.' }, deletedAt: new Date(Date.now() - 60_000).toISOString(), replacementKey: '', reason: 'old' })));
    expect(await m2.deleted()).toEqual([]);
    await expect(m2.restoreDeleted(e.id)).rejects.toThrow(/not found/i);
    await store.deleteSecret('memory-ai-trash', e.id);
    // Back to v3: no fact, no text in history
    await storage.setMode('v3');
    const m3 = new MemoryService(store, { vectorPath: null, storage });
    await expect(m3.get('secret-fact')).rejects.toThrow();
    expect(JSON.stringify(await m3.history(e.id))).not.toContain('XYZ');
    await storage.migrator().dryRun();
    await storage.migrator().apply();
    for (const r of await storage.versions.forFact(e.id)) if (r.op !== 'purge') expect(VersionRepo.decode(r)!.text).toBe(PURGED_TEXT);
  });

  it('digest and version id are keyed; the digest of permanently deleted text stays in no version; permanent deletion while the migration is applying is 409', async () => {
    const store = await fileStore('oracle');
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const memory = new MemoryService(store, { vectorPath: null, storage });
    const e = (await memory.save({ key: 'oracle', text: 'Short number: 4721.' })).entry;
    // Not plain sha256: without the key the text cannot be guessed and verified against the digest/id
    expect(factHash(e)).not.toBe(createHash('sha256').update(canonicalFact(e)).digest('hex'));
    await memory.remove(e.id);
    const guess = factHash(e);
    expect((await storage.versions.forFact(e.id)).some((r) => r.snapshotHash === guess)).toBe(true);
    // Permanent deletion is rejected while the migration is applying
    await storage.rows.upsert(V3.jobs, MIGRATE_JOB, { kind: 'migration', dedupKey: MIGRATE_JOB, state: 'applying', payload: JSON.stringify({ v: 1, d: { state: 'applying' } }), updatedAt: new Date().toISOString() });
    await expect(memory.purgeDeleted(e.id)).rejects.toMatchObject({ status: 409 });
    await storage.rows.update(V3.jobs, MIGRATE_JOB, { state: 'planned', payload: JSON.stringify({ v: 1, d: { state: 'planned' } }) });
    await memory.purgeDeleted(e.id);
    const rows = await storage.versions.forFact(e.id);
    expect(rows.some((r) => r.snapshotHash === guess)).toBe(false);
    for (const r of rows.filter((x) => x.op !== 'purge')) expect(r.snapshotHash).toBe(factHash(VersionRepo.decode(r)!));
    expect(await runIntegrity(storage, { log: () => undefined })).toMatchObject({ snapshotBad: 0, orphanVersions: 0 });
  });

  it('permanent deletion while on the legacy path from the panel also deletes the text in the v3 versions', async () => {
    const store = await fileStore('legacy-path-delete');
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const v3 = new MemoryService(store, { vectorPath: null, storage });
    const e = (await v3.save({ key: 'delete-on-legacy-path', text: 'Private text QWE written in the v3 period.' })).entry;
    await storage.setMode('legacy');
    const lm = new MemoryService(store, { vectorPath: null, storage });
    await lm.remove(e.id, { by: 'panel' });
    await lm.purgeDeleted(e.id);
    expect(await store.getSecret('memory-ai-trash', e.id)).toBeNull();
    const rows = await storage.versions.forFact(e.id);
    expect(rows.some((r) => r.op === 'purge')).toBe(true);
    for (const r of rows.filter((x) => x.op !== 'purge')) expect(VersionRepo.decode(r)!.text).toBe(PURGED_TEXT);
  });
});

describe('a single bad memory_process entry does not clog the queue', () => {
  async function setup(name: string) {
    const store = await fileStore(name);
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const memory = new MemoryService(store, { vectorPath: null, storage });
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
    const control = new MemoryAiControl(store, memory, vault);
    const v = await control.view();
    await control.save({ ...v.settings, enabled: true, autoJournal: false });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const state = async (id: string) => (await storage.rows.get(V3.episodes, id))!;
    const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString();
    return { store, storage, memory, control, state, hourAgo };
  }

  it('a 4xx content error makes the entry wait, the next entry is processed; the entry is dead after 5 attempts', async () => {
    const { storage, control, memory, state, hourAgo } = await setup('ingest-poison');
    const bad = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'POISON: context too long text', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    const good = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Alex uses Appwrite in the Tracker project.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => String(init?.body ?? '').includes('POISON') ? new Response('{"error":"context too long"}', { status: 400 }) : chat({ actions: [{ action: 'create', key: 'tracker-appwrite', text: 'The Tracker project uses Appwrite.', category: 'project', evidence: 'uses Appwrite in the Tracker project', confidence: 0.95 }] })));
    const first = await control.work(false);
    expect(first).toMatchObject({ job: 'ingest', episodeId: bad.id, ingest: 'retry' });
    expect(await state(bad.id)).toMatchObject({ state: 'new', attempts: 1 });
    expect(Date.parse(String((await state(bad.id)).stateAt))).toBeGreaterThan(Date.now() + 20 * 60_000);
    // While the bad entry waits, the next entry is processed
    const second = await control.work(false);
    expect(second.job).toBe('ingest');
    expect((await state(good.id)).state).toBe('done');
    expect((await memory.get('tracker-appwrite')).text).toBe('The Tracker project uses Appwrite.');
    // When the wait is over it is retried; dead on the 5th attempt (visible in the panel)
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let n = 2; n <= INGEST_MAX_ATTEMPTS; n++) {
      vi.setSystemTime(Date.parse(String((await state(bad.id)).stateAt)) + 1000);
      await control.work(false);
      expect((await state(bad.id)).attempts).toBe(n);
    }
    expect((await state(bad.id)).state).toBe('dead');
    expect(await deadIngest(storage)).toEqual([expect.objectContaining({ id: bad.id, attempts: INGEST_MAX_ATTEMPTS, lastError: expect.stringContaining('HTTP 400') })]);
    expect((await control.work(false)).job).not.toBe('ingest');
  });

  it('a body that exceeds 12,000 characters after masking is not queued; one already in the queue becomes dead at once and does not block the line', async () => {
    const { storage, control, state, hourAgo } = await setup('ingest-long');
    // Original text ≤ 12,000; secret masking lengthens it
    const text = `${'a'.repeat(11_700)} ${Array.from({ length: 12 }, (_, i) => `DB_PASSWORD=p${i}`).join(' ')}`;
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(await enqueueIngest(storage, text, 'x')).toBeNull();
    // A long body that entered the queue before the fix and a normal entry behind it
    const { redactSecrets } = await import('../redact.js');
    const long = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: redactSecrets(text).text, meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    const next = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Alex uses Appwrite in the Tracker project.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    vi.stubGlobal('fetch', vi.fn(async () => chat({ actions: [{ action: 'create', key: 'tracker-appwrite', text: 'The Tracker project uses Appwrite.', category: 'project', confidence: 0.95 }] })));
    const r = await control.work(false);
    expect(r).toMatchObject({ job: 'ingest', ingest: 'dead' });
    expect(await state(long.id)).toMatchObject({ state: 'dead', attempts: 1 });
    expect(String((await state(long.id)).lastError)).toContain('12,000 characters');
    await control.work(false);
    expect((await state(next.id)).state).toBe('done');
    // A body that cannot be opened is also dead at once
    const broken = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'to-be-corrupted', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    await storage.rows.update(V3.episodes, broken.id, { body: 'g1.corrupt.body.xx' });
    await control.work(false);
    expect(await state(broken.id)).toMatchObject({ state: 'dead' });
    expect(String((await state(broken.id)).lastError)).toContain('could not be opened');
  });

  it('lease: an entry being processed is not taken a second time by the brain job; of two lessees only one wins; when the lease ends the entry is processed again', async () => {
    const { storage, control, memory, state, hourAgo } = await setup('ingest-lease');
    const a = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Alex uses Appwrite in the Tracker project.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    // Two processors at the same time (e.g. a memory_process request and the brain job): only one leases
    expect((await Promise.all([claimIngest(storage, a.id), claimIngest(storage, a.id)])).filter(Boolean)).toHaveLength(1);
    expect(Date.parse(String((await state(a.id)).stateAt))).toBeGreaterThan(Date.now() + 20 * 60_000);
    expect(await nextIngest(storage)).toBeNull();
    // Another process (no in-process mark) cannot lease either: the lease on the row is still running
    releaseIngest(a.id);
    expect(await claimIngest(storage, a.id)).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => init?.body ? chat({ actions: [{ action: 'create', key: 'tracker-appwrite', text: 'The Tracker project uses Appwrite.', category: 'project', evidence: 'uses Appwrite in the Tracker project', confidence: 0.95 }] }) : new Response('', { status: 404 })));
    const process = vi.spyOn(control.ai, 'process');
    expect((await control.work(false)).job).not.toBe('ingest');
    expect(process).not.toHaveBeenCalled();
    expect(await state(a.id)).toMatchObject({ state: 'new', attempts: 0 });
    // The processor crashed: when the lease ends the entry re-enters the queue and is processed once
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + INGEST_LEASE_MS + 1000);
    expect(await control.work(false)).toMatchObject({ job: 'ingest' });
    expect(process).toHaveBeenCalledTimes(1);
    expect((await state(a.id)).state).toBe('done');
    expect((await memory.get('tracker-appwrite')).text).toBe('The Tracker project uses Appwrite.');
  });

  it('a destructive proposal deferred while the approver is unavailable does not finish the entry: it waits without counting an attempt, and is reprocessed once the tier is ready', async () => {
    const { storage, control, memory, state, hourAgo } = await setup('ingest-defer');
    const e = (await memory.save({ key: 'acme-port', text: 'The Acme application runs on port 8080.', category: 'infrastructure' })).entry;
    await control.save({ ...(await control.settings.get()), model: 'glm-5.3-flash', heavyModel: 'kimi-k3' });
    const a = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Acme now runs on port 8081.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    const approvals: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (!init?.body) return new Response('', { status: 404 });
      if (/you are the (approver|auditor|reviewer)/i.test(String(init.body))) {
        approvals.push('approval');
        return chat({ approve: true, lossless: true, confidence: 0.95, reason: 'The port changed' });
      }
      return chat({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme application runs on port 8081.', category: 'infrastructure', evidence: 'Acme now runs on port 8081', confidence: 0.97 }] });
    }));
    // Heavy tier (the approver's model) is backing off: no approval call is made, the proposal is not applied, not queued
    const ready = vi.spyOn(control as unknown as { ready: (t: string) => boolean }, 'ready').mockImplementation((t) => t !== 'heavy');
    expect(await control.work(false)).toMatchObject({ job: 'ingest', ingest: 'wait' });
    expect(approvals).toEqual([]);
    expect(await control.reviews.count()).toBe(0);
    expect((await memory.get(e.id)).text).toBe(e.text);
    expect(await state(a.id)).toMatchObject({ state: 'new', attempts: 0 });
    expect(String((await state(a.id)).lastError)).toMatch(/approver/i);
    // Tier ready and the wait is over: the entry is reprocessed, applied with approval
    ready.mockRestore();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(String((await state(a.id)).stateAt)) + 1000);
    expect(await control.work(false)).toMatchObject({ job: 'ingest' });
    expect(approvals).toEqual(['approval']);
    expect((await state(a.id)).state).toBe('done');
    expect((await memory.get(e.id)).text).toBe('The Acme application runs on port 8081.');
  });

  it('if the write of an action fails temporarily the entry does not finish: it is reprocessed counting an attempt, the fact is not lost', async () => {
    const { storage, control, memory, state, hourAgo } = await setup('ingest-write-error');
    const a = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Backups are taken every night at 02:30 UTC.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => init?.body
      ? chat({ actions: [{ action: 'create', key: 'backup-time', text: 'Backups are taken every night at 02:30 UTC.', category: 'infrastructure', evidence: 'Backups are taken every night at 02:30 UTC', confidence: 0.97 }] })
      : new Response('', { status: 404 })));
    // Temporary Appwrite error: the first write throws
    const save = vi.spyOn(memory, 'save').mockRejectedValueOnce(new Error('Appwrite HTTP 503'));
    expect(await control.work(false)).toMatchObject({ job: 'ingest', ingest: 'retry' });
    expect(await state(a.id)).toMatchObject({ state: 'new', attempts: 1 });
    expect((await memory.all()).some((m) => m.key === 'backup-time')).toBe(false);
    // When the wait is over it is reprocessed (the cache did not keep the failed round): the fact is written, the entry finishes
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(String((await state(a.id)).stateAt)) + 1000);
    expect(await control.work(false)).toMatchObject({ job: 'ingest' });
    expect(save).toHaveBeenCalledTimes(2);
    expect((await state(a.id)).state).toBe('done');
    expect((await memory.all()).find((m) => m.key === 'backup-time')?.text).toBe('Backups are taken every night at 02:30 UTC.');
  });

  it('an error thrown during processing is caught; the 7-day age limit; retry from the panel (new evidence) or discard', async () => {
    const { storage, control, state, hourAgo } = await setup('ingest-panel');
    const a = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'client', body: 'An entry that will raise an unexpected error.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo() });
    const spy = vi.spyOn(control.ai, 'process').mockRejectedValueOnce(new Error('unexpected error: password=Sup3rSecretValue!2026'));
    const r = await control.work(false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ job: 'ingest', ingest: 'retry' });
    expect(await state(a.id)).toMatchObject({ state: 'new', attempts: 1 });
    // The secret in the error text is not written to the evidence
    expect(String((await state(a.id)).lastError).toLowerCase()).not.toContain('sup3rsecretvalue');
    // An entry pending for more than 7 days becomes dead
    const old = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'client', body: 'Very old entry.', meta: { tool: 'memory_process' }, state: 'new', occurredAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    spy.mockResolvedValue({ mode: 'fallback', model: null, actions: [], note: 'Model API HTTP 503', redacted: false } as never);
    await control.work(false);
    expect(await state(old.id)).toMatchObject({ state: 'dead' });
    expect(String((await state(old.id)).lastError)).toContain('Not processed within 7 days');
    // Panel: retry opens new evidence with the same body; the old row is rejected
    const again = await retryIngest(storage, old.id, 'alex@example.com');
    expect(again?.id).toBeTruthy();
    expect(await state(old.id)).toMatchObject({ state: 'rejected' });
    expect(await state(again!.id)).toMatchObject({ state: 'new', attempts: 0, kind: 'ingest' });
    expect((await storage.episodes.get(again!.id))!.body).toBe('Very old entry.');
    expect(await retryIngest(storage, old.id, 'alex@example.com')).toBeNull();
    // Discard: rejected, not deleted
    await storage.episodes.setState(again!.id, { state: 'dead', lastError: 'test' });
    expect(await discardIngest(storage, again!.id, 'alex@example.com')).toBe(true);
    expect(await state(again!.id)).toMatchObject({ state: 'rejected' });
    expect(await deadIngest(storage)).toEqual([]);
    await expect(retryIngest(storage, '../x', 'alex@example.com')).rejects.toMatchObject({ status: 400 });
  });
});

describe('integrity and backup on large data', () => {
  it('the integrity chain check is linear: 120,000 evidence rows from a single writer in a few seconds; a broken chain is found', () => {
    const rows: StoredRow[] = [];
    let prev = '0'.repeat(64);
    const mac = bodyMac('');
    for (let i = 0; i < 120_000; i++) {
      const id = `aaaaaaaaaaaa-${i.toString(16).padStart(10, '0')}`;
      const f = { prevHash: prev, id, writerId: 'aaaaaaaaaaaa', seq: i, kind: 'journal', source: 'mcp', actor: 'x', occurredAt: '2026-09-24T10:00:00.000Z', bodyHash: mac, size: 0, redactions: 0, parentId: null, chunk: null, meta: i ? '{"v":1,"d":{}}' : '{"v":1,"d":{"anchorId":null}}' };
      const hash = episodeHash(f);
      const { id: _id, ...cols } = f;
      rows.push({ $id: id, $sequence: i + 1, $createdAt: '', $updatedAt: '', ...cols, hash });
      prev = hash;
    }
    const started = Date.now();
    const check = new ChainCheck();
    for (const r of rows) check.add(r);
    const out = check.finish();
    // The old version (copying the array on every row) takes minutes at this size
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(out).toMatchObject({ writers: 1, broken: 0, hashMismatch: 0 });
    expect(out.sample).toHaveLength(50);
    const gap = new ChainCheck();
    for (const r of rows.slice(0, 1000)) if (r.seq !== 500) gap.add(r);
    expect(gap.finish().broken).toBeGreaterThan(0);
  });

  it('integrity does not read evidence bodies while scanning; only the bodies of the 50 sample rows are read', async () => {
    const store = await fileStore('integrity-body');
    const storage = new StorageV3(store, { quiet: true });
    expect(await storage.activate()).toBe(true);
    for (let i = 0; i < 120; i++) await storage.episodes.append({ kind: 'journal', source: 'mcp', actor: 'x', body: `event ${i}`, state: 'new' });
    await storage.queue.flush(5000);
    const scan = vi.spyOn(storage.rows, 'scan');
    const get = vi.spyOn(storage.rows, 'get');
    const r = await runIntegrity(storage, { log: () => undefined });
    expect(r).toMatchObject({ chainBroken: 0, hashMismatch: 0, bodyChecked: 50, bodyBad: 0 });
    const episodeScan = scan.mock.calls.find((c) => c[0] === V3.episodes)!;
    expect(episodeScan[1].select).toBeDefined();
    expect(episodeScan[1].select).not.toContain('body');
    expect(get.mock.calls.filter((c) => c[0] === V3.episodes).length).toBeLessThanOrEqual(50);
  });

  it('backup: evidence metadata always, bodies only for the last 14 days / pending ones and within budget; restores into an empty store; a missing body is not counted as corrupt', async () => {
    const { exportStore, encodeBackup, writeBackupFile, readBackup, readBackupPlain, decodeBackup, restoreBackup, writeBackup, BackupService } = await import('../backup.js');
    const store = await fileStore('backup-body');
    const storage = new StorageV3(store, { quiet: true });
    expect(await storage.activate()).toBe(true);
    const log = storage.episodes;
    const oldDone = await log.appendNow({ kind: 'journal', source: 'mcp', actor: 'x', body: 'old processed event', state: 'done' });
    const oldPending = await log.appendNow({ kind: 'journal', source: 'mcp', actor: 'x', body: 'old but pending event', state: 'new' });
    // As if recorded 30 days ago (recordedAt is not part of the chain)
    const past = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await store.rows.updateMany(V3.episodes, [oldDone.id, oldPending.id], { recordedAt: past });
    const recent: string[] = [];
    for (let i = 0; i < 5; i++) recent.push((await log.appendNow({ kind: 'journal', source: 'mcp', actor: 'x', body: `new event ${i} ${'x'.repeat(2000)}`, state: 'done' })).id);
    const data = await exportStore(store);
    const byId = new Map(data.tables!.episodes!.map((r) => [r.$id, r]));
    expect(byId.get(oldDone.id)).toMatchObject({ $bodyOmitted: true, bodyHash: expect.any(String), size: expect.any(Number) });
    expect(byId.get(oldDone.id)!.body).toBeUndefined();
    expect(byId.get(oldPending.id)!.body).toEqual(expect.any(String));
    for (const id of recent) expect(byId.get(id)!.body).toEqual(expect.any(String));
    expect(data.episodeBodies).toMatchObject({ omitted: 1, days: 14 });
    // Budget: the newest first, those that do not fit are left out
    const small = await exportStore(store, new Date(), { bodyBudget: 6000 });
    const smallById = new Map(small.tables!.episodes!.map((r) => [r.$id, r]));
    expect(smallById.get(recent.at(-1)!)!.body).toEqual(expect.any(String));
    expect(smallById.get(recent[0]!)).toMatchObject({ $bodyOmitted: true });
    expect(small.episodeBodies!.bytes).toBeLessThanOrEqual(6000);
    // The file produced by streaming carries the same content as JSON.stringify; the old decoder reads it
    const streamFile = path.join(dir, 'backup-body-stream.enc');
    const streamed = await writeBackupFile(data, streamFile);
    const plain = (await readBackupPlain(streamFile)).toString('utf8');
    expect(plain).toBe(JSON.stringify(data));
    expect(streamed.sha256).toBe(createHash('sha256').update(plain).digest('hex'));
    expect((await readBackup(streamFile)).counts).toEqual(data.counts);
    expect(decodeBackup(encodeBackup(data)).version).toBe(1);
    // Restore into an empty store: rows (including those whose body was left out) arrive, the chain is intact
    const target = await fileStore('backup-body-target');
    const report = await restoreBackup(target, await readBackup(streamFile));
    expect(report.tables).toMatchObject({ bodiesMissing: 1, skipped: 0 });
    expect(await target.rows.get(V3.episodes, oldDone.id)).toMatchObject({ bodyHash: byId.get(oldDone.id)!.bodyHash });
    const ts = new StorageV3(target, { quiet: true });
    expect(await ts.activate()).toBe(true);
    const integ = await runIntegrity(ts, { log: () => undefined });
    expect(integ).toMatchObject({ chainBroken: 0, hashMismatch: 0, bodyBad: 0 });
    expect(integ.bodyMissing + integ.bodyChecked).toBeGreaterThan(0);
    // File writing and the log line
    const out = path.join(dir, 'backup-body-file');
    const file = await writeBackup(store, out);
    expect(file.episodeBodies).toMatchObject({ omitted: 1 });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((l: string) => { lines.push(String(l)); });
    await new BackupService(store, out).run('test');
    expect(lines.some((l) => l.includes('1 evidence bod') && l.includes('data volume'))).toBe(true);
    await storage.shutdown(100);
  });
});

describe('evidence buffer byte limit', () => {
  it('when the buffer byte limit is exceeded the oldest journal item is dropped first; an interactive item is never dropped; the drop is logged', async () => {
    const logs: string[] = [];
    let open = false;
    const q = new AppendQueue({ maxBytes: 10_000, backoffMs: () => 5, log: (l) => logs.push(l) });
    const gate = () => new Promise<string>((resolve, reject) => { const t = setInterval(() => { if (open) { clearInterval(t); resolve('ok'); } }, 5); setTimeout(() => { clearInterval(t); reject(Object.assign(new Error('timeout'), { status: 400 })); }, 3000); });
    // The first item starts and waits (head of the queue); the buffer fills behind it
    const head = q.push(gate, false, { bytes: 100, label: 'ai-event' });
    const ledger = q.push(async () => 'ledger', false, { bytes: 3000, label: 'ledger' });
    const j1 = q.push(async () => 'j1', false, { bytes: 3000, label: 'journal' });
    const j2 = q.push(async () => 'j2', false, { bytes: 3000, label: 'journal' });
    const interactive = q.push(async () => 'interactive', true, { bytes: 50_000 });
    const j3 = q.push(async () => 'j3', false, { bytes: 3000, label: 'journal' });
    await expect(j1).rejects.toBeInstanceOf(QueueDropped);
    expect(q.dropped).toBe(1);
    expect(q.bytes).toBeLessThanOrEqual(10_000);
    expect(logs[0]).toMatch(/^\[storage\] !!! evidence buffer overflowed: oldest journal item dropped/);
    open = true;
    expect(await head).toBe('ok');
    expect(await interactive).toBe('interactive');
    expect(await ledger).toBe('ledger');
    expect(await j2).toBe('j2');
    expect(await j3).toBe('j3');
    expect(q.bytes).toBe(0);
  });
});

describe('a dry run does not overwrite the state, a migration that is not verified does not count as applied', () => {
  it('a dry run while apply is running is 409 (apply is not damaged); on an applied migration the dry run is written to a separate row, the next boot does not merge the legacy blobs', async () => {
    const store = await fileStore('dry-run-overwrite');
    const legacy = new MemoryService(store, { vectorPath: null, storage: null });
    for (let i = 0; i < 3; i++) await legacy.save({ key: `fact-${i}`, text: `Fact ${i}.` });
    const j = new OperationJournal(store, null);
    await j.fail([{ at: new Date().toISOString(), skill: 'dokploy', tool: 'deploy', ok: false, args: '{}', result: 'x', client: 'c', attempts: 2 }], 'broken');
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    await storage.migrator().dryRun();
    let during: unknown = null;
    const m = new Migrator(storage, { log: () => undefined, afterBatch: async () => { during ??= await storage.migrator().dryRun().then(() => 'written', (err: unknown) => err); } });
    const done = await m.apply();
    expect(during).toBeInstanceOf(MigrationConflict);
    expect(done.state).toBe('applied');
    // A dry run on an applied migration (panel "Refresh dry run"): the state does not change
    const report = await storage.migrator().dryRun();
    expect(report.persisted).toBe('check');
    expect((await payloadOf(store))?.state).toBe('applied');
    expect(await store.rows.get(V3.jobs, CHECK_JOB)).toMatchObject({ kind: 'migration-check' });
    const s2 = new StorageV3(store, { quiet: true });
    await s2.activate();
    expect(s2.legacyMerge).toBe(false);
    const j2 = new OperationJournal(store, s2);
    expect((await j2.dead()).length).toBe(1);
    // If the row changed since the start of the dry run (CAS; e.g. apply started meanwhile) it is not written
    await storage.setMode('legacy');
    expect((await payloadOf(store))?.state).toBe('stale');
    const mig = storage.migrator();
    const read = mig.payload.bind(mig);
    vi.spyOn(mig, 'payload').mockImplementationOnce(async () => {
      const cur = await read();
      await storage.rows.update(V3.jobs, MIGRATE_JOB, { nonce: 'started1', state: 'applying', payload: JSON.stringify({ v: 1, d: { ...cur.payload, state: 'applying' } }) });
      return cur;
    });
    await expect(mig.dryRun()).rejects.toBeInstanceOf(MigrationConflict);
    expect((await payloadOf(store))?.state).toBe('applying');
  });

  it('if verification fails the migration does not become applied: it stays blocked, legacy blobs keep being read, logged loudly', async () => {
    const store = await fileStore('verification');
    const legacy = new MemoryService(store, { vectorPath: null, storage: null });
    const e = (await legacy.save({ key: 'fact', text: 'A fact.' })).entry;
    await legacy.update(e.id, { text: 'A fact, current.' });
    const logs: string[] = [];
    const storage = attachStorage(store, new StorageV3(store, { log: (l) => logs.push(l) }));
    expect(await storage.activate()).toBe(true);
    await storage.migrator().dryRun();
    // A written version row (e.g. from outside) disappears: missing in verification
    const m = new Migrator(storage, { log: (l) => logs.push(l), afterBatch: async (phase) => {
      if (phase !== 'versions') return;
      const [first] = await storage.rows.list(V3.versions, { where: [W.eq('origin', 'legacy')], limit: 1 });
      if (first) await storage.rows.remove(V3.versions, first.$id);
    } });
    const done = await m.apply();
    expect(done.state).toBe('blocked');
    expect(done.verify).toMatchObject({ equal: true, missing: 1 });
    expect(done.issues?.[0]).toMatchObject({ level: 'blocking', code: 'verify-failed' });
    expect((await payloadOf(store))?.state).toBe('blocked');
    expect(storage.legacyMerge).toBe(true);
    expect(logs.some((l) => l.startsWith('[storage] !!! migration v3 verification failed'))).toBe(true);
    // The dry run is clean again: applying again writes the missing row
    expect((await storage.migrator().dryRun()).state).toBe('planned');
    expect((await storage.migrator().apply()).state).toBe('applied');
    expect(storage.legacyMerge).toBe(false);
  });
});

describe('the brain lock rechecks the lease', () => {
  it('if renewal fails for the whole lease time the lock counts as lost; brain jobs stop; they resume once it is re-acquired', async () => {
    const store = await fileStore('lock-lease');
    const storage = new StorageV3(store, { quiet: true });
    expect(await storage.activate()).toBe(true);
    const logs: string[] = [];
    const lock = new BrainLock(storage.rows, 'aaaaaaaaaaaa', (l) => logs.push(l));
    expect(await lock.acquire()).toBe(true);
    // Appwrite is unreachable: renewal gives a network error (not 409)
    const update = vi.spyOn(storage.rows, 'update').mockRejectedValue(new Error('fetch failed'));
    await expect(lock.heartbeat()).rejects.toThrow('fetch failed');
    expect(lock.held).toBe(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + LEASE_MS + 1000);
    expect(lock.held).toBe(false);
    expect(logs.some((l) => l.includes('counted as lost'))).toBe(true);
    expect(await lock.heartbeat()).toBe(false);
    // If no other process took it meanwhile it is re-acquired when the connection returns
    update.mockRestore();
    expect(await lock.ensure()).toBe(true);
    expect(lock.held).toBe(true);
    // If another process took it, it cannot be acquired
    const other = new BrainLock(storage.rows, 'bbbbbbbbbbbb', () => undefined);
    vi.setSystemTime(Date.now() + LEASE_MS + 1000);
    expect(await other.acquire()).toBe(true);
    expect(lock.held).toBe(false);
    expect(await lock.ensure()).toBe(false);
    await other.release();
  });
});

describe('no raw client input in evidence fields', () => {
  it('the lastError field of a rejected operation has secrets removed; meta.key is a truncated key', async () => {
    const store = await fileStore('evidence-field');
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const { knowledgeSkill } = await import('../knowledge/skill.js');
    const { KnowledgeService } = await import('../knowledge/service.js');
    const memory = new MemoryService(store, { vectorPath: null, storage });
    const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, undefined);
    const call = (tool: string, input: Record<string, unknown>) => skill.handlers.get(tool)!(input, { clientId: 'client' });
    await call('memory_save', { text: 'The Dokploy panel is at deploy.example.com.', key: 'Dokploy Panel Address!' });
    await call('memory_update', { id: 'Dokploy Panel Address!', text: 'The Dokploy panel runs at deploy.example.com.' });
    await call('memory_save', { text: 'A record whose key contains a secret.', key: 'DB_PASSWORD=Sup3rSecretValue!2026' });
    const eps = await Promise.all((await storage.episodes.list([W.eq('kind', 'mcp-memory')], { limit: 10 })).map((r) => storage.episodes.open(r)));
    expect(eps.map((e) => e.meta.key)).toEqual(['dokploy-panel-address', 'dokploy-panel-address', expect.any(String)]);
    expect(String(eps[2]!.meta.key).toLowerCase()).not.toContain('sup3rsecretvalue');
    expect(JSON.stringify(eps.map((e) => e.meta)).toLowerCase()).not.toContain('sup3rsecretvalue');
    const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor: 'client', input: { x: 1 } });
    await ev!.reject(new Error('Rejected: contains password=Sup3rSecretValue!2026'));
    const row = await storage.rows.get(V3.episodes, ev!.id);
    expect(row).toMatchObject({ state: 'rejected' });
    expect(String(row!.lastError).toLowerCase()).not.toContain('sup3rsecretvalue');
    expect(String(row!.lastError)).toContain('Rejected');
  });
});

describe('if schema setup times out on the first boot', () => {
  it('the legacy path continues (writes do not wait), it is retried in the same process resuming where it stopped, and v3 activates; what was written on the legacy path comes in with the migration', async () => {
    const fake = fakeAppwrite({ columnDelay: 3 });
    // The time runs out before the columns are ready (while Appwrite sets up ~120 columns in the background)
    const store = new AppwriteStore(fake.api, { pollMs: 0, sleep: async () => undefined, timeoutMs: 0 });
    const logs: string[] = [];
    const storage = attachStorage(store, new StorageV3(store, { log: (l) => logs.push(l), schemaRetryMs: [20, 20, 20] }));
    storage.expectBoot();
    const memory = new MemoryService(store, { vectorPath: null });
    // v3 was never set up: the write does not wait for boot (legacy path)
    const started = Date.now();
    await memory.save({ key: 'first-fact', text: 'Fact written while the schema is being set up.' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await storage.boot({ backupOk: true })).toBe(false);
    expect(storage.schema?.error).toMatch(/^504 /);
    expect(logs.find((l) => l.startsWith('[storage] schema v3 not ready yet'))).toBeTruthy();
    expect(logs.some((l) => l.startsWith('[storage] !!! schema v3 could not be set up'))).toBe(false);
    expect(logs.some((l) => l.includes('resuming where it stopped'))).toBe(true);
    // Retry: columns are ready, v3 activates; setup resumes where it stopped (columns are not recreated)
    for (let i = 0; i < 200 && !storage.active; i++) await new Promise((r) => setTimeout(r, 20));
    expect(storage.active).toBe(true);
    expect(storage.schema).toMatchObject({ ok: true });
    expect(storage.schema!.columns.created).toBe(0);
    expect(await store.rows.get(V3.jobs, 'schema-v3')).not.toBeNull();
    // A fact written on the legacy path shows up in the migration dry run (the gate waits on this boot)
    expect((await payloadOf(store))?.state).toBe('planned');
    await storage.migrator().apply();
    expect((await new MemoryService(store, { vectorPath: null, storage }).history('first-fact')).map((h) => h.entry.text)).toEqual(['Fact written while the schema is being set up.']);
    await storage.shutdown(100);
  });
});
