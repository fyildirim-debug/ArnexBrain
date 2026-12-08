import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { FileStore } from '../store/file.js';
import { RowStoreError, W, type RowStore } from '../store/rows.js';
import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3, V3_TABLES } from '../store/schema.js';
import type { Store } from '../store/types.js';
import { EpisodeLog, episodeHash, hashFieldsOf } from './episodes.js';
import { AppendQueue } from './queue.js';
import { StorageV3, attachStorage } from './v3.js';
import { requestModelJson, resetModelBudgets, type AttemptRecord } from '../memory/json-client.js';
import { Ledger, ledgerCost } from './ledger.js';
import { formatEvent } from '../memory/journal.js';
import { nextIngest } from './ingest.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-evidence-'));
afterAll(() => rmTemp(dir));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const kinds: Array<[string, () => Promise<Store>]> = [
  ['FileStore', async () => {
    const s = new FileStore(path.join(dir, `e-${Math.random().toString(36).slice(2)}.json`));
    await s.init();
    return s;
  }],
  ['AppwriteStore (fake REST)', async () => fakeAppwrite().store()],
];

async function ready(store: Store): Promise<void> {
  const r = await store.rows.ensureSchema(V3_TABLES, [{ table: MEMORIES_TABLE, columns: MEMORIES_V3_COLUMNS }]);
  expect(r.ok).toBe(true);
}

const fastQueue = () => new AppendQueue({ interactiveDelays: [1, 1, 1], backoffMs: () => 1 });

describe.each(kinds)('evidence log: %s', (_name, make) => {
  it('writer chain: writer-start anchor, consecutive sequence, digest and previous-digest link', async () => {
    const store = await make();
    await ready(store);
    const a = new EpisodeLog(store.rows, 'aaaaaaaaaaaa', fastQueue());
    await a.start();
    const r1 = await a.appendNow({ kind: 'mcp-memory', source: 'mcp', actor: 'claude', body: '{"text":"fact"}', meta: { tool: 'memory_save' } });
    const r2 = await a.append({ kind: 'journal', source: 'mcp', actor: 'claude', body: 'x'.repeat(10), state: 'new' });
    expect([r1.seq, r2.seq]).toEqual([1, 2]);
    expect(r1.id).toBe('aaaaaaaaaaaa-0000000001');
    // Second process: anchors on the last evidence row
    const b = new EpisodeLog(store.rows, 'bbbbbbbbbbbb', fastQueue());
    await b.start();
    const rows = await store.rows.list(V3.episodes, { order: [['$sequence', 'asc']], limit: 10 });
    expect(rows.map((r) => [r.writerId, r.seq])).toEqual([['aaaaaaaaaaaa', 0], ['aaaaaaaaaaaa', 1], ['aaaaaaaaaaaa', 2], ['bbbbbbbbbbbb', 0]]);
    expect(rows[0]!.prevHash).toBe('0'.repeat(64));
    expect(rows[1]!.prevHash).toBe(rows[0]!.hash);
    expect(rows[3]!.prevHash).toBe(rows[2]!.hash);
    for (const r of rows) expect(episodeHash(hashFieldsOf(r))).toBe(r.hash);
    const ep = await a.get(r1.id);
    expect(ep).toMatchObject({ kind: 'mcp-memory', body: '{"text":"fact"}', meta: { tool: 'memory_save' }, state: 'na' });
    // The body is sealed in the store
    expect(String(rows[1]!.body)).not.toContain('fact');
    // Mutable fields are not part of the digest
    await a.setState(r2.id, { state: 'done', attempts: 2 });
    const after = (await store.rows.get(V3.episodes, r2.id))!;
    expect(episodeHash(hashFieldsOf(after))).toBe(after.hash);
  });

  it('lost reply: a 409 with the same digest is success; if a foreign row occupies the slot it is adopted and the sequence advances', async () => {
    const store = await make();
    await ready(store);
    let lose = 1;
    const lossy: RowStore = Object.create(store.rows) as RowStore;
    lossy.create = async (t, id, data) => {
      const row = await store.rows.create(t, id, data);
      if (t === V3.episodes && lose-- > 0) throw new Error('fetch failed: connection lost');
      return row;
    };
    const log = new EpisodeLog(lossy, 'cccccccccccc', fastQueue());
    await log.start(); // writer-start was written but the reply was lost → retry 409 → same digest → success
    const r = await log.appendNow({ kind: 'panel-memory', source: 'panel', actor: 'alex@example.com', body: '{}' });
    expect(r.seq).toBe(1);
    expect(await store.rows.count(V3.episodes, [W.eq('writerId', 'cccccccccccc')])).toBe(2);
    // Another write took this id: it is adopted, the next id is written
    await store.rows.create(V3.episodes, 'cccccccccccc-0000000002', { writerId: 'cccccccccccc', seq: 2, kind: 'journal', hash: 'f'.repeat(64) });
    const next = await log.appendNow({ kind: 'journal', source: 'mcp', actor: 'x', body: 'y' });
    expect(next).toMatchObject({ id: 'cccccccccccc-0000000003', seq: 3 });
    expect((await store.rows.get(V3.episodes, next.id))!.prevHash).toBe('f'.repeat(64));
  });

  it('outage: a background evidence row waits in the buffer and is written; an interactive one raises an error if it cannot be written within the wait time', async () => {
    const store = await make();
    await ready(store);
    let down = 3;
    const flaky: RowStore = Object.create(store.rows) as RowStore;
    flaky.create = async (t, id, data) => {
      if (t === V3.episodes && down > 0) {
        down--;
        throw new RowStoreError(503, 'general_server_error', 'Service Unavailable');
      }
      return store.rows.create(t, id, data);
    };
    const log = new EpisodeLog(flaky, 'dddddddddddd', fastQueue());
    await log.start();
    const r = await log.append({ kind: 'journal', source: 'mcp', actor: 'x', body: 'written during the outage' });
    expect(r.seq).toBe(1);
    expect(await log.queue.flush(100)).toBe(true);
    // Permanent outage: an interactive append is rejected within the short wait time
    flaky.create = async () => { throw new RowStoreError(503, 'general_server_error', 'down'); };
    await expect(log.appendNow({ kind: 'mcp-memory', source: 'mcp', actor: 'x', body: '{}' }, 50)).rejects.toThrow('could not be written');
    // A permanent client error (400) does not clog the queue
    const bad = new EpisodeLog(store.rows, 'eeeeeeeeeeee', fastQueue());
    await bad.start();
    await expect(bad.append({ kind: 'k'.repeat(30), source: 'mcp', actor: 'x', body: '' })).rejects.toThrow();
    expect((await bad.append({ kind: 'journal', source: 'mcp', actor: 'x', body: 'next' })).seq).toBe(1);
  });

  it('a body over 512 KiB is split into chunk rows and read back joined', async () => {
    const store = await make();
    await ready(store);
    const log = new EpisodeLog(store.rows, 'ffffffffffff', fastQueue());
    await log.start();
    const body = 'é'.repeat(300_000); // 600 KB
    const r = await log.appendNow({ kind: 'ingest', source: 'mcp', actor: 'x', body, state: 'new' });
    const parts = await store.rows.list(V3.episodes, { where: [W.eq('parentId', r.id)], limit: 10 });
    expect(parts).toHaveLength(1);
    expect((await log.get(r.id))!.body).toBe(body);
    expect((await log.list([W.eq('kind', 'ingest')], { limit: 10 })).map((x) => x.$id)).toEqual([r.id]);
  });
});

describe('model ledger', () => {
  it('a record on every attempt exit: success, 429, timeout, truncation, content error; pool cost', async () => {
    resetModelBudgets();
    const recs: AttemptRecord[] = [];
    const cfg = (model = 'glm-5.3') => ({ apiKey: 'k', endpoint: 'https://m.test', model, onAttempt: (r: AttemptRecord) => recs.push(r) });
    const ok = (content: string, finish = 'stop') => new Response(JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens_details: { reasoning_tokens: 50 } }, choices: [{ finish_reason: finish, message: { content } }] }));
    // 429 → retry → success
    const seq = [new Response('', { status: 429, headers: { 'retry-after': '0' } }), ok('{"a":1}')];
    await requestModelJson(cfg(), [{ role: 'user', content: 'x' }], (async () => seq.shift()!) as typeof fetch);
    expect(recs.map((r) => [r.attempt, r.ok, r.errorClass, r.httpStatus])).toEqual([[0, false, 'http_429', 429], [1, true, null, 200]]);
    expect(recs[1]).toMatchObject({ inTok: 1000, outTok: 200, cachedTok: 400, reasoningTok: 50, finishReason: 'stop', model: 'glm-5.3' });
    expect(recs[0]!.callId).toBe(recs[1]!.callId);
    // Truncation and content error
    recs.length = 0;
    const seq2 = [ok('{"a":', 'length'), ok('broken')];
    await expect(requestModelJson(cfg(), [{ role: 'user', content: 'x' }], (async () => seq2.shift()!) as typeof fetch)).rejects.toThrow();
    expect(recs.map((r) => r.errorClass)).toEqual(['truncated', 'content']);
    // Timeout
    recs.length = 0;
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    await expect(requestModelJson(cfg(), [{ role: 'user', content: 'x' }], (async () => { throw timeout; }) as typeof fetch)).rejects.toThrow();
    expect(recs.map((r) => r.errorClass)).toEqual(['timeout', 'timeout']);
    // Pool cost: glm-5.3 monthly $15 → multiplier 4
    const cost = ledgerCost('glm-5.3', 1000, 200);
    expect(cost.listUsd).toBeCloseTo((1000 * 1.4 + 200 * 4.4) / 1e6, 10);
    expect(cost.poolUsd).toBeCloseTo(cost.listUsd! * 4, 10);
    expect(ledgerCost('unknown-model', 10, 10)).toEqual({ listUsd: null, poolUsd: null, priced: false });
  });
});

describe.each(kinds)('model ledger retention (%s)', (_name, make) => {
  it('prune removes rows older than the cut-off and keeps the rest', async () => {
    const store = await make();
    await ready(store);
    const ledger = new Ledger(store.rows, 'aaaaaaaaaaaa', fastQueue());
    const rec = (i: number) => ({ callId: `c${i}`, model: 'glm-5.3', requestedModel: 'glm-5.3', attempt: 0, inTok: 10, outTok: 5, cachedTok: null, reasoningTok: null, ms: 10, httpStatus: 200, ok: true, finishReason: 'stop', errorClass: null });
    for (let i = 0; i < 5; i++) await ledger.add(rec(i));
    const rows = await store.rows.list(V3.ledger, { where: [], limit: 100 });
    expect(rows).toHaveLength(5);
    const day = 86_400_000;
    const ages = [400, 120, 91, 89, 0];
    for (const [i, r] of rows.entries()) await store.rows.update(V3.ledger, r.$id, { at: new Date(Date.now() - ages[i]! * day).toISOString() });
    expect(await ledger.prune(90)).toBe(3);
    const left = await store.rows.list(V3.ledger, { where: [], limit: 100 });
    expect(left).toHaveLength(2);
    expect(await ledger.prune(90)).toBe(0);
  });
});

describe('v3 active services', () => {
  const setup = async (name: string) => {
    const store = new FileStore(path.join(dir, `${name}.json`));
    await store.init();
    const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
    expect(await storage.activate()).toBe(true);
    const { MemoryService } = await import('../memory/service.js');
    const { MemoryAiControl } = await import('../memory/control.js');
    const { VaultService } = await import('../vault/service.js');
    const { KnowledgeService } = await import('../knowledge/service.js');
    const { knowledgeSkill } = await import('../knowledge/skill.js');
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
    const control = new MemoryAiControl(store, memory, vault);
    const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, control.ai);
    const call = async (tool: string, input: Record<string, unknown>) => {
      const r = await skill.handlers.get(tool)!(input, { clientId: 'claude-desktop' });
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(r.text) as Record<string, unknown>;
      } catch {
        data = { message: r.text };
      }
      return { ok: r.ok, data };
    };
    const episodes = async (kind: string) => Promise.all((await storage.episodes.list([W.eq('kind', kind)], { limit: 500 })).map((r) => storage.episodes.open(r)));
    return { store, storage, memory, control, call, episodes };
  };
  const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));

  it('memory_save/_update/_delete write evidence and return episodeId; a rejected operation gets rejected evidence', async () => {
    const { call, episodes } = await setup('mcp-evidence');
    const saved = await call('memory_save', { text: 'Alex runs the Dokploy panel at deploy.example.com.', key: 'dokploy-address', category: 'infrastructure' });
    expect(saved.ok).toBe(true);
    expect(saved.data.episodeId).toMatch(/^[0-9a-f]{12}-[0-9a-f]{10}$/);
    const upd = await call('memory_update', { id: 'dokploy-address', text: 'The Dokploy panel is at deploy.example.com.' });
    expect(upd.data.episodeId).toBeTruthy();
    const secret = await call('memory_save', { text: 'Server password: password=Sup3rSecretValue!2026', key: 'password' });
    expect(secret.ok).toBe(false);
    const del = await call('memory_delete', { ids: ['dokploy-address'] });
    expect(del.data.episodeId).toBeTruthy();
    const eps = await episodes('mcp-memory');
    expect(eps.map((e) => [e.meta.tool, e.state])).toEqual([['memory_save', 'na'], ['memory_update', 'na'], ['memory_save', 'rejected'], ['memory_delete', 'na']]);
    expect(eps.every((e) => e.actor === 'claude-desktop')).toBe(true);
    // A secret is not written to evidence in plain text
    expect(eps[2]!.body).not.toContain('Sup3rSecretValue');
  });

  it('panel changes write panel-memory evidence (actor e-mail); a rejected request is rejected', async () => {
    const { store, memory, control, episodes } = await setup('panel-evidence');
    const { memoryRoutes } = await import('../routes/memory.js');
    const { encrypt } = await import('../crypto.js');
    const app = memoryRoutes({ store, memory, memoryAiControl: control });
    const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 60_000 }))}`;
    const post = await app.request('/api/memory', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'panel-fact', text: 'A fact added from the panel.' }) });
    expect(post.status).toBe(201);
    const bad = await app.request('/api/memory', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: '' }) });
    expect(bad.status).toBe(400);
    const del = await app.request('/api/memory/panel-fact', { method: 'DELETE', headers: { cookie } });
    expect(del.status).toBe(200);
    const eps = await episodes('panel-memory');
    expect(eps.map((e) => [e.meta.tool, e.state, e.actor])).toEqual([['create', 'na', 'alex@example.com'], ['create', 'rejected', 'alex@example.com'], ['delete', 'na', 'alex@example.com']]);
  });

  it('memory_process: if the model is unavailable the entry is not lost (queued), then the brain job reprocesses it', async () => {
    const { control, call, episodes, memory } = await setup('ingest-queue');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503, headers: { 'retry-after': '0' } })));
    const r = await call('memory_process', { text: 'Alex decided to use Appwrite for his new project Tracker.' });
    expect(r.data).toMatchObject({ mode: 'fallback', queued: true });
    const id = String(r.data.episodeId);
    // If the same text arrives again within 24 hours the same evidence is used
    expect((await call('memory_process', { text: 'Alex decided to use Appwrite for his new project Tracker.' })).data.episodeId).toBe(id);
    expect((await episodes('ingest')).map((e) => e.state)).toEqual(['new']);
    // After 10 minutes the brain job retries: the model works now
    const at = Date.now() + 11 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(at);
    vi.stubGlobal('fetch', vi.fn(async () => chat({ actions: [{ action: 'create', key: 'tracker-appwrite', text: 'The Tracker project uses Appwrite.', category: 'project', evidence: 'decided to use Appwrite for his new project Tracker', confidence: 0.95 }] })));
    const job = await control.work(false);
    expect(job.job).toBe('ingest');
    expect((await episodes('ingest')).map((e) => e.state)).toEqual(['done']);
    expect((await memory.get('tracker-appwrite')).text).toBe('The Tracker project uses Appwrite.');
    // The plan evidence points to the entry and version writes are made in this context
    const plans = await episodes('ai-plan');
    expect(plans.at(-1)!.meta).toMatchObject({ operation: 'process', inputs: [id] });
  });

  it('memory_process: neither a second request with the same text nor the brain job\'s turn reprocesses an entry being processed (lease)', async () => {
    const { storage, call, episodes } = await setup('ingest-lease');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let proposals = 0;
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (!init?.body) return new Response('', { status: 404 });
      proposals++;
      await gate;
      return chat({ actions: [] });
    }));
    const text = 'Alex set up a new cache layer for Acme.';
    const first = call('memory_process', { text });
    await vi.waitFor(() => expect(proposals).toBe(1));
    // While the first request waits on the model the same text arrives again: the same entry, not processed a second time
    const second = await call('memory_process', { text });
    expect(second.data).toMatchObject({ mode: 'fallback', queued: true });
    expect(String(second.data.note)).toContain('being processed right now');
    // The brain job's turn: even if the entry looks old enough it does not queue while the lease is running
    expect(await nextIngest(storage, -1)).toBeNull();
    release();
    const done = await first;
    expect(done.data).toMatchObject({ mode: 'ai', episodeId: second.data.episodeId });
    expect(proposals).toBe(1);
    expect((await episodes('ingest')).map((e) => e.state)).toEqual(['done']);
  });

  it('journal v3: 200 events are kept without dropping; the prompt text equals the old one; success is done, a content error 3 times → dead', async () => {
    const { control } = await setup('journal');
    for (let i = 0; i < 200; i++) await control.journal.add({ at: new Date(Date.now() + i).toISOString(), skill: 'dokploy', tool: 'deploy', ok: true, args: `{"n":${i}}`, result: 'ok '.repeat(300), client: 'test', full: { argsPreview: `{"n":${i}}`, resultPreview: 'ok '.repeat(300) } });
    expect(await control.journal.stats()).toMatchObject({ pending: 200, dropped: 0 });
    const batch = await control.journal.take(25);
    expect(batch).toHaveLength(25);
    expect(batch[0]!.result.length).toBe(500);
    const legacy = { at: batch[0]!.at, skill: 'dokploy', tool: 'deploy', ok: true, args: '{"n":0}', result: ('ok '.repeat(300)).slice(0, 500), client: 'test' };
    expect(formatEvent(batch[0]!)).toBe(formatEvent(legacy));
    await control.journal.complete(batch.slice(0, 5));
    expect((await control.journal.stats()).pending).toBe(195);
    for (let n = 0; n < 3; n++) await control.journal.fail(batch.slice(5, 7).map((e) => ({ ...e, attempts: n })), 'bad reply');
    expect(await control.journal.stats()).toMatchObject({ pending: 193, dead: 2 });
    const dead = await control.journal.dead();
    expect(dead.map((d) => d.events[0]!.attempts)).toEqual([3, 3]);
  });

  it('pace takes the per-call cost from the ledger (with a safety margin); with too few samples it falls back to the default', async () => {
    const { control, storage } = await setup('ledger-pace');
    const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
    // Weekly 0% / 4 days, monthly 4% / 3 days: the budget is plentiful, the rate hits the ceiling (60 per hour)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ usage: { weekly: { status: 'ok', percent: 0, resetsAt: soon(4 * 86_400_000) }, monthly: { status: 'ok', percent: 4, resetsAt: soon(3 * 86_400_000) } } }))));
    const add = (i: number, ok = true) => storage.ledger.add({ callId: `c${i}`, model: 'mimo-v2.6-flash', requestedModel: 'mimo-v2.6-flash', attempt: 0, inTok: ok ? 2000 : null, outTok: ok ? 500 : null, cachedTok: null, reasoningTok: null, ms: 1000, httpStatus: ok ? 200 : null, ok, finishReason: ok ? 'stop' : null, errorClass: ok ? null : 'timeout', tier: 'routine' });
    // 20 successful calls are not enough: no measurement, default cost
    for (let i = 0; i < 20; i++) void add(i);
    await storage.queue.flush(1000);
    await control.refreshPace(true);
    expect((await control.view()).brain.pace!.reason).toContain('(default)');
    // 40 successful + 5 unpriced timeouts: (2000 × 0.14 + 500 × 0.28) / 1e6 = $0.00042 → ×1.25 = $0.000525
    for (let i = 20; i < 40; i++) void add(i);
    for (let i = 40; i < 45; i++) void add(i, false);
    await storage.queue.flush(1000);
    expect(await storage.ledger.recentCost()).toMatchObject({ ok: 40, attempts: 45 });
    await control.refreshPace(true);
    const pace = (await control.view()).brain.pace!;
    expect(pace.reason).toContain('(ledger)');
    // The per-call cost is written with 5 digits (not rounded to $0.001)
    expect(pace.reason).toMatch(/~\$0\.0005\d \(ledger\)/);
    expect(pace.usdPerCall).toBeCloseTo(0.000525, 6);
    expect(pace.perHour).toBe(60);
    // Model benchmark rows do not enter the brain's per-call cost (they show in the panel summary)
    for (let i = 45; i < 55; i++) void storage.ledger.add({ callId: `b${i}`, model: 'mimo-v2.6-pro', requestedModel: 'mimo-v2.6-pro', attempt: 0, inTok: 5000, outTok: 2000, cachedTok: null, reasoningTok: null, ms: 1000, httpStatus: 200, ok: true, finishReason: 'stop', errorClass: null, tier: 'bench' });
    await storage.queue.flush(1000);
    expect(await storage.ledger.recentCost()).toMatchObject({ ok: 40, attempts: 45 });
    expect((await storage.ledger.summary()).calls24h).toBe(55);
  });

  it('the ledger summary is read incrementally: 30 days on the first call, then only new rows; concurrent requests wait for the same read', async () => {
    const { storage } = await setup('ledger-incremental');
    const add = (i: number) => storage.ledger.add({ callId: `c${i}`, model: 'glm-5.3-flash', requestedModel: 'glm-5.3-flash', attempt: 0, inTok: 1000, outTok: 200, cachedTok: null, reasoningTok: null, ms: 1000, httpStatus: 200, ok: true, finishReason: 'stop', errorClass: null, tier: 'heavy' });
    for (let i = 0; i < 3; i++) void add(i);
    await storage.queue.flush(1000);
    const list = vi.spyOn(storage.rows, 'list');
    const [x, y] = await Promise.all([storage.ledger.summary(), storage.ledger.summary()]);
    expect(x).toEqual(y);
    expect(x.calls24h).toBe(3);
    const per = (1000 * 0.15 + 200 * 0.5) / 1e6;
    expect(x.poolUsd30d).toBeCloseTo(3 * per, 9);
    const firstReads = list.mock.calls.filter(([t]) => t === V3.ledger).length;
    expect(firstReads).toBe(1);
    for (let i = 3; i < 5; i++) void add(i);
    await storage.queue.flush(1000);
    const z = await storage.ledger.summary();
    expect(z.calls24h).toBe(5);
    expect(z.poolUsd30d).toBeCloseTo(5 * per, 9);
    // The second read asks only for what comes after the last row read
    const second = list.mock.calls.filter(([t]) => t === V3.ledger).at(-1)![1] as { where: Array<{ op: string }> };
    expect(second.where[0]!.op).toBe('greaterThan');
  });

  it('brain events are evidence rows; the ledger writes every attempt and the panel summary arrives', async () => {
    const { control, memory, storage } = await setup('event-ledger');
    await memory.save({ key: 'alpha', text: 'Deployment is used in the Alpha project.', category: 'project' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ usage: { prompt_tokens: 900, completion_tokens: 100 }, choices: [{ finish_reason: 'stop', message: { content: '{"actions":[]}' } }] }))));
    await control.save({ ...(await control.settings.get()), model: 'glm-5.3-flash' });
    await control.organize();
    const history = await control.history();
    expect(history.map((h) => h.operation)).toEqual(['organize', 'settings']);
    await storage.queue.flush(1000);
    const ledger = await storage.rows.list(V3.ledger, { limit: 10 });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ model: 'glm-5.3-flash', ok: true, inTok: 900, outTok: 100, session: 'organize', priced: true });
    const view = await control.view() as unknown as { ledger: { calls24h: number; okRate: number }; storage: { active: boolean } };
    expect(view.storage.active).toBe(true);
    expect(view.ledger).toMatchObject({ calls24h: 1, okRate: 1 });
  });
});
