import type { MemoryEntry } from './service.js';

/**
 * Heat and tier. Calls no model; works only from observed usage (when and how often an
 * entry entered the context of a question/job) and from the entry itself.
 *
 *  - Heat: log2(1 + uses) × 0.5^(days since last use / 14). An entry that was never used has heat 0.
 *  - Tier: pinned · hot (heat ≥ 1: used repeatedly in the last two weeks) · cold (neither used nor
 *    updated for more than 90 days) · warm (the rest).
 *  - Instruction score: the memory block that goes into every session is limited (6000 characters);
 *    after the pinned entries, room goes to hot entries, to categories that describe the user
 *    (preference, decision, person) and to recently updated entries. Reference entries imported from
 *    an external source (e-mail, GitHub repository) drop to the very end unless they are used; a
 *    question still reaches them through `knowledge_memory_ask`.
 *
 * The tier never deletes, hides or changes an entry: it only decides the order in the instruction
 * block and feeds the panel/pruning report.
 */

export type Tier = 'pinned' | 'hot' | 'warm' | 'cold';

export const HEAT_HALF_LIFE_DAYS = 14;
export const HOT_HEAT = 1;
export const COLD_DAYS = 90;
const DAY = 86_400_000;

/** Categories that describe the user come first; fact comes last */
export const CATEGORY_PRIOR: Record<string, number> = { preference: 1, decision: 0.9, person: 0.8, project: 0.6, infrastructure: 0.5, tool: 0.4, insight: 0.4, fact: 0.2 };

/** Reference data imported from an external source: e-mail and GitHub repository entries */
export const REFERENCE_TAGS = ['email', 'repo'] as const;
export const isReference = (e: Pick<MemoryEntry, 'tags'>) => e.tags.some((t) => (REFERENCE_TAGS as readonly string[]).includes(t));

export interface UsageLike { lastUsedAt?: string | null; uses: number }

const days = (from: string | null | undefined, now: number) => {
  const t = from ? Date.parse(from) : Number.NaN;
  return Number.isFinite(t) ? Math.max(0, (now - t) / DAY) : Number.POSITIVE_INFINITY;
};

export function heat(u: UsageLike | null | undefined, now = Date.now()): number {
  if (!u || !(u.uses > 0)) return 0;
  const idle = days(u.lastUsedAt, now);
  if (!Number.isFinite(idle)) return 0;
  return Math.log2(1 + u.uses) * 0.5 ** (idle / HEAT_HALF_LIFE_DAYS);
}

export function tierOf(e: Pick<MemoryEntry, 'pinned' | 'updatedAt' | 'createdAt'>, u: UsageLike | null | undefined, now = Date.now()): Tier {
  if (e.pinned) return 'pinned';
  if (heat(u, now) >= HOT_HEAT) return 'hot';
  const lastTouch = Math.min(days(u?.uses ? u.lastUsedAt : null, now), days(e.updatedAt, now), days(e.createdAt, now));
  return lastTouch > COLD_DAYS ? 'cold' : 'warm';
}

/**
 * Order in the instruction block (pinned entries excluded; they always come first). Heat dominates;
 * on a tie, category priority and recency (7-day half-life) decide. Heat can make up for the reference
 * penalty: a frequently used e-mail fact still enters the block.
 */
export function instructionScore(e: Pick<MemoryEntry, 'category' | 'updatedAt' | 'tags'>, u: UsageLike | null | undefined, now = Date.now()): number {
  const fresh = 0.8 * 0.5 ** (days(e.updatedAt, now) / 7);
  return 2 * heat(u, now) + (CATEGORY_PRIOR[e.category] ?? 0.2) + (Number.isFinite(fresh) ? fresh : 0) - (isReference(e) ? 1.5 : 0);
}

export function tierCounts(entries: MemoryEntry[], usage: (e: MemoryEntry) => UsageLike | null | undefined, now = Date.now()): Record<Tier, number> {
  const out: Record<Tier, number> = { pinned: 0, hot: 0, warm: 0, cold: 0 };
  for (const e of entries) out[tierOf(e, usage(e), now)]++;
  return out;
}
