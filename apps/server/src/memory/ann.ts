/**
 * Second rung of the vector ladder: in a large corpus (≥ ANN_MIN entries) semantic search
 * runs in two stages. Every vector is reduced from 1024 to REDUCED dimensions with a fixed random projection
 * (Achlioptas ±1, deterministic seed); the query first scans this small matrix by brute force, then the best
 * CANDIDATES candidates are re-ranked at full dimension. No training, incremental (a new vector is added with
 * a single projection), deterministic result. Measured (`pnpm memory:load`, clustered synthetic data): at
 * 100,000 × 1024 brute force p50 ~160 ms → two-stage ~15 ms, top-10 recall ≥ 95%. Below ANN_MIN brute
 * force stays in use (~30 ms at 20,000 entries, on target).
 */

import { topK } from './topk.js';

export const ANN_MIN = 20_000;
export const REDUCED = 96;
export const CANDIDATES = 1_000;

function projection(dim: number, reduced: number, seed: number): Float32Array {
  let s = seed >>> 0;
  const rand = () => ((s = (s * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32);
  const scale = 1 / Math.sqrt(reduced);
  const p = new Float32Array(reduced * dim);
  for (let i = 0; i < p.length; i++) p[i] = rand() < 0.5 ? -scale : scale;
  return p;
}

export class ProjectedIndex {
  private readonly proj: Float32Array;
  private ids: string[] = [];
  private full: ArrayLike<number>[] = [];
  private small = new Float32Array(0);
  private slot = new Map<string, number>();

  constructor(readonly dim: number, readonly reduced = REDUCED, seed = 7) {
    this.proj = projection(dim, reduced, seed);
  }

  get size(): number {
    return this.ids.length;
  }

  private reduce(v: ArrayLike<number>, out: Float32Array, at: number): void {
    const { dim, reduced, proj } = this;
    for (let r = 0; r < reduced; r++) {
      let s = 0;
      const base = r * dim;
      for (let d = 0; d < dim; d++) s += proj[base + d]! * v[d]!;
      out[at + r] = s;
    }
  }

  /** Adds, or updates the same id in place */
  set(id: string, v: ArrayLike<number>): void {
    if (v.length !== this.dim) throw new Error(`vector dimension ${v.length}, expected ${this.dim}`);
    let i = this.slot.get(id);
    if (i === undefined) {
      i = this.ids.length;
      this.ids.push(id);
      this.full.push(v);
      this.slot.set(id, i);
      if (this.small.length < this.ids.length * this.reduced) {
        const grown = new Float32Array(Math.max(this.ids.length * this.reduced, this.small.length * 2 || this.reduced * 1024));
        grown.set(this.small);
        this.small = grown;
      }
    } else this.full[i] = v;
    this.reduce(v, this.small, i * this.reduced);
  }

  /** Removes (the last row moves into the gap) */
  delete(id: string): void {
    const i = this.slot.get(id);
    if (i === undefined) return;
    const last = this.ids.length - 1;
    if (i !== last) {
      this.ids[i] = this.ids[last]!;
      this.full[i] = this.full[last]!;
      this.small.copyWithin(i * this.reduced, last * this.reduced, (last + 1) * this.reduced);
      this.slot.set(this.ids[i]!, i);
    }
    this.ids.pop();
    this.full.pop();
    this.slot.delete(id);
  }

  has(id: string): boolean {
    return this.slot.has(id);
  }

  /** Best `limit` results (dot product; cosine for unit vectors), only those in `allow` */
  search(query: ArrayLike<number>, limit: number, opts: { candidates?: number; allow?: (id: string) => boolean } = {}): Array<{ id: string; score: number }> {
    const n = this.ids.length;
    if (!n) return [];
    const { reduced, dim } = this;
    const q = new Float32Array(reduced);
    this.reduce(query, q, 0);
    const want = Math.min(n, Math.max(opts.candidates ?? CANDIDATES, limit));
    // Coarse stage: score of every row in the small matrix, best `want` candidates with a min-heap
    const scores = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const base = i * reduced;
      for (let r = 0; r < reduced; r++) s += this.small[base + r]! * q[r]!;
      scores[i] = s;
    }
    const rows = (function* (ids: string[]) { for (let i = 0; i < n; i++) if (!opts.allow || opts.allow(ids[i]!)) yield i; })(this.ids);
    const coarse = topK(rows, want, (i) => scores[i]!);
    // Fine stage: candidates at full dimension
    const out: Array<{ id: string; score: number }> = [];
    for (const i of coarse) {
      const v = this.full[i]!;
      let s = 0;
      for (let d = 0; d < dim; d++) s += v[d]! * query[d]!;
      out.push({ id: this.ids[i]!, score: s });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
