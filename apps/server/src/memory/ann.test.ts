import { describe, expect, it } from 'vitest';
import { ProjectedIndex } from './ann.js';
import { topK } from './topk.js';

/** Vector ladder: top-k selection and two-stage (projection + full dimension) search */
let seed = 1;
const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) >>> 0) / 2 ** 32);
const unit = (v: Float32Array) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n); return v.map((x) => x / n); };

describe('topK', () => {
  it('equals the first k items of a full sort (first seen first on ties)', () => {
    const xs = Array.from({ length: 500 }, (_, i) => ({ i, s: Math.floor(rand() * 40) }));
    const full = [...xs].sort((a, b) => b.s - a.s).slice(0, 25);
    expect(topK(xs, 25, (x) => x.s)).toEqual(full);
    expect(topK(xs, 0, (x) => x.s)).toEqual([]);
    expect(topK(xs.slice(0, 3), 10, (x) => x.s)).toEqual([...xs.slice(0, 3)].sort((a, b) => b.s - a.s));
  });
});

describe('two-stage search', () => {
  const DIM = 64;
  const centers = Array.from({ length: 20 }, () => Float32Array.from({ length: DIM }, () => rand() - 0.5));
  const vecs = Array.from({ length: 3000 }, (_, i) => unit(Float32Array.from(centers[i % 20]!, (c) => c + 0.9 * (rand() - 0.5))));
  const brute = (q: Float32Array, k: number, allow: (i: number) => boolean = () => true) =>
    vecs.map((v, i) => ({ id: `k${i}`, i, s: v.reduce((a, x, d) => a + x * q[d]!, 0) })).filter((x) => allow(x.i)).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.id);

  it('on clustered data the top 10 overlaps brute force by ≥ 95%; the score is the full-dimension dot product', () => {
    // Production: 1024 → 96 dimensions, 1,000 candidates (100% recall at 100,000 entries); a similar ratio at small scale here
    const index = new ProjectedIndex(DIM, 32);
    vecs.forEach((v, i) => index.set(`k${i}`, v));
    expect(index.size).toBe(3000);
    let hit = 0;
    for (let q = 0; q < 20; q++) {
      const query = unit(Float32Array.from(vecs[q * 97]!, (x) => x + 0.02 * (rand() - 0.5)));
      const want = new Set(brute(query, 10));
      const got = index.search(query, 10, { candidates: 450 });
      hit += got.filter((g) => want.has(g.id)).length;
      const top = got[0]!;
      const exact = vecs[Number(top.id.slice(1))]!.reduce((a, x, d) => a + x * query[d]!, 0);
      expect(top.score).toBeCloseTo(exact, 5);
    }
    expect(hit / 200).toBeGreaterThanOrEqual(0.95);
  });

  it('in-place update, delete and the allow filter', () => {
    const index = new ProjectedIndex(DIM, 24);
    vecs.slice(0, 200).forEach((v, i) => index.set(`k${i}`, v));
    const q = vecs[5]!;
    expect(index.search(q, 1)[0]!.id).toBe('k5');
    // Once k5 points the other way it is no longer first
    index.set('k5', vecs[6 + 20]!.map((x) => -x));
    expect(index.search(q, 1)[0]!.id).not.toBe('k5');
    index.delete('k25');
    expect(index.has('k25')).toBe(false);
    expect(index.size).toBe(199);
    expect(index.search(q, 50).map((r) => r.id)).not.toContain('k25');
    // On delete the last row moves into the gap: the moved entry is still found
    expect(index.search(vecs[199]!, 1)[0]!.id).toBe('k199');
    const onlyEven = index.search(q, 10, { allow: (id) => Number(id.slice(1)) % 2 === 0 });
    expect(onlyEven.every((r) => Number(r.id.slice(1)) % 2 === 0)).toBe(true);
    expect(() => index.set('x', new Float32Array(3))).toThrow();
  });
});
