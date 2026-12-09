import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { encrypt } from '../crypto.js';
import { REDACTED } from '../redact.js';
import { DISCARD_TTL_MS, REVIEW_LIMIT, REVIEW_TTL_MS, ReviewQueue, matchesSnapshot, recordHash, sameRecord, sanitizeAction, type ReviewItem } from './review.js';
import type { MemoryEntry } from './service.js';
import { rmTemp } from '../test/tmp.js';

let dir: string, store: SqliteStore, queue: ReviewQueue;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-review-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  queue = new ReviewQueue(store);
});
afterEach(() => { vi.useRealTimers(); rmTemp(dir); });

const entry = (key: string, text: string, revision = 1): MemoryEntry => ({ id: `id-${key}`, key, text, category: 'fact', project: null, tags: [], pinned: false, source: 'mcp', revision, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' });
const proposal = (n: number, involved = [entry(`entry-${n}`, `Text of entry ${n}.`)]) => ({
  mode: 'organize', proposer: 'glm-5.3-flash', proposerFamily: 'zhipu', reason: 'no approver model from a different family',
  verdict: { model: null, family: null, approve: false, lossless: false, confidence: 0, reason: 'no approver model from a different family' },
  action: { action: 'update', targetKey: `entry-${n}`, text: `New text of entry ${n}.`, category: 'fact', confidence: 0.95, reason: 'correction' },
  involved,
});

it('keeps the newest 100 proposals; older ones are dropped', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.parse('2026-09-24T10:00:00Z');
  const ids: string[] = [];
  for (let i = 0; i < REVIEW_LIMIT + 5; i++) {
    vi.setSystemTime(start + i * 1000);
    ids.push((await queue.add(proposal(i))).id);
  }
  const items = await queue.list();
  expect(items).toHaveLength(REVIEW_LIMIT);
  // Newest first; the first five (oldest) proposals were dropped
  expect(items[0]!.id).toBe(ids.at(-1));
  expect(items.map((i) => i.id)).not.toContain(ids[4]);
  expect(items.map((i) => i.id)).toContain(ids[5]);
  expect(await store.listSecrets('memory-ai-review')).toHaveLength(REVIEW_LIMIT);
});

it('drops proposals older than 30 days on read and deletes their rows', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-08-01T10:00:00Z'));
  await queue.add(proposal(1));
  vi.setSystemTime(Date.parse('2026-08-20T10:00:00Z'));
  const recent = await queue.add(proposal(2));
  vi.setSystemTime(Date.parse('2026-09-01T10:00:01Z'));
  expect((await queue.list()).map((i) => i.id)).toEqual([recent.id]);
  expect(await store.listSecrets('memory-ai-review')).toHaveLength(1);
  expect(await queue.count()).toBe(1);
});

it('does not queue the same proposal twice; once the entry revision changes it is a new proposal', async () => {
  const a = await queue.add(proposal(1));
  const b = await queue.add(proposal(1));
  expect(b.id).toBe(a.id);
  const c = await queue.add(proposal(1, [entry('entry-1', 'Text of entry 1.', 2)]));
  expect(c.id).not.toBe(a.id);
  expect(await queue.count()).toBe(2);
});

it('stores encrypted, redacts secret values and drops unknown fields', async () => {
  const p = proposal(1, [entry('acme', 'The Acme panel is at acme.example.com.')]);
  const item = await queue.add({ ...p, action: { ...p.action, reason: 'api_key=abcdefghijklmnop1234 leaked', vaultIds: ['x'], evil: 'y', text: '  The Acme   panel\n has a new address. ' } as never });
  const raw = (await store.listSecrets('memory-ai-review'))[0]!.value;
  expect(raw).not.toContain('Acme');
  expect(raw).not.toContain('abcdefghijklmnop1234');
  const stored = (await queue.get(item.id))!;
  expect(stored.action.reason).not.toContain('abcdefghijklmnop1234');
  expect(stored.action.reason).toContain(REDACTED);
  expect(stored.action.text).toBe('The Acme panel has a new address.');
  expect(Object.keys(stored.action).sort()).toEqual(['action', 'category', 'confidence', 'reason', 'targetKey', 'text']);
  expect(stored.involved).toEqual([{ id: 'id-acme', key: 'acme', revision: 1, updatedAt: '2026-09-01T00:00:00.000Z', hash: recordHash(p.involved[0]!), text: 'The Acme panel is at acme.example.com.', category: 'fact', project: null }]);
  expect(stored.proposer).toEqual({ model: 'glm-5.3-flash', family: 'zhipu' });
  // Duplicates are removed before the limit applies; more than 4 source keys after that are refused, not truncated
  expect(sanitizeAction({ action: 'merge', sourceKeys: ['a', 7, 'a', 'b', 'b', 'c', 'd'], confidence: '0.97' })).toEqual({ action: 'merge', sourceKeys: ['a', 'b', 'c', 'd'], confidence: 0.97 });
  expect(() => sanitizeAction({ action: 'merge', sourceKeys: ['a', 7, 'b', 'c', 'd', 'e'], confidence: '0.97' })).toThrow('at most 4');
});

it('take: the proposal stays in the queue when the operation throws and leaves it on success. A broken row is skipped, not deleted', async () => {
  const item = await queue.add(proposal(1));
  await expect(queue.take(item.id, async () => { throw new Error('it failed'); })).rejects.toThrow('it failed');
  expect(await queue.get(item.id)).not.toBeNull();
  expect(await queue.take('f'.repeat(32), async () => 1)).toBeNull();
  expect((await queue.take(item.id, async () => 'done'))?.value).toBe('done');
  expect(await queue.count()).toBe(0);
  await store.putSecret('memory-ai-review', 'a'.repeat(32), encrypt('broken'));
  expect(await queue.list()).toEqual([]);
  expect(await store.getSecret('memory-ai-review', 'a'.repeat(32))).not.toBeNull();
});

it('drops the proposals that carry the text of a permanently deleted fact', async () => {
  await queue.add(proposal(1));
  const keep = await queue.add(proposal(2));
  expect(await queue.forget({ id: 'id-entry-1', key: 'entry-1' })).toBe(1);
  expect((await queue.list()).map((i) => i.id)).toEqual([keep.id]);
});

it('on a permanent delete, proposals are dropped by id or by key (involved entry or action key)', async () => {
  const a = await queue.add(proposal(1));
  const b = await queue.add({ ...proposal(2), action: { action: 'delete', targetKey: 'entry-2', replacementKey: 'entry-9', confidence: 0.99, reason: 'newer' } });
  const keep = await queue.add(proposal(3));
  // The id differs (e.g. it was deleted by key), the key matches
  expect(await queue.forget({ id: 'another-id', key: 'entry-1' })).toBe(1);
  // A key that occurs only in the action (the replacement entry) drops it too
  expect(await queue.forget({ id: 'none', key: 'entry-9' })).toBe(1);
  expect((await queue.list()).map((i) => i.id)).toEqual([keep.id]);
  expect([a.id, b.id]).not.toContain(keep.id);
});

it('keys are not truncated: a proposal whose key exceeds 200 characters or changes under redaction is not queued', async () => {
  const long = 'k'.repeat(201);
  for (const action of [{ action: 'update', targetKey: long, text: 'x', confidence: 0.9 }, { action: 'merge', targetKey: 'a', sourceKeys: [long], text: 'x', confidence: 0.99 }, { action: 'delete', targetKey: 'a', replacementKey: 'b  c', confidence: 0.99 }]) {
    expect(() => sanitizeAction(action)).toThrow('was not queued');
    await expect(queue.add({ ...proposal(1), action })).rejects.toThrow('was not queued');
    await expect(queue.known({ action, involved: [] })).rejects.toThrow('was not queued');
  }
  expect(sanitizeAction({ action: 'update', targetKey: 'k'.repeat(200) }).targetKey).toHaveLength(200);
  expect(await queue.count()).toBe(0);
});

it('knows a waiting and a discarded proposal; a discarded proposal is not queued again for at least 60 days', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z'));
  const p = proposal(1);
  expect(await queue.known(p)).toBeNull();
  const item = await queue.add(p);
  expect(await queue.known(p)).toEqual({ state: 'pending', id: item.id });
  // Reason and confidence are not part of the fingerprint: the same change is the same proposal
  expect(await queue.known({ ...p, action: { ...p.action, reason: 'another reason', confidence: 0.99 } })).toEqual({ state: 'pending', id: item.id });
  expect((await queue.discard(item.id))?.item.id).toBe(item.id);
  expect(await queue.count()).toBe(0);
  expect(await queue.known(p)).toEqual({ state: 'discarded' });
  await expect(queue.add(p)).rejects.toThrow('was discarded before');
  // Once the entry changes (content hash) it is a new proposal
  expect(await queue.known(proposal(1, [{ ...entry('entry-1', 'Text of entry 1.'), category: 'decision' }]))).toBeNull();
  vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z') + REVIEW_TTL_MS + 1000);
  expect(await queue.known(p)).toEqual({ state: 'discarded' });
  vi.setSystemTime(Date.parse('2026-09-01T10:00:00Z') + DISCARD_TTL_MS + 1000);
  expect(await queue.known(p)).toBeNull();
  expect(await queue.discard('f'.repeat(32))).toBeNull();
});

it('reports the proposals dropped because of the limit or their age', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const drops: Array<[number, string]> = [];
  queue.onDrop = (items, why) => drops.push([items.length, why]);
  const start = Date.parse('2026-09-01T10:00:00Z');
  for (let i = 0; i < REVIEW_LIMIT + 2; i++) {
    vi.setSystemTime(start + i * 1000);
    await queue.add(proposal(i));
  }
  expect(drops).toEqual([[1, 'limit of the newest 100 proposals'], [1, 'limit of the newest 100 proposals']]);
  vi.setSystemTime(start + REVIEW_TTL_MS + 10_000);
  expect(await queue.count()).toBe(REVIEW_LIMIT - 8);
  expect(drops.at(-1)).toEqual([8, 'older than 30 days']);
});

it('returns success with a warning when the apply succeeded but the proposal row could not be deleted', async () => {
  const item = await queue.add(proposal(1));
  const del = vi.spyOn(store, 'deleteSecret').mockRejectedValueOnce(new Error('the store is busy'));
  const done = await queue.take(item.id, async () => 'applied');
  expect(done?.value).toBe('applied');
  expect(done?.warning).toContain('could not be removed from the queue');
  del.mockRestore();
});

it('the entry comparison also catches a content change that does not bump the revision', () => {
  const e = entry('entry', 'Text.');
  const snap: ReviewItem['involved'][number] = { id: e.id, key: e.key, revision: 1, updatedAt: e.updatedAt, hash: recordHash(e), text: e.text, category: e.category, project: null };
  expect(matchesSnapshot(e, snap)).toBe(true);
  expect(sameRecord(e, { ...e })).toBe(true);
  for (const change of [{ category: 'decision' }, { project: 'Acme' }, { tags: ['important'] }, { pinned: true }, { updatedAt: '2026-09-02T00:00:00.000Z' }]) {
    expect(matchesSnapshot({ ...e, ...change }, snap), JSON.stringify(change)).toBe(false);
    expect(sameRecord({ ...e, ...change }, e), JSON.stringify(change)).toBe(false);
  }
  // An old-format snapshot (without a hash) cannot be verified
  expect(matchesSnapshot(e, { ...snap, hash: undefined } as never)).toBe(false);
});
