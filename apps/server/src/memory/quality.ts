import type { MemoryEntry } from './service.js';
import { heat, isReference, tierOf, type UsageLike } from './heat.js';
import { PASSIVE_WEIGHT, isPassive } from './passive.js';

/**
 * Entry quality in query ranking. Calls no model; works from the entry's tags, whether it is pinned and
 * its observed usage. Relevance (BM25 + semantic, RRF) carries the ranking; quality nudges the relevance
 * score with a bounded factor (0.5–1.3): among entries of similar relevance the trustworthy one moves
 * ahead and the low-quality one falls back. A weak entry (conflicting with the live system, retired) is
 * put at the very end of the list even when selected. No entry is hidden: if it is relevant to the
 * question it still comes, only last and marked in its context line.
 *
 *  - Forward: pinned (marked by the owner), verified live (verified:), frequently used (heat)
 *  - Back: an imported reference entry that was never used (e-mail, GitHub repository), an entry neither
 *    used nor updated for more than 90 days (cold); an entry that could not be verified (unverified:)
 *    slightly, because the live test usually just had no result (plan, decision, reminder) and the entry
 *    is not wrong
 *  - Last: an entry that conflicts with the live check (disputed:) and a retired entry (not the retired
 *    one when the question asks about the past)
 *
 * Heat gets only a small share: an entry that enters the context counts as "used", so heat feeds back
 * on itself; on its own it cannot carry an entry ahead of the relevant ones.
 */

export const QUALITY_MIN = 0.5;
export const QUALITY_MAX = 1.3;
const BOOST = { pinned: 0.15, verified: 0.12, heat: 0.06 } as const;
const PENALTY = { unverified: 0.05, reference: 0.15, cold: 0.08 } as const;
export const DISPUTED_WEIGHT = 0.5;
/** A verification older than this many days gets half the share */
const VERIFIED_FRESH_DAYS = 60;
/** The heat share is full at this heat (≈ 15 uses in the last two weeks) */
const HEAT_FULL = 4;
const DAY = 86_400_000;

export interface Quality {
  /** Multiplier of the relevance score */
  factor: number;
  /** If selected, it is put at the end of the list */
  weak: boolean;
  reasons: string[];
}

const tagDate = (e: Pick<MemoryEntry, 'tags'>, prefix: string): string | null => {
  const tag = e.tags.find((t) => t.startsWith(prefix));
  return tag === undefined ? null : tag.slice(prefix.length);
};

export function quality(e: MemoryEntry, u: UsageLike | null | undefined, opts: { now?: number; temporal?: boolean } = {}): Quality {
  const now = opts.now ?? Date.now();
  const reasons: string[] = [];
  let bonus = 0;
  if (e.pinned) { bonus += BOOST.pinned; reasons.push('pinned'); }
  const disputed = tagDate(e, 'disputed:') !== null;
  const verified = disputed ? null : tagDate(e, 'verified:');
  if (verified !== null) {
    const age = (now - Date.parse(verified)) / DAY;
    bonus += Number.isFinite(age) && age <= VERIFIED_FRESH_DAYS ? BOOST.verified : BOOST.verified / 2;
    reasons.push('verified');
  } else if (!disputed && tagDate(e, 'unverified:') !== null) { bonus -= PENALTY.unverified; reasons.push('unverified'); }
  const h = heat(u, now);
  if (h > 0) { bonus += BOOST.heat * Math.min(1, h / HEAT_FULL); reasons.push('in use'); }
  else if (isReference(e)) { bonus -= PENALTY.reference; reasons.push('unused import'); }
  if (!e.pinned && tierOf(e, u, now) === 'cold') { bonus -= PENALTY.cold; reasons.push('cold'); }
  let factor = Math.max(QUALITY_MIN, Math.min(QUALITY_MAX, 1 + bonus));
  let weak = false;
  if (disputed) { factor *= DISPUTED_WEIGHT; weak = true; reasons.push('disputed'); }
  // A retired entry (history of a system that no longer runs) does not get ahead of current information; for
  // questions about the past ("formerly", "what was") it is exactly what is asked for, and no penalty applies
  if (isPassive(e) && !opts.temporal) { factor *= PASSIVE_WEIGHT; weak = true; reasons.push('retired'); }
  return { factor, weak, reasons };
}

/** Stable partition: the non-weak items first in their own order, the weak ones last in their own order */
export function weakLast<T>(items: T[], weak: (item: T) => boolean): T[] {
  const strong: T[] = [], tail: T[] = [];
  for (const item of items) (weak(item) ? tail : strong).push(item);
  return tail.length ? [...strong, ...tail] : items;
}
