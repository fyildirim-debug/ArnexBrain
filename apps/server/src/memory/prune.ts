import { foldTr } from '../search/analyzer.js';
import { missingFixedValues } from './ai.js';
import type { MemoryEntry } from './service.js';
import { cosine, type Vector } from './vector.js';

/**
 * Pruning: finds duplicates without calling a model.
 *
 *  - Exact duplicate: same project and category, and text that is identical apart from letter case,
 *    whitespace and trailing punctuation. The merge is lossless (the text is the same anyway); the
 *    surviving entry also takes the other one's tags, the other one is archived with `merged-into:`
 *    (its version stays, it can be undone).
 *  - Near duplicate: same project, semantic similarity above the threshold (0.86 on bge-m3; in the
 *    measurement real duplicates scored 0.89–0.95, different facts on the same topic 0.63–0.80) AND
 *    the fixed values of the two texts (number, IP, date, address, version …) all occur in each other.
 *    A near duplicate is not merged automatically: the newer one goes back into the organize queue,
 *    the model proposes the merge and a model from a different family approves it (the cross-family approval path).
 */

/** Text for duplicate comparison: Turkish folding, single spaces, no trailing punctuation and no quotes */
export function normalizeForDup(text: string): string {
  return foldTr(text).replace(/[“”„‟«»'’"`]/g, '').replace(/\s+/g, ' ').replace(/[\s.,;:!?]+$/, '').trim();
}

export function exactDuplicateGroups(entries: MemoryEntry[]): MemoryEntry[][] {
  const groups = new Map<string, MemoryEntry[]>();
  for (const e of entries) {
    const norm = normalizeForDup(e.text);
    if (norm.length < 12) continue; // very short texts can match by coincidence
    const id = `${(e.project ?? '').toLowerCase()}\u0000${e.category}\u0000${norm}`;
    const list = groups.get(id) ?? [];
    list.push(e);
    groups.set(id, list);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/** The survivor: pinned > most used > oldest (written first) > key order */
export function pickSurvivor(group: MemoryEntry[], uses: (e: MemoryEntry) => number): MemoryEntry {
  return [...group].sort((a, b) => Number(b.pinned) - Number(a.pinned) || uses(b) - uses(a) || a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key))[0]!;
}

/** Do the two texts carry the same fixed values (if one holds an amount/IP/date the other lacks, they are different facts) */
export function fixedValuesAgree(a: string, b: string): boolean {
  return missingFixedValues([a], b).length === 0 && missingFixedValues([b], a).length === 0;
}

export interface NearDuplicate { a: string; b: string; score: number }

export function nearDuplicatePairs(entries: MemoryEntry[], vectors: Map<string, Vector>, threshold: number, limit = 20): NearDuplicate[] {
  const out: NearDuplicate[] = [];
  const list = entries.filter((e) => vectors.has(e.key));
  for (let i = 0; i < list.length; i++) {
    const a = list[i]!;
    const va = vectors.get(a.key)!;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j]!;
      if ((a.project ?? '').toLowerCase() !== (b.project ?? '').toLowerCase()) continue;
      const score = cosine(va, vectors.get(b.key)!);
      if (score < threshold) continue;
      if (!fixedValuesAgree(a.text, b.text)) continue;
      out.push({ a: a.key, b: b.key, score: Math.round(score * 1000) / 1000 });
    }
  }
  return out.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a)).slice(0, limit);
}
