import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { MemoryService, type MemoryEntry } from './service.js';
import { MemoryAiControl } from './control.js';
import { COLD_DAYS, heat, instructionScore, isReference, tierOf } from './heat.js';
import { exactDuplicateGroups, fixedValuesAgree, nearDuplicatePairs, normalizeForDup, pickSurvivor } from './prune.js';
import { rmTemp } from '../test/tmp.js';

/**
 * Heat and tier, pruning (exact duplicates merge losslessly, a near duplicate goes back for
 * review), core profile (grounded, no model call at saturation) and the heat-ordered instruction block.
 */
let dir: string, store: SqliteStore, memory: MemoryService, control: MemoryAiControl;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-prune-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store);
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
  control = new MemoryAiControl(store, memory, vault);
});
afterEach(() => { vi.unstubAllGlobals(); rmTemp(dir); });

const NOW = Date.parse('2026-09-25T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
const entry = (over: Partial<MemoryEntry>): MemoryEntry => ({ id: over.key ?? 'x', key: 'x', text: 'text', category: 'fact', project: null, tags: [], pinned: false, source: 'mcp', revision: 1, createdAt: daysAgo(10), updatedAt: daysAgo(10), ...over });
const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

describe('heat and tier', () => {
  it('heat grows with the number of uses and decays with a 14-day half-life; a never-used entry has heat 0', () => {
    expect(heat(null, NOW)).toBe(0);
    expect(heat({ uses: 0, lastUsedAt: daysAgo(0) }, NOW)).toBe(0);
    expect(heat({ uses: 3, lastUsedAt: daysAgo(0) }, NOW)).toBeCloseTo(2, 5);
    expect(heat({ uses: 3, lastUsedAt: daysAgo(14) }, NOW)).toBeCloseTo(1, 5);
  });

  it('tier: pinned, hot, cold (untouched for more than 90 days), warm', () => {
    expect(tierOf(entry({ pinned: true }), null, NOW)).toBe('pinned');
    expect(tierOf(entry({}), { uses: 4, lastUsedAt: daysAgo(2) }, NOW)).toBe('hot');
    expect(tierOf(entry({ createdAt: daysAgo(200), updatedAt: daysAgo(COLD_DAYS + 1) }), null, NOW)).toBe('cold');
    // An old entry that was used recently is not cold
    expect(tierOf(entry({ createdAt: daysAgo(200), updatedAt: daysAgo(200) }), { uses: 1, lastUsedAt: daysAgo(5) }, NOW)).toBe('warm');
    expect(tierOf(entry({}), null, NOW)).toBe('warm');
  });

  it('instruction score: hot entry, preference category and recency first; an unused reference entry last', () => {
    const ref = entry({ key: 'mail-x', tags: ['email'], category: 'infrastructure', updatedAt: daysAgo(0) });
    expect(isReference(ref)).toBe(true);
    const plain = entry({ key: 'fact-x', category: 'fact', updatedAt: daysAgo(30) });
    expect(instructionScore(ref, null, NOW)).toBeLessThan(instructionScore(plain, null, NOW));
    expect(instructionScore(entry({ category: 'preference' }), null, NOW)).toBeGreaterThan(instructionScore(entry({ category: 'fact' }), null, NOW));
    // A frequently used reference entry makes up for the penalty with heat
    expect(instructionScore(ref, { uses: 15, lastUsedAt: daysAgo(0) }, NOW)).toBeGreaterThan(instructionScore(plain, null, NOW));
  });
});

describe('finding duplicates', () => {
  it('exact duplicate: case, whitespace and trailing punctuation are ignored; project/category and short text keep entries apart', () => {
    expect(normalizeForDup('  Alex  lives in BERLIN’s centre. ')).toBe(normalizeForDup('alex lives in berlins centre'));
    const groups = exactDuplicateGroups([
      entry({ key: 'a', text: 'The Acme server runs on port 8081.' }),
      entry({ key: 'b', text: 'the acme server runs on port   8081' }),
      entry({ key: 'c', text: 'The Acme server runs on port 8081.', project: 'Acme' }),
      entry({ key: 'd', text: 'The Acme server runs on port 8081.', category: 'infrastructure' }),
      entry({ key: 'e', text: 'Short note.' }),
      entry({ key: 'f', text: 'Short note.' }),
    ]);
    expect(groups.map((g) => g.map((e) => e.key))).toEqual([['a', 'b']]);
  });

  it('tolerates Turkish case folding and diacritics in duplicate comparison', () => {
    expect(normalizeForDup('  Alex  BERLIN’da yaşıyor. ')).toBe(normalizeForDup('alex berlinda yaşıyor'));
    expect(normalizeForDup('İstanbul ofisi IŞIKLI sokakta.')).toBe(normalizeForDup('istanbul ofisi isikli sokakta'));
  });

  it('survivor: pinned > most used > written first', () => {
    const a = entry({ key: 'a', createdAt: daysAgo(5) });
    const b = entry({ key: 'b', createdAt: daysAgo(9) });
    const c = entry({ key: 'c', createdAt: daysAgo(1), pinned: true });
    expect(pickSurvivor([a, b], () => 0).key).toBe('b');
    expect(pickSurvivor([a, b], (e) => (e.key === 'a' ? 5 : 0)).key).toBe('a');
    expect(pickSurvivor([a, b, c], () => 0).key).toBe('c');
  });

  it('near duplicate: similarity above the threshold, same project and matching fixed values', () => {
    expect(fixedValuesAgree('Pays 55 EUR every month for Spotify.', 'The Spotify subscription is 55 EUR a month.')).toBe(true);
    expect(fixedValuesAgree('Pays 55 EUR for Spotify.', 'Pays 120 EUR for YouTube.')).toBe(false);
    const v = (x: number, y: number) => Float32Array.from([x, y]);
    const list = [
      entry({ key: 'spotify-1', text: 'Alex pays 55 EUR every month for Spotify.' }),
      entry({ key: 'spotify-2', text: '55 EUR a month is paid for the Spotify subscription.' }),
      entry({ key: 'youtube', text: 'Alex pays 120 EUR for YouTube Premium.' }),
      entry({ key: 'spotify-3', text: '55 EUR every month for Spotify.', project: 'Other' }),
    ];
    const vectors = new Map([['spotify-1', v(1, 0)], ['spotify-2', v(0.99, 0.14)], ['youtube', v(0.98, 0.2)], ['spotify-3', v(1, 0.01)]]);
    const pairs = nearDuplicatePairs(list, vectors, 0.86);
    // youtube differs by a fixed value, spotify-3 by project
    expect(pairs.map((p) => `${p.a}|${p.b}`)).toEqual(['spotify-1|spotify-2']);
    expect(pairs[0]!.score).toBeGreaterThan(0.86);
  });
});

describe('pruning run', () => {
  it('merges exact duplicates losslessly: the survivor takes the tags, the other is archived; a second run changes nothing', async () => {
    await memory.save({ key: 'acme-port', text: 'The Acme server runs on port 8081.', category: 'infrastructure', tags: ['acme'] });
    await memory.save({ key: 'acme-port-copy', text: 'the acme server runs on port 8081', category: 'infrastructure', tags: ['server'] });
    await memory.save({ key: 'other', text: 'The Acme database runs on MariaDB.', category: 'infrastructure' });
    const r = await control.pruneNow();
    expect(r.exact).toEqual([{ kept: 'acme-port', archived: ['acme-port-copy'] }]);
    // The semantic model is off in tests: near duplicates are not searched, and the report says so
    expect(r.note).toContain('semantic model is off');
    expect(r.tiers).toMatchObject({ warm: 2 });
    const kept = await memory.get('acme-port');
    expect(kept.tags).toEqual(expect.arrayContaining(['acme', 'server']));
    const archived = (await memory.all(true)).find((e) => e.key === 'acme-port-copy')!;
    expect(archived.tags).toContain('merged-into:acme-port');
    expect((await memory.all()).map((e) => e.key).sort()).toEqual(['acme-port', 'other']);
    expect((await control.pruneReport())?.exact).toHaveLength(1);
    expect((await control.pruneNow()).exact).toEqual([]);
    expect((await control.view()).brain.prune).toMatchObject({ exact: [], requeued: 0 });
  });

  it('puts the newer entry of a near-duplicate pair back into the organize queue (the review mark is removed)', async () => {
    const e = (await memory.save({ key: 'one', text: 'The first entry sits here.' })).entry;
    await memory.markOrganized([e]);
    expect((await memory.reviewQueue(30)).pending).toBe(0);
    expect(await memory.requeue(['one', 'missing'])).toBe(1);
    expect((await memory.reviewQueue(30)).nextPending?.key).toBe('one');
    // An entry that has not been reviewed is already in the queue
    expect(await memory.requeue(['one'])).toBe(0);
  });
});

describe('core profile', () => {
  const seedPeople = async () => {
    await memory.save({ key: 'identity', text: 'Alex works as a software developer on the platform team at Example Corp.', category: 'person' });
    await memory.save({ key: 'language', text: 'Alex wants all communication to be in English.', category: 'preference' });
    await memory.save({ key: 'vault', text: 'Alex keeps secret values only in the Vault.', category: 'preference' });
  };
  const summary = 'Alex works as a software developer on the platform team at Example Corp. Alex wants all communication to be in English and keeps secret values only in the Vault.';

  it('needs at least 3 entries; a grounded summary is written and goes to the top of the instruction block; no model call while the members are unchanged', async () => {
    await memory.save({ key: 'identity', text: 'Alex lives in Berlin.', category: 'person' });
    expect(await control.nextProfile()).toBeNull();
    await seedPeople();
    const mock = vi.fn(async () => chat({ summary }));
    vi.stubGlobal('fetch', mock);
    const r = await control.profileNow();
    expect(r).toMatchObject({ ok: true, members: 3 });
    expect(mock).toHaveBeenCalledTimes(1);
    expect((await memory.profile())?.members.sort()).toEqual(['identity', 'language', 'vault']);
    const text = await memory.instructionsText();
    expect(text.indexOf('**Core profile**')).toBeGreaterThan(-1);
    expect(text.indexOf('**Core profile**')).toBeLessThan(text.indexOf('**Person**'));
    // Saturation: not summarized again with the same members
    expect(await control.nextProfile()).toBeNull();
    expect(await control.profileNow()).toBeNull();
    expect(mock).toHaveBeenCalledTimes(1);
    expect((await control.view()).brain.profile).toMatchObject({ members: 3, fresh: true });
  });

  it('does not write a summary with a fixed value that is not in the entries; a profile whose grounding value changes goes stale and drops out of the instructions', async () => {
    await seedPeople();
    vi.stubGlobal('fetch', vi.fn(async () => chat({ summary: `${summary} Alex has been in this job since 2019.` })));
    const bad = await control.profileNow();
    expect(bad).toMatchObject({ ok: false, ungrounded: true });
    expect(await memory.profile()).toBeNull();
    // The number is chosen too large to be part of a date: the source text also carries the entry's date (YYYY-MM-DD);
    // "for 12 years" matched the date in December and on the 12th of every month and counted as grounded, so the test failed on those days
    vi.stubGlobal('fetch', vi.fn(async () => chat({ summary: 'Alex has been a software developer on the platform team at Example Corp for 42 years. Alex wants all communication to be in English.' })));
    await memory.update('identity', { text: 'Alex has worked as a software developer on the platform team at Example Corp for 42 years.' });
    // A failure waits in the job ledger; with v3 the counter starts over when the member set changes (revision),
    // on the legacy path the wait lives in process memory (reset with a new process)
    if (process.env.ARNEX_STORAGE_V3_TEST !== 'on') control = new MemoryAiControl(store, memory, new VaultService(store));
    expect(await control.profileNow()).toMatchObject({ ok: true });
    expect(await memory.instructionsText()).toContain('**Core profile**');
    await memory.update('identity', { text: 'Alex has worked as a software developer on the platform team at Example Corp for 43 years.' });
    expect(await memory.freshProfile()).toBeNull();
    expect(await memory.instructionsText()).not.toContain('**Core profile**');
    expect(await control.nextProfile()).not.toBeNull();
  });
});

describe('instruction block ordered by heat', () => {
  it('lists pinned entries first; a used entry before an unused one, an unused one before an unused reference entry', async () => {
    await memory.save({ key: 'mail-subscription', text: 'Alex pays 6 dollars a month for an e-mail subscription.', category: 'fact', tags: ['email'] });
    await memory.save({ key: 'old-fact', text: 'Alex used a different provider in the past.', category: 'fact' });
    await memory.save({ key: 'frequent-fact', text: 'Alex uses the Dokploy panel every day.', category: 'fact' });
    await memory.save({ key: 'rule', text: 'Alex wants only his own name in the commit signature.', category: 'fact', pinned: true });
    for (let i = 0; i < 6; i++) await memory.markUsed(['frequent-fact']);
    const text = await memory.instructionsText();
    const at = (k: string) => text.indexOf(`[${k}]`);
    expect(at('rule')).toBeLessThan(at('frequent-fact'));
    expect(at('frequent-fact')).toBeLessThan(at('old-fact'));
    expect(at('old-fact')).toBeLessThan(at('mail-subscription'));
  });
});
