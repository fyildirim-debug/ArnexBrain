import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { FileStore } from '../store/file.js';
import { V3 } from '../store/schema.js';
import type { Store } from '../store/types.js';
import { BrainLock, JOB_MAX_ATTEMPTS, JobBook, LEASE_MS, LOCK_ID, jobKey } from './jobs.js';
import { StorageV3 } from './v3.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-jobs-'));
afterAll(() => rmTemp(dir));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const kinds: Array<[string, () => Promise<Store>]> = [
  ['FileStore', async () => {
    const s = new FileStore(path.join(dir, `j-${Math.random().toString(36).slice(2)}.json`));
    await s.init();
    return s;
  }],
  ['AppwriteStore (fake REST)', async () => fakeAppwrite().store()],
];

describe.each(kinds)('jobs: %s', (_name, make) => {
  it('brain lock: a single owner, renewal, takeover when the lease expires (CAS), release', async () => {
    const store = await make();
    const boot = new StorageV3(store, { quiet: true });
    expect(await boot.activate()).toBe(true);
    const logs: string[] = [];
    const a = new BrainLock(boot.rows, 'aaaaaaaaaaaa', (l) => logs.push(l));
    const b = new BrainLock(boot.rows, 'bbbbbbbbbbbb', (l) => logs.push(l));
    a.payloadProvider = () => ({ quotaPause: 42 });
    expect(await a.acquire()).toBe(true);
    expect(await b.acquire()).toBe(false);
    expect(logs[0]).toContain('brain lock acquired');
    // The same process can re-acquire; renewal extends the lease
    expect(await a.acquire()).toBe(true);
    expect(await a.heartbeat()).toBe(true);
    // The lease expires: B takes over; A's lease counts as ended (last renewal older than 90 s), no renewal is made
    const future = Date.now() + LEASE_MS + 1000;
    vi.spyOn(Date, 'now').mockReturnValue(future);
    expect(await b.acquire()).toBe(true);
    expect(b.payload).toEqual({ quotaPause: 42 });
    expect(await a.heartbeat()).toBe(false);
    expect(a.held).toBe(false);
    expect(logs.some((l) => l.includes('counted as lost'))).toBe(true);
    // If A tries to re-acquire it cannot, because of B's fresh lease
    expect(await a.ensure()).toBe(false);
    vi.restoreAllMocks();
    // When B releases A takes it at once
    await b.release();
    expect(await a.acquire()).toBe(true);
    const row = (await boot.rows.get(V3.jobs, LOCK_ID))!;
    expect(row).toMatchObject({ state: 'leased', leaseOwner: 'aaaaaaaaaaaa' });
    await a.release();
  });

  it('job book: backoff doubles, dead after 5 attempts, starts over when the version changes, retry from the panel', async () => {
    const store = await make();
    const s = new StorageV3(store, { quiet: true });
    expect(await s.activate()).toBe(true);
    const book = new JobBook(s.rows, () => undefined);
    await book.load();
    expect(book.blocked('theme:t1', 'h1')).toBe(false);
    const first = await book.failed('theme:t1', 'invalid JSON', 'h1');
    expect(first).toMatchObject({ state: 'failed', attempts: 1 });
    expect(first.nextRunAt - Date.now()).toBeGreaterThan(1.9 * 3_600_000);
    expect(book.blocked('theme:t1', 'h1')).toBe(true);
    // Members changed: the new version is not blocked, the counter starts over
    expect(book.blocked('theme:t1', 'h2')).toBe(false);
    expect((await book.failed('theme:t1', 'x', 'h2')).attempts).toBe(1);
    let last = first;
    for (let i = 0; i < JOB_MAX_ATTEMPTS; i++) last = await book.failed('seed:k', 'content error', '3');
    expect(last).toMatchObject({ state: 'dead', attempts: JOB_MAX_ATTEMPTS });
    // Backoff is at most 24 hours
    expect(last.nextRunAt - Date.now()).toBeLessThanOrEqual(24 * 3_600_000 + 1000);
    // A new process reads the same state from the store
    const fresh = new JobBook(s.rows, () => undefined);
    await fresh.load();
    expect(fresh.blocked('seed:k', '3')).toBe(true);
    expect(fresh.deadCount()).toBe(1);
    const dead = await fresh.dead();
    expect(dead).toEqual([expect.objectContaining({ id: jobKey('seed:k').rowId, kind: 'seed', key: 'seed:k', attempts: 5, lastError: 'content error' })]);
    expect(await fresh.retry(dead[0]!.id)).toBe(true);
    expect(fresh.blocked('seed:k', '3')).toBe(false);
    expect((await s.rows.get(V3.jobs, dead[0]!.id))!.state).toBe('queued');
    // Success: only a previously failed row becomes done; no row is written the first time
    await fresh.succeeded('theme:t1');
    expect((await s.rows.get(V3.jobs, jobKey('theme:t1').rowId))!.state).toBe('done');
    await book.succeeded('bridge:new');
    expect(await s.rows.get(V3.jobs, jobKey('bridge:new').rowId)).toBeNull();
  });
});

describe('brain lock and control', () => {
  const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

  async function controlOn(store: Store, writerId: string) {
    const { attachStorage } = await import('./v3.js');
    const { MemoryService } = await import('../memory/service.js');
    const { MemoryAiControl } = await import('../memory/control.js');
    const { VaultService } = await import('../vault/service.js');
    const storage = new StorageV3(store, { quiet: true, writerId });
    expect(await storage.activate()).toBe(true);
    // Each "process" gives its own v3 state to the services explicitly
    const memory = new MemoryService(store, { vectorPath: null, storage });
    const control = new MemoryAiControl(store, memory, new VaultService(store));
    attachStorage(store, storage);
    return { storage, memory, control };
  }

  it('two processes on the same store: only the lock holder works; a manual trigger is 409; backoff survives a restart', async () => {
    const store = new FileStore(path.join(dir, 'two-processes.json'));
    await store.init();
    const vault = new (await import('../vault/service.js')).VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'k' } });
    const one = await controlOn(store, '111111111111');
    await one.memory.save({ key: 'first', text: 'A persistent fact for the lock test.' });
    const s1 = await one.control.settings.get();
    await one.control.save({ ...s1, automatic: true, adaptive: false });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '0' } })));
    // The first process takes the lock and backs off on 429
    await store.putSecret('memory-ai', 'last-run', (await import('../crypto.js')).encrypt('1'));
    await one.control.tick();
    const heavyOrRoutine = (await one.control.view()).brain.backoffUntil;
    expect(heavyOrRoutine).not.toBeNull();
    // The second process (a different writer) cannot take the lock: the round is skipped, a manual job is 409
    const two = await controlOn(store, '222222222222');
    const calls = (fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await store.putSecret('memory-ai', 'last-run', (await import('../crypto.js')).encrypt('1'));
    await two.control.tick();
    expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(calls);
    await expect(two.control.work(false)).rejects.toThrow(/another process/i);
    await expect(two.control.summarizeNow('first')).rejects.toThrow(/another process/i);
    // The first process shuts down (releases the lock); the second takes over and reads the backoff from the lock payload
    await one.storage.shutdown(100);
    expect(await two.storage.lock.acquire()).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => chat({ actions: [] })));
    await two.control.tick();
    expect((await two.control.view()).brain.backoffUntil).toBe(heavyOrRoutine);
    expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(0);
    await two.storage.shutdown(100);
  });
});
