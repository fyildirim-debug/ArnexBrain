import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { encrypt } from '../crypto.js';
import { storageRoutes } from './storage.js';
import { StorageV3, attachStorage } from '../storage/v3.js';
import { MemoryService } from '../memory/service.js';
import { unpackJson } from '../store/rows.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-storage-routes-'));
const savedEnv = process.env.ARNEX_STORAGE_V3_TEST;
beforeAll(() => { delete process.env.ARNEX_STORAGE_V3_TEST; });
afterAll(() => {
  if (savedEnv !== undefined) process.env.ARNEX_STORAGE_V3_TEST = savedEnv;
  rmTemp(dir);
});

const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 3_600_000 }))}`;
const json = (body: unknown) => ({ method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

it('storage panel: needs a session; dry run, applying with the report hash, hold, mode switch (legacy → v3 migrates again), integrity', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  // The old world: an entry and history written while v3 was off
  const legacy = new MemoryService(store, { vectorPath: null, storage: null });
  const e = (await legacy.save({ key: 'panel-fact', text: 'A fact written before the migration.' })).entry;
  await legacy.update(e.id, { text: 'Updated before the migration.' });

  const app = storageRoutes({ store });
  for (const [method, url] of [['GET', '/api/admin/storage'], ['POST', '/api/admin/storage/dry-run'], ['POST', '/api/admin/storage/migrate'], ['POST', '/api/admin/storage/mode'], ['POST', '/api/admin/storage/hold'], ['POST', '/api/admin/storage/integrity']]) {
    expect((await app.request(url!, { method })).status, url).toBe(401);
  }
  expect(await (await app.request('/api/admin/storage', { headers: { cookie } })).json()).toMatchObject({ installed: false });

  const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
  await storage.boot({ backupOk: true });
  let status = await (await app.request('/api/admin/storage', { headers: { cookie } })).json() as { active: boolean; migration: { state: string; reportHash: string } };
  expect(status).toMatchObject({ active: true, mode: 'v3', migration: { state: 'planned' } });

  // A wrong report hash is rejected; the right one applies (in the background)
  expect((await app.request('/api/admin/storage/migrate', json({ reportHash: 'stale' }))).status).toBe(409);
  const hold = await app.request('/api/admin/storage/hold', json({ hold: true }));
  expect(await hold.json()).toMatchObject({ hold: true });
  expect((await app.request('/api/admin/storage/migrate', json({ reportHash: status.migration.reportHash }))).status).toBe(200);
  for (let i = 0; i < 50 && status.migration.state !== 'applied'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    status = await (await app.request('/api/admin/storage', { headers: { cookie } })).json() as typeof status;
  }
  expect(status.migration.state).toBe('applied');
  expect(storage.legacyMerge).toBe(false);
  const integrity = await (await app.request('/api/admin/storage/integrity', { method: 'POST', headers: { cookie } })).json();
  expect(integrity).toMatchObject({ headMismatch: 0, chainBroken: 0, edgeDiff: 0, aliasDiff: 0, orphanVersions: 0 });

  // legacy: the old write paths come back (the history blob is written), v3 is off
  const memory = new MemoryService(store, { vectorPath: null });
  const toLegacy = await (await app.request('/api/admin/storage/mode', json({ mode: 'legacy' }))).json();
  expect(toLegacy).toMatchObject({ mode: 'legacy', active: false });
  await memory.update(e.id, { text: 'Written on the legacy path.' });
  expect(await store.getSecret('memory-history', e.id)).not.toBeNull();
  const stale = unpackJson<{ state: string }>((await store.rows.get('jobs', 'migrate-v3'))!.payload, { state: '' });
  expect(stale.state).toBe('stale');
  // Return to v3: the migration is applied again without waiting for the gate; the version written on the legacy path is imported
  const toV3 = await (await app.request('/api/admin/storage/mode', json({ mode: 'v3' }))).json();
  expect(toV3).toMatchObject({ mode: 'v3', active: true });
  expect(unpackJson<{ state: string }>((await store.rows.get('jobs', 'migrate-v3'))!.payload, { state: '' }).state).toBe('applied');
  const history = await memory.history(e.id);
  expect(history.map((h) => h.entry.text)).toEqual(['A fact written before the migration.', 'Updated before the migration.', 'Written on the legacy path.']);
  expect((await store.getMemory(e.id))!.contentHash).toBeTruthy();

  // Dead jobs and retry
  await storage.jobs.failed('seed:panel-fact', 'x', '1');
  for (let i = 0; i < 4; i++) await storage.jobs.failed('seed:panel-fact', 'x', '1');
  const dead = await (await app.request('/api/admin/storage/jobs/dead', { headers: { cookie } })).json() as { jobs: Array<{ id: string }> };
  expect(dead.jobs).toHaveLength(1);
  expect(await (await app.request(`/api/admin/storage/jobs/${dead.jobs[0]!.id}/retry`, { method: 'POST', headers: { cookie } })).json()).toEqual({ ok: true });
  // The changes are in the audit log
  expect((await store.listAudit(20)).map((a) => a.tool).sort()).toEqual(expect.arrayContaining(['hold', 'migrate', 'mode', 'retry']));
  await storage.shutdown(100);
  vi.restoreAllMocks();
});

it('storage panel audit and error codes: dry run, integrity and migration result are audited; 409 for dry run/legacy path while applying; 400 for a broken id; dead processing entry retry/discard', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const store = new SqliteStore(path.join(dir, 's2.db'));
  await store.init();
  const legacy = new MemoryService(store, { vectorPath: null, storage: null });
  await legacy.save({ key: 'panel-fact-2', text: 'A fact written before the migration.' });
  const app = storageRoutes({ store });
  const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
  await storage.boot({ backupOk: true });
  const status = async () => await (await app.request('/api/admin/storage', { headers: { cookie } })).json() as { migration: { state: string; reportHash: string }; ingestDead: Array<{ id: string }> };
  // The dry run goes to the audit log
  expect((await app.request('/api/admin/storage/dry-run', { method: 'POST', headers: { cookie } })).status).toBe(200);
  // While a migration is being applied, a dry run and a return to the legacy path give 409 (the state is not overwritten)
  const row = (await store.rows.get('jobs', 'migrate-v3'))!;
  await store.rows.update('jobs', 'migrate-v3', { state: 'applying', payload: JSON.stringify({ v: 1, d: { ...unpackJson<Record<string, unknown>>(row.payload, {}), state: 'applying' } }) });
  const busy = await app.request('/api/admin/storage/dry-run', { method: 'POST', headers: { cookie } });
  expect(busy.status).toBe(409);
  expect(((await busy.json()) as { message: string }).message).toContain('being applied');
  expect((await app.request('/api/admin/storage/mode', json({ mode: 'legacy' }))).status).toBe(409);
  expect(storage.settings.mode).toBe('v3');
  await store.rows.update('jobs', 'migrate-v3', { state: row.state, payload: row.payload });
  // Migration: its real outcome is also written to the audit log
  let s = await status();
  expect((await app.request('/api/admin/storage/migrate', json({ reportHash: s.migration.reportHash }))).status).toBe(200);
  for (let i = 0; i < 50 && s.migration.state !== 'applied'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    s = await status();
  }
  expect(s.migration.state).toBe('applied');
  for (let i = 0; i < 50 && !(await store.listAudit(50)).some((a) => a.tool === 'migrate' && a.resultPreview?.includes('migration applied')); i++) await new Promise((r) => setTimeout(r, 20));
  // On an applied migration a dry run does not overwrite the state
  const check = await (await app.request('/api/admin/storage/dry-run', { method: 'POST', headers: { cookie } })).json() as { persisted: string };
  expect(check.persisted).toBe('check');
  expect((await status()).migration.state).toBe('applied');
  expect((await app.request('/api/admin/storage/integrity', { method: 'POST', headers: { cookie } })).status).toBe(200);
  // A broken id gives 400 (not 500)
  expect((await app.request('/api/admin/storage/jobs/..%2F..%2Fx/retry', { method: 'POST', headers: { cookie } })).status).toBe(400);
  expect((await app.request('/api/admin/storage/ingest/..%2Fx/retry', { method: 'POST', headers: { cookie } })).status).toBe(400);
  // A dead memory_process entry is listed in the panel; retry opens new evidence, discard makes it rejected
  const dead1 = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Dead entry one.', meta: { tool: 'memory_process' }, state: 'dead' });
  const dead2 = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body: 'Dead entry two.', meta: { tool: 'memory_process' }, state: 'dead' });
  expect((await status()).ingestDead.map((d) => d.id).sort()).toEqual([dead1.id, dead2.id].sort());
  const retried = await (await app.request(`/api/admin/storage/ingest/${dead1.id}/retry`, { method: 'POST', headers: { cookie } })).json() as { ok: boolean; id: string };
  expect(retried.ok).toBe(true);
  expect((await store.rows.get('episodes', retried.id))).toMatchObject({ kind: 'ingest', state: 'new' });
  expect(await (await app.request(`/api/admin/storage/ingest/${dead2.id}/discard`, { method: 'POST', headers: { cookie } })).json()).toEqual({ ok: true });
  expect((await store.rows.get('episodes', dead2.id))).toMatchObject({ state: 'rejected' });
  expect((await status()).ingestDead).toEqual([]);
  const audit = await store.listAudit(50);
  const tools = audit.map((a) => a.tool);
  expect(tools).toEqual(expect.arrayContaining(['dry-run', 'integrity', 'migrate', 'ingest-retry', 'ingest-discard']));
  expect(audit.filter((a) => a.tool === 'migrate').map((a) => a.resultPreview)).toEqual(expect.arrayContaining([expect.stringContaining('migration started'), expect.stringContaining('migration applied')]));
  expect(audit.find((a) => a.tool === 'dry-run')?.resultPreview).toContain('dry run:');
  await storage.shutdown(100);
  vi.restoreAllMocks();
});
