import { topK } from './topk.js';
import type { MemoryEntry } from './service.js';

/** Local BM25 inverted index. No provider call, embedding, or external storage. */
export class MemoryIndex {
  private docs = new Map<string, MemoryEntry>();
  private postings = new Map<string, Map<string, number>>();
  private lengths = new Map<string, number>();
  /** Weighted knowledge graph edges. Explicit links are strongest; shared
   * project and shared concepts provide useful deterministic fallback edges. */
  private links = new Map<string, Map<string, number>>();
  private average = 1;
  /** `extra`: extra text that only feeds lexical search (search hints); it does not enter the link graph */
  constructor(entries: MemoryEntry[], private readonly tokenize: (text: string) => string[], extra?: (e: MemoryEntry) => string) {
    const raw = new Map(entries.map(e => [e.key, e]));
    for (const e of entries.filter(e => !e.tags.some(t => t.startsWith('merged-into:') || t.startsWith('superseded-by:')))) {
      this.docs.set(e.key, e);
      const words = tokenize(`${e.key} ${e.text} ${e.project ?? ''} ${e.tags.join(' ')} ${extra?.(e) ?? ''}`);
      this.lengths.set(e.key, words.length);
      for (const word of words) {
        if (!this.postings.has(word)) this.postings.set(word, new Map());
        const posting = this.postings.get(word)!;
        posting.set(e.key, (posting.get(e.key) ?? 0) + 1);
      }
    }
    this.average = [...this.lengths.values()].reduce((a,b) => a+b, 0) / (this.docs.size || 1) || 1;
    const addLink = (a: string, b: string, weight: number) => {
      if (a === b || !this.docs.has(a) || !this.docs.has(b)) return;
      const map = this.links.get(a) ?? new Map<string, number>();
      map.set(b, Math.max(map.get(b) ?? 0, weight));
      this.links.set(a, map);
    };
    for (const e of this.docs.values()) for (const tag of e.tags.filter(t => t.startsWith('related:'))) {
      let other = tag.slice(8); const seen = new Set<string>();
      while (!seen.has(other)) { seen.add(other); const alias = raw.get(other)?.tags.find(t => t.startsWith('merged-into:')); if (!alias) break; other = alias.slice(12); }
      if (!this.docs.has(other) || other === e.key) continue;
      addLink(e.key, other, 0.45); addLink(other, e.key, 0.45);
    }
    const byProject = new Map<string, string[]>();
    for (const e of this.docs.values()) if (e.project) {
      const keys = byProject.get(e.project.toLowerCase()) ?? [];
      keys.push(e.key); byProject.set(e.project.toLowerCase(), keys);
    }
    // Keep graph construction bounded even when one project has thousands of notes.
    for (const keys of byProject.values()) for (let i = 0; i < keys.length; i++) {
      for (const other of keys.slice(i + 1, i + 9)) { addLink(keys[i], other, 0.22); addLink(other, keys[i], 0.22); }
    }
    // Candidate generation through an inverted concept index avoids an O(n²) scan.
    const conceptPostings = new Map<string, string[]>();
    for (const e of this.docs.values()) for (const token of new Set(tokenize(`${e.key} ${e.text} ${e.tags.join(' ')}`).filter(t => t.length > 3))) {
      const keys = conceptPostings.get(token) ?? []; keys.push(e.key); conceptPostings.set(token, keys);
    }
    const shared = new Map<string, number>();
    for (const keys of conceptPostings.values()) {
      if (keys.length > 32) continue; // common words do not create useful edges
      for (let i = 0; i < keys.length; i++) for (const other of keys.slice(i + 1)) {
        const pair = `${keys[i]}\u0000${other}`; shared.set(pair, (shared.get(pair) ?? 0) + 1);
      }
    }
    for (const [pair, count] of shared) if (count >= 2) {
      const [a, b] = pair.split('\u0000'); addLink(a, b, 0.16); addLink(b, a, 0.16);
    }
  }
  /** BM25 ranking only (no link expansion, no budget): the best `limit` entries with their scores */
  rank(query: string, limit = 50): Array<[string, number]> {
    const scores = new Map<string, number>();
    for (const word of new Set(this.tokenize(query))) {
      const posting = this.postings.get(word); if (!posting) continue;
      const idf = Math.log(1 + (this.docs.size - posting.size + 0.5) / (posting.size + 0.5));
      for (const [key, tf] of posting) {
        const score = idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * this.lengths.get(key)! / this.average));
        scores.set(key, (scores.get(key) ?? 0) + score);
      }
    }
    // Top `limit` instead of a full sort (a large corpus can have tens of thousands of matches); same order
    return Number.isFinite(limit) && scores.size > limit ? topK(scores, limit, ([, s]) => s) : [...scores].sort((a,b) => b[1] - a[1]).slice(0, limit);
  }

  /**
   * Link expansion: entries linked to the top 6 entries get that score multiplied by the link weight.
   * Independent of the score scale (BM25 or RRF). `scores` is updated in place.
   */
  expand(scores: Map<string, number>): Map<string, number> {
    const ranked = [...scores].filter(([key]) => this.docs.has(key)).sort((a,b) => b[1] - a[1]);
    // One hop only; a highly connected record must not expand into the whole corpus.
    for (const [key, score] of ranked.slice(0, 6)) for (const [linked, weight] of this.links.get(key) ?? []) scores.set(linked, Math.max(scores.get(linked) ?? 0, score * weight));
    return scores;
  }

  /** Entry in the index (archived and merged entries are not in the index) */
  entry(key: string): MemoryEntry | undefined {
    return this.docs.get(key);
  }

  /**
   * Selection by score within the budget and count limit; keys not in the index (archive) are skipped.
   * `reserve`: keys given room first regardless of their score (the budget and count limit still apply).
   */
  select(scores: Map<string, number>, budget = 8000, limit = 16, reserve: string[] = []): MemoryEntry[] {
    const selected: MemoryEntry[] = []; let size = 0;
    const taken = new Set<string>();
    const take = (key: string) => {
      const entry = this.docs.get(key); if (!entry || taken.has(key)) return;
      const chars = JSON.stringify(entry).length;
      if (size + chars > budget) return;
      selected.push(entry); size += chars; taken.add(key);
    };
    for (const key of reserve) if (selected.length < limit) take(key);
    for (const [key] of [...scores].sort((a,b) => b[1]-a[1])) {
      if (selected.length >= limit) break;
      take(key);
    }
    return selected;
  }

  search(query: string, budget = 8000, limit = 16): MemoryEntry[] {
    return this.select(this.expand(new Map(this.rank(query, Infinity))), budget, limit);
  }
}

/**
 * Bounded personalised PageRank (at most `hops` steps from the seeds, `damping` applied at every step).
 * Mass spreads from a node to its neighbours in proportion to link weight: a highly connected node
 * (a project note linked to everything) thins out its mass, chains ("app → depends on → server →
 * depends on → storage") are followed for two steps. Seeds are not part of the result. Deterministic, O(steps·edges).
 */
export function personalizedRank(seeds: string[], edges: Array<{ source: string; target: string; weight: number }>, opts: { damping?: number; hops?: number } = {}): Map<string, number> {
  const damping = opts.damping ?? 0.5;
  const hops = Math.max(1, Math.min(opts.hops ?? 2, 4));
  const adj = new Map<string, Array<[string, number]>>();
  const link = (a: string, b: string, w: number) => { if (a !== b && w > 0) (adj.get(a) ?? (adj.set(a, []), adj.get(a)!)).push([b, w]); };
  for (const e of edges) { link(e.source, e.target, e.weight); link(e.target, e.source, e.weight); }
  const seedSet = new Set(seeds);
  let mass = new Map<string, number>(seeds.filter((k) => adj.has(k)).map((k) => [k, 1 / seeds.length]));
  const out = new Map<string, number>();
  for (let h = 0; h < hops && mass.size; h++) {
    const next = new Map<string, number>();
    for (const [u, m] of mass) {
      const nbrs = adj.get(u) ?? [];
      const total = nbrs.reduce((a, [, w]) => a + w, 0);
      for (const [v, w] of nbrs) next.set(v, (next.get(v) ?? 0) + damping * m * (w / total));
    }
    for (const [v, m] of next) if (!seedSet.has(v)) out.set(v, (out.get(v) ?? 0) + m);
    mass = next;
  }
  return out;
}
