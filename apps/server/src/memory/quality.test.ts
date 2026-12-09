import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { MemoryService, type MemoryEntry } from './service.js';
import { quality, weakLast } from './quality.js';
import { withPassive } from './passive.js';
import { rmTemp } from '../test/tmp.js';

const NOW = Date.parse('2026-10-07T09:00:00Z');
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();
const entry = (over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: 'x', key: 'x', text: 'A fact.', category: 'fact', project: null, tags: [], pinned: false, source: 'mcp', revision: 1,
  createdAt: iso(NOW - DAY), updatedAt: iso(NOW - DAY), ...over,
});
const factor = (e: MemoryEntry, u?: { uses: number; lastUsedAt: string }, temporal = false) => Number(quality(e, u, { now: NOW, temporal }).factor.toFixed(3));

describe('entry quality', () => {
  it('moves pinned, verified and used entries forward; unused imports, cold and unverified entries back', () => {
    expect(factor(entry())).toBe(1);
    expect(factor(entry({ pinned: true }))).toBe(1.15);
    expect(factor(entry({ tags: ['verified:2026-10-01'] }))).toBe(1.12);
    // An old verification gets half the share
    expect(factor(entry({ tags: ['verified:2026-06-01'] }))).toBe(1.06);
    // Slight penalty for an unverified entry: the live test usually just had no result
    expect(factor(entry({ tags: ['unverified:2026-10-01'] }))).toBe(0.95);
    // The heat share is small and saturates: 15 uses in the last two weeks is the full share
    expect(factor(entry(), { uses: 15, lastUsedAt: iso(NOW) })).toBe(1.06);
    expect(factor(entry(), { uses: 1000, lastUsedAt: iso(NOW) })).toBe(1.06);
    // An imported reference entry moves back while unused; once used the penalty is lifted
    expect(factor(entry({ tags: ['repo'] }))).toBe(0.85);
    expect(factor(entry({ tags: ['email'] }), { uses: 1, lastUsedAt: iso(NOW) })).toBe(1.015);
    // An entry untouched for more than 90 days; a pinned entry does not go cold
    const old = { createdAt: iso(NOW - 200 * DAY), updatedAt: iso(NOW - 200 * DAY) };
    expect(factor(entry(old))).toBe(0.92);
    expect(factor(entry({ ...old, pinned: true }))).toBe(1.15);
    // Upper bound
    expect(factor(entry({ pinned: true, tags: ['verified:2026-10-01'] }), { uses: 15, lastUsedAt: iso(NOW) })).toBe(1.3);
  });

  it('treats disputed and retired entries as weak; no penalty for a retired entry when the question asks about the past', () => {
    const disputed = quality(entry({ pinned: true, tags: ['disputed:2026-10-01', 'verified:2026-09-01'] }), null, { now: NOW });
    expect(disputed.weak).toBe(true);
    expect(disputed.reasons).toContain('disputed');
    expect(disputed.reasons).not.toContain('verified');
    expect(Number(disputed.factor.toFixed(3))).toBe(0.575);
    const passive = entry({ tags: withPassive([], '2026-03-01', 'system-b') });
    expect(quality(passive, null, { now: NOW })).toMatchObject({ weak: true, factor: 0.35 });
    expect(quality(passive, null, { now: NOW, temporal: true })).toMatchObject({ weak: false, factor: 1 });
    expect(weakLast([1, 2, 3, 4], (n) => n % 2 === 1)).toEqual([2, 4, 1, 3]);
  });
});

describe('query order by quality', () => {
  let dir: string;
  let memory: MemoryService;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-quality-'));
    const store = new SqliteStore(path.join(dir, 'store.db'));
    await store.init();
    memory = new MemoryService(store, { vectorPath: null });
  });
  afterEach(() => rmTemp(dir));

  const today = new Date().toISOString().slice(0, 10);
  const tag = async (key: string, tags: string[]) => { const e = await memory.get(key); await memory.update(e.id, { tags }, 'test'); };
  const QUERY = 'how is the corporate site DNS record kept on Cloudflare';

  it('puts the good entry first and the low-quality one last at equal relevance; relevance still dominates', async () => {
    for (const k of ['a', 'b', 'c', 'd']) await memory.save({ key: `dns-${k}`, text: `The corporate site DNS record is kept on Cloudflare as type ${k.toUpperCase()}.`, category: 'infrastructure' }, 'test');
    await memory.save({ key: 'cf-account', text: 'The Cloudflare account belongs to Alex.', category: 'infrastructure', pinned: true }, 'test');
    // Tags of the same length: the BM25 length norm stays equal across the four entries
    await tag('dns-a', [`disputed:${today}`]);
    await tag('dns-b', [`checked:${today}`]);
    await tag('dns-c', [`verified:${today}`]);
    await tag('dns-d', [`unverified:${today}`]);
    const keys = (await memory.contextFor(QUERY, 8000, { semantic: false })).map((e) => e.key);
    // A pinned entry that matches on a single word does not get ahead of the relevant entries; the
    // disputed entry comes last even though it is among the most relevant
    expect(keys).toEqual(['dns-c', 'dns-b', 'dns-d', 'cf-account', 'dns-a']);
    const bundle = await memory.contextBundle(QUERY, 8000, { track: false });
    expect(bundle.entries.map((e) => e.key).at(-1)).toBe('dns-a');
    expect(bundle.compiledText).toContain(`[dns-a] (infrastructure, updated: `);
    expect(bundle.compiledText).toContain(`CONFLICTS with the live system (${today})`);
    expect(bundle.compiledText.indexOf('[dns-a]')).toBeGreaterThan(bundle.compiledText.indexOf('[cf-account]'));
  });

  it('returns the weak entry that fits the question best despite the penalty, last; a less relevant weak entry only if room is left', async () => {
    // 16 entries carry all but one of the question's terms; the disputed entry carries every term (most relevant)
    // but drops below all of them with the ×0.5 penalty. The filler entries balance the weight of the shared terms.
    for (let i = 0; i < 16; i++) await memory.save({ key: `mirror-${i}`, text: `The mirror server syncs the package repository with rsync, copy ${i}.`, category: 'infrastructure' }, 'test');
    for (let i = 0; i < 6; i++) await memory.save({ key: `filler-${i}`, text: `The nightly maintenance window applies in week ${i}.`, category: 'fact' }, 'test');
    for (let i = 0; i < 20; i++) await memory.save({ key: `noise-${i}`, text: `Unrelated note number ${i}, a different topic.`, category: 'fact' }, 'test');
    await memory.save({ key: 'mirror-nightly', text: 'The mirror server syncs the package repository with rsync nightly.', category: 'infrastructure' }, 'test');
    await tag('mirror-nightly', [`disputed:${today}`]);
    const keys = (await memory.contextFor('mirror server rsync package repository nightly', 8000, { semantic: false })).map((e) => e.key);
    expect(keys).toHaveLength(16);
    expect(keys.at(-1)).toBe('mirror-nightly');
    // The same entry still comes when retired (not a question about the past), last
    const e = await memory.get('mirror-nightly');
    await memory.update(e.id, { tags: withPassive([], '2026-03-01', 'mirror-0') }, 'test');
    expect((await memory.contextFor('mirror server rsync package repository nightly', 8000, { semantic: false })).map((x) => x.key).at(-1)).toBe('mirror-nightly');
  });

  it('ranks an unused imported entry behind a user entry of the same relevance', async () => {
    await memory.save({ key: 'repo-note', text: 'The ExampleVpn repository is deployed automatically from the main branch to the vpn server.', category: 'project', tags: ['repo'] }, 'test');
    await memory.save({ key: 'vpn-note', text: 'The ExampleVpn repository is deployed automatically from the main branch to the vpn server!', category: 'project', tags: ['hand'] }, 'test');
    expect((await memory.contextFor('how is the ExampleVpn repository deployed', 8000, { semantic: false })).map((e) => e.key)).toEqual(['vpn-note', 'repo-note']);
  });
});
