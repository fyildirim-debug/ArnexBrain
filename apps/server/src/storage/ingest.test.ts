import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { W } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import { MemoryService } from '../memory/service.js';
import { MemoryAiControl } from '../memory/control.js';
import { VaultService } from '../vault/service.js';
import { KnowledgeService } from '../knowledge/service.js';
import { knowledgeSkill } from '../knowledge/skill.js';
import { StorageV3, attachStorage } from './v3.js';
import { INGEST_PROVIDER_WAIT_MS, claimIngest, enqueueIngest, failIngest, ingestFailure, releaseIngest } from './ingest.js';
import { resetModelBudgets } from '../memory/json-client.js';
import { rmTemp } from '../test/tmp.js';

/**
 * memory_process queue (storage v3): when a pending entry is reused the new call's client
 * keys are not lost; a process answered from the cache does not affect tier health or the budget.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-ingest-'));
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

const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

async function setup(name: string) {
  const store = new SqliteStore(path.join(dir, `${name}-${Math.random().toString(36).slice(2)}.db`));
  await store.init();
  const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
  expect(await storage.activate()).toBe(true);
  const memory = new MemoryService(store, { vectorPath: null, storage });
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
  const control = new MemoryAiControl(store, memory, vault);
  await control.save({ ...(await control.view()).settings, enabled: true, autoJournal: false });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, control.ai);
  const call = async (input: Record<string, unknown>) => JSON.parse((await skill.handlers.get('memory_process')!(input, { clientId: 'claude-code' })).text) as Record<string, unknown>;
  const state = async (id: string) => (await storage.rows.get(V3.episodes, id))!;
  return { store, storage, memory, control, call, state };
}

describe('memory_process queue: client keys', () => {
  it('when a pending entry is reused the new keys are merged: metadata is not changed, the entry is replaced by a new one', async () => {
    const { storage, state } = await setup('keys');
    const text = 'Alex takes the Acme backups at night.';
    const first = (await enqueueIngest(storage, text, 'client', { clientKeys: ['acme-port'], factsEpisode: 'ep-1' }))!;
    await storage.episodes.setState(first.id, { attempts: 2 });
    // If there is no new key the same entry is used
    expect(await enqueueIngest(storage, text, 'client', { clientKeys: ['acme-port'] })).toEqual({ id: first.id, reused: true });
    expect(await enqueueIngest(storage, text, 'client')).toEqual({ id: first.id, reused: true });
    // New key: a new entry with the same body and the merged keys; the old row is rejected (stays in the chain)
    const second = (await enqueueIngest(storage, text, 'client', { clientKeys: ['acme-backup'], factsEpisode: 'ep-2' }))!;
    expect(second).toMatchObject({ reused: true });
    expect(second.id).not.toBe(first.id);
    const merged = (await storage.episodes.get(second.id))!;
    expect(merged).toMatchObject({ state: 'new', attempts: 2, body: text, meta: { tool: 'memory_process', clientKeys: ['acme-port', 'acme-backup'], factsEpisode: 'ep-2', supersedes: first.id } });
    expect(merged.occurredAt).toBe((await storage.episodes.get(first.id))!.occurredAt);
    expect(await state(first.id)).toMatchObject({ state: 'rejected' });
    expect((await storage.episodes.get(first.id))!.meta).toMatchObject({ clientKeys: ['acme-port'], factsEpisode: 'ep-1' });
    expect(await storage.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new')], { limit: 10 })).toHaveLength(1);
    // An entry being processed in this process right now is not touched
    expect(await claimIngest(storage, second.id)).toBe(true);
    expect(await enqueueIngest(storage, text, 'client', { clientKeys: ['acme-ip'] })).toEqual({ id: second.id, reused: true });
    releaseIngest(second.id);
    // An entry waiting after an error: the new one takes over the same wait (its place in the queue is not moved up, it cannot be leased at once)
    const later = new Date(Date.now() + 45 * 60_000).toISOString();
    await storage.episodes.setState(second.id, { stateAt: later });
    const third = (await enqueueIngest(storage, text, 'client', { clientKeys: ['acme-ip'] }))!;
    expect(third.id).not.toBe(second.id);
    expect(await state(third.id)).toMatchObject({ state: 'new' });
    expect(Date.parse(String((await state(third.id)).stateAt))).toBe(Date.parse(later));
    expect((await storage.episodes.get(third.id))!.meta.clientKeys).toEqual(['acme-port', 'acme-backup', 'acme-ip']);
    expect(await state(second.id)).toMatchObject({ state: 'rejected' });
    expect(await claimIngest(storage, third.id)).toBe(false);
  });

  it('text left in the queue because the model could not process it also carries the keys of new facts arriving with the same text; the brain shows both to the model', async () => {
    const { control, call, storage } = await setup('keys-three-way');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503, headers: { 'retry-after': '0' } })));
    const text = 'Alex moved the Acme server to port 8081 and takes the backups at night.';
    const one = await call({ text, facts: [{ text: 'Acme runs on port 8081.', key: 'acme-port', category: 'infrastructure' }] });
    expect(one).toMatchObject({ mode: 'fallback', queued: true });
    const two = await call({ text, facts: [{ text: 'Acme backups are taken at night.', key: 'acme-backup', category: 'infrastructure' }] });
    expect(two).toMatchObject({ mode: 'fallback', queued: true });
    const pending = await Promise.all((await storage.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new')], { limit: 10 })).map((r) => storage.episodes.open(r)));
    expect(pending.map((e) => e.meta.clientKeys)).toEqual([['acme-port', 'acme-backup']]);
    expect(two.episodeId).toBe(pending[0]!.id);
    // The brain reprocesses later: the records both calls wrote directly are in the prompt
    const prompts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (!init?.body) return new Response('', { status: 404 });
      prompts.push((JSON.parse(String(init.body)) as { messages: Array<{ content: string }> }).messages.at(-1)!.content);
      return chat({ actions: [] });
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 40 * 60_000);
    expect(await control.work(false)).toMatchObject({ job: 'ingest', mode: 'ai' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('- [acme-port] Acme runs on port 8081.');
    expect(prompts[0]).toContain('- [acme-backup] Acme backups are taken at night.');
  });
});

describe('memory_process queue: failure kinds', () => {
  it('a timeout increases the attempts and dies at 5 attempts; a network error does not increase them; a content error does', async () => {
    const { storage, state } = await setup('timeout');
    const timeout = 'Model response did not arrive within 50 s (timeout) (model: mimo-v2.6-flash); the limited retry also failed. Memory was not changed.';
    expect(ingestFailure(timeout)).toBe('slow');
    expect(ingestFailure('fetch failed')).toBe('provider');
    expect(ingestFailure('Model API HTTP 429')).toBe('provider');
    expect(ingestFailure('Model API HTTP 400: context too long')).toBe('content');
    expect(ingestFailure('Model response was cut off at the token limit')).toBe('content');
    // The generic timeout of the storage/network layer is not the entry's fault
    expect(ingestFailure('The operation was aborted due to timeout')).toBe('provider');
    const { id } = (await enqueueIngest(storage, 'A long conversation text; the model always times out.', 'client'))!;
    const item = async () => { const r = await state(id); return { id, attempts: Number(r.attempts ?? 0), occurredAt: String(r.occurredAt) }; };
    // Network error: not the entry's fault, the attempts do not increase, it waits 30 min
    const before = Date.now();
    expect(await failIngest(storage, await item(), 'fetch failed', 'provider')).toBe('wait');
    expect(Number((await state(id)).attempts ?? 0)).toBe(0);
    // Timeout: the attempts increase; waits 30 min, 1 h, 2 h, 4 h; dies on the fifth (previously it was retried
    // every 30 minutes for 7 days)
    for (let n = 1; n <= 4; n++) {
      const t = Date.now();
      expect(await failIngest(storage, await item(), timeout, ingestFailure(timeout))).toBe('retry');
      const r = await state(id);
      expect(Number(r.attempts)).toBe(n);
      const wait = Date.parse(String(r.stateAt)) - t;
      expect(wait).toBeGreaterThanOrEqual(INGEST_PROVIDER_WAIT_MS * 2 ** (n - 1));
      expect(wait).toBeLessThan(INGEST_PROVIDER_WAIT_MS * 2 ** (n - 1) + 60_000);
    }
    expect(before).toBeLessThanOrEqual(Date.now());
    expect(await failIngest(storage, await item(), timeout, ingestFailure(timeout))).toBe('dead');
    expect((await state(id)).state).toBe('dead');
  });
});

describe('memory_process queue: timeout in a brain job', () => {
  it('a timeout backs off the routine tier; while the tier is healthy it is charged to the entry, on a continuing timeout the entry is not burned', async () => {
    resetModelBudgets();
    const { storage, control, state } = await setup('tier');
    const a = (await enqueueIngest(storage, 'First long conversation text; Acme backups are taken at night.', 'client'))!;
    const b = (await enqueueIngest(storage, 'Second conversation text; the Globex site is on Dokploy.', 'client'))!;
    const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw timeoutError(); }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now() + 11 * 60_000;
    vi.setSystemTime(t0);
    // First timeout: the tier was healthy → charged to the entry, the tier backs off
    const first = await control.work(true);
    expect(first).toMatchObject({ job: 'ingest', ingest: 'retry' });
    const charged = first.episodeId === a.id ? a.id : b.id;
    const other = charged === a.id ? b.id : a.id;
    expect(Number((await state(charged)).attempts)).toBe(1);
    expect((await control.view()).brain.backoff.routine).not.toBeNull();
    // While the tier is backing off a pending entry is not tried
    await control.work(true);
    expect(Number((await state(other)).attempts ?? 0)).toBe(0);
    // Backoff is over but the last routine call was also a timeout: the model is slow for everyone, the entry is not burned
    vi.setSystemTime(t0 + 6 * 60_000);
    const second = await control.work(true);
    expect(second).toMatchObject({ job: 'ingest', episodeId: other, ingest: 'wait' });
    expect(Number((await state(other)).attempts ?? 0)).toBe(0);
  });
});

describe('memory_process queue: answered from the cache', () => {
  it('if a pending entry is processed from the cache the entry finishes; tier health and the budget do not change, the event is recorded without a model', async () => {
    const { control, storage, state } = await setup('cache');
    const body = 'Alex uses Appwrite in the Tracker project.';
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [] }) : new Response('', { status: 404 }))));
    const a = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body, meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo });
    expect(await control.work(false)).toMatchObject({ job: 'ingest', mode: 'ai' });
    expect((await state(a.id)).state).toBe('done');
    const b = await storage.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body, meta: { tool: 'memory_process' }, state: 'new', occurredAt: hourAgo });
    const health = vi.spyOn(control as unknown as { noteOutcome: (...a: unknown[]) => void }, 'noteOutcome');
    expect(await control.work(false)).toMatchObject({ job: 'ingest', cached: true, model: null });
    expect((await state(b.id)).state).toBe('done');
    expect(health).not.toHaveBeenCalled();
    expect((await control.view()).brain.callsLastHour).toBe(1);
    const events = await control.history();
    expect(events.find((e) => e.operation === 'process-cache')).toMatchObject({ ok: true, model: null });
    expect(events.filter((e) => e.operation === 'process')).toHaveLength(1);
  });
});
