import { describe, expect, it } from 'vitest';
import { MemoryIndex } from './retrieval.js';
import type { MemoryEntry } from './service.js';

const tokenize = (text: string) => text.toLowerCase().split(/\W+/).filter(Boolean);
const doc = (key: string, text: string, tags: string[] = []): MemoryEntry => ({id: key, key, text, tags, category: 'fact', project: null, pinned: false, source: 'mcp', revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01'});

it('ranks relevant records in a large corpus within a fixed context budget', () => {
  const docs = Array.from({length: 10000}, (_,i) => doc(`row-${i}`, 'generic text ' + i));
  docs.push(doc('target', 'rareproject deployment information', ['related:linked']));
  docs.push(doc('linked', 'connection details'));
  const index = new MemoryIndex(docs, tokenize);
  const result = index.search('rareproject');
  expect(result.map(e => e.key)).toEqual(['target', 'linked']);
  const broad = index.search('generic');
  expect(broad.length).toBeLessThanOrEqual(16);
  expect(broad.reduce((n,e) => n + JSON.stringify(e).length, 0)).toBeLessThanOrEqual(8000);
  expect(index.search('unmatched')).toEqual([]);
});

it('excludes archived records and follows their canonical relation target', () => {
  const index = new MemoryIndex([doc('entry', 'queryterm', ['related:old']), doc('old', 'oldtext', ['merged-into:new']), doc('new', 'currenttext')], tokenize);
  expect(index.search('queryterm').map(e => e.key)).toEqual(['entry', 'new']);
  expect(index.search('oldtext')).toEqual([]);
});

describe('bounded personalised PageRank', () => {
  it('follows a two-step chain, leaves the seeds out, a highly connected node thins out its mass', async () => {
    const { personalizedRank } = await import('./retrieval.js');
    // app → depends on → server → depends on → storage; the app is also linked to a project hub with 5 entries
    const edges = [
      { source: 'app', target: 'server', weight: 1 },
      { source: 'server', target: 'storage', weight: 1 },
      { source: 'storage', target: 'remote', weight: 1 },
      { source: 'app', target: 'hub', weight: 0.3 },
      ...['p1', 'p2', 'p3', 'p4', 'p5'].map((p) => ({ source: 'hub', target: p, weight: 0.3 })),
    ];
    const r = personalizedRank(['app'], edges, { damping: 0.5, hops: 2 });
    expect(r.has('app')).toBe(false);
    expect(r.get('server')!).toBeGreaterThan(r.get('hub')!);
    // 2 steps: storage is reached, remote at step 3 is not
    expect(r.has('storage')).toBe(true);
    expect(r.has('remote')).toBe(false);
    // The hub's neighbours share the hub's mass: each is weaker than storage on the chain
    for (const p of ['p1', 'p2', 'p3', 'p4', 'p5']) expect(r.get(p)!).toBeLessThan(r.get('storage')!);
    // Same input, same result (deterministic); a seed without links returns nothing
    expect([...personalizedRank(['app'], edges)]).toEqual([...r]);
    expect(personalizedRank(['missing'], edges).size).toBe(0);
  });
});

