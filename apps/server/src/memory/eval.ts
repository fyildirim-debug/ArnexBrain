import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decrypt, encrypt } from '../crypto.js';
import type { Store } from '../store/types.js';
import { isMerged, isSuperseded, type MemoryEntry, type MemoryService } from './service.js';

/**
 * Intelligence eval: "when this question is asked, is the right entry found". Questions come from two
 * sources: natural questions the brain generates from entries (auto) and ones added by hand in the panel (panel).
 * The eval calls no model: it looks at the ranking of the memory search (recall@5, MRR, in context).
 * Every run is stored, so it can be tracked whether changes really improve things.
 */
export interface EvalCase { id: string; question: string; keys: string[]; source: 'auto' | 'panel'; createdAt: string }
export interface EvalRun { at: string; cases: number; valid: number; recall5: number; mrr: number; inContext: number; misses: Array<{ question: string; expected: string; got: string[] }> }

const MAX_CASES = 120;
const MAX_RUNS = 60;
const BUDGET = 15_000;

const encode = (v: unknown) => encrypt('gzip:' + gzipSync(JSON.stringify(v)).toString('base64'));
const decode = <T>(raw: string, fallback: T): T => {
  try {
    const plain = decrypt(raw);
    return JSON.parse(plain.startsWith('gzip:') ? gunzipSync(Buffer.from(plain.slice(5), 'base64')).toString() : plain) as T;
  } catch {
    return fallback;
  }
};

export class EvalStore {
  constructor(private readonly store: Store) {}

  async cases(): Promise<EvalCase[]> {
    const row = await this.store.getSecret('memory-eval', 'cases').catch(() => null);
    return row ? decode<EvalCase[]>(row.value, []) : [];
  }

  private async saveCases(list: EvalCase[]): Promise<void> {
    let keep = list.slice(-MAX_CASES);
    let value = encode(keep);
    // Drop automatic questions first: the ones added by hand are kept
    while (value.length > BUDGET && keep.length > 10) {
      const i = keep.findIndex((c) => c.source === 'auto');
      keep = i >= 0 ? [...keep.slice(0, i), ...keep.slice(i + 1)] : keep.slice(1);
      value = encode(keep);
    }
    await this.store.putSecret('memory-eval', 'cases', value);
  }

  async add(items: Array<{ question: string; keys: string[]; source: 'auto' | 'panel' }>): Promise<EvalCase[]> {
    const list = await this.cases();
    const seen = new Set(list.map((c) => c.question.toLowerCase()));
    const added: EvalCase[] = [];
    for (const i of items) {
      const question = i.question.trim().slice(0, 300);
      const keys = [...new Set(i.keys.map((k) => k.trim()).filter(Boolean))].slice(0, 5);
      if (question.length < 5 || !keys.length || seen.has(question.toLowerCase())) continue;
      seen.add(question.toLowerCase());
      added.push({ id: randomUUID(), question, keys, source: i.source, createdAt: new Date().toISOString() });
    }
    if (added.length) await this.saveCases([...list, ...added]);
    return added;
  }

  async remove(id: string): Promise<boolean> {
    const list = await this.cases();
    const next = list.filter((c) => c.id !== id);
    if (next.length === list.length) return false;
    await this.saveCases(next);
    return true;
  }

  async runs(): Promise<EvalRun[]> {
    const row = await this.store.getSecret('memory-eval', 'runs').catch(() => null);
    return row ? decode<EvalRun[]>(row.value, []) : [];
  }

  async saveRun(run: EvalRun): Promise<void> {
    let list = [...(await this.runs()), run].slice(-MAX_RUNS);
    // Only the misses of the latest run are stored (space)
    list = list.map((r, i) => (i < list.length - 1 ? { ...r, misses: [] } : r));
    await this.store.putSecret('memory-eval', 'runs', encode(list));
  }
}

/** If the expected key was merged, its target also counts as correct; if it was superseded, so does the newer entry */
function accepted(key: string, byKey: Map<string, MemoryEntry>): Set<string> {
  const out = new Set([key]);
  let cur = byKey.get(key);
  for (let hop = 0; cur && hop < 5; hop++) {
    const next = cur.tags.find((t) => t.startsWith('merged-into:'))?.slice(12) ?? cur.tags.find((t) => t.startsWith('superseded-by:'))?.slice(14);
    if (!next || out.has(next)) break;
    out.add(next);
    cur = byKey.get(next);
  }
  return out;
}

/** Measures the question set with the memory search (no model call). `semantic: false` means lexical search only */
export async function measure(memory: MemoryService, cases: EvalCase[], opts: { semantic?: boolean } = {}): Promise<EvalRun> {
  const all = await memory.all(true);
  const byKey = new Map(all.map((e) => [e.key, e]));
  let valid = 0, hit5 = 0, rr = 0, inCtx = 0;
  const misses: EvalRun['misses'] = [];
  for (const c of cases) {
    const want = new Set<string>();
    for (const k of c.keys) if (byKey.has(k)) for (const a of accepted(k, byKey)) want.add(a);
    // If none of the expected entries exists any more (trashed), the question is left out of the run
    if (![...want].some((k) => { const e = byKey.get(k); return e && !isMerged(e) && !isSuperseded(e); })) continue;
    valid++;
    const got = (await memory.contextFor(c.question, 8000, opts)).map((e) => e.key);
    const rank = got.findIndex((k) => want.has(k));
    if (rank >= 0) { inCtx++; rr += 1 / (rank + 1); if (rank < 5) hit5++; }
    if (rank < 0 || rank >= 5) misses.push({ question: c.question, expected: c.keys.join(', '), got: got.slice(0, 5) });
  }
  const pct = (n: number) => (valid ? Math.round((n / valid) * 1000) / 10 : 0);
  return { at: new Date().toISOString(), cases: cases.length, valid, recall5: pct(hit5), mrr: valid ? Math.round((rr / valid) * 1000) / 1000 : 0, inContext: pct(inCtx), misses: misses.slice(0, 15) };
}
