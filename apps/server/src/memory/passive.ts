import type { MemoryEntry } from './service.js';

/**
 * Retired entry: history of a system that no longer runs (shut down, removed, replaced by another
 * one). `superseded-by` means "a new value of the same property invalidated the old one" and archives
 * the entry; a retired entry is correct historical information: it is not deleted and search still
 * finds it, but it is not presented as current information. Example: A was set up in January, A was
 * extended in February, B arrived in March and A was shut down. The February entry is not wrong, but
 * A no longer exists.
 *
 *  - `retired:<YYYY-MM-DD>`: the date since which the system the entry belongs to has been out of use
 *  - `retired-reason:<key>`: the entry that describes the closure (if any)
 *  - `compacted:<YYYY-MM-DD>`: operational details were dropped and the text reduced to a short
 *    history; the original text stays in the version history
 */

export const PASSIVE_TAG = 'retired:';
export const PASSIVE_CAUSE_TAG = 'retired-reason:';
export const COMPACT_TAG = 'compacted:';
/** Score multiplier of a retired entry in search (not applied to questions about the past) */
export const PASSIVE_WEIGHT = 0.35;
/** A retired entry shorter than this is already short; it is not compacted */
export const COMPACT_MIN_SOURCE = 160;
export const COMPACT_MAX = 220;
/** Wait between retiring an entry and compacting it, so a wrong mark can be undone */
export const COMPACT_GRACE_MS = 3 * 86_400_000;

export const isPassive = (e: Pick<MemoryEntry, 'tags'>): boolean => e.tags.some((t) => t.startsWith(PASSIVE_TAG));
export const isCompacted = (e: Pick<MemoryEntry, 'tags'>): boolean => e.tags.some((t) => t.startsWith(COMPACT_TAG));

export function passiveInfo(e: Pick<MemoryEntry, 'tags'>): { since: string | null; cause: string | null } | null {
  const tag = e.tags.find((t) => t.startsWith(PASSIVE_TAG));
  if (!tag) return null;
  const since = tag.slice(PASSIVE_TAG.length);
  return { since: /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : null, cause: e.tags.find((t) => t.startsWith(PASSIVE_CAUSE_TAG))?.slice(PASSIVE_CAUSE_TAG.length) || null };
}

/** Marker in the context line: tells the model and the client "this system no longer exists" */
export function passiveNote(e: Pick<MemoryEntry, 'tags'>): string {
  const p = passiveInfo(e);
  if (!p) return '';
  return `RETIRED — history of a system no longer in use${p.since ? ` since ${p.since}` : ''}${p.cause ? `, reason: ${p.cause}` : ''}${isCompacted(e) ? ', details shortened' : ''}; `;
}

export function withPassive(tags: string[], since: string, cause?: string | null): string[] {
  const rest = tags.filter((t) => !t.startsWith(PASSIVE_TAG) && !t.startsWith(PASSIVE_CAUSE_TAG));
  return [...rest, `${PASSIVE_TAG}${since}`, ...(cause ? [`${PASSIVE_CAUSE_TAG}${cause}`] : [])];
}

/** Active again: the retired marks are removed; the compaction trace (a pointer to the version history) stays */
export const withoutPassive = (tags: string[]): string[] => tags.filter((t) => !t.startsWith(PASSIVE_TAG) && !t.startsWith(PASSIVE_CAUSE_TAG));

/**
 * Closure entry candidate: text that may say a system was shut down, removed or replaced by another
 * one. It is only a candidate filter; the model decides, and code checks the system name.
 */
const CLOSURE = /(kapat(?:ıld|ild|tık|tik|tı|ti\b|mış|miş)|kapand[ıi]|kald[ıi]r(?:ıld|ild|d[ıi]k|mış)|silin(?:di|en|miş)|sild(?:ik|im)|iptal edil|artık kullan[ıi]lm|kullan[ıi]lm[ıi]yor|b[ıi]rak[ıi]ld|b[ıi]rakt[ıi]k|vazgeç|devre dışı|emekliye|yerine\s+(?:\S+\s+){0,6}?(?:geç(?:er|ti|ildi|ecek)|geldi|kondu|kullan[ıi]l[ıi]yor)|geçildi|geçtik|terk edil|decommission|deprecat|sunset|shut(?:ting)? ?down|retired|removed|\bclosed\b|uninstalled|deleted|discontinued|cancell?ed|abandoned|disabled|turned off|switched off|taken offline|phased out|no longer (?:used|in use|uses?|running|runs|exists?|available|maintained)|not (?:used|in use) any ?more|stopped using|replaced (?:by|with)|replaces\b|superseded by|migrated (?:to|away|from)|switched (?:to|over))/i;
export const isClosure = (e: Pick<MemoryEntry, 'text'>): boolean => CLOSURE.test(e.text);

const fold = (s: string) => s.toLocaleLowerCase('tr').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Does the system name occur in the entry (key, project, text; Turkish-folded, at a word boundary).
 * The deterministic basis of the retired mark: the name must occur both in the closure entry and in the target.
 */
/** Single-word generic names do not count as a system name: "server shut down" must not retire every server entry */
const GENERIC = new Set(['sistem', 'sistemi', 'servis', 'servisi', 'hizmet', 'sunucu', 'sunucusu', 'uygulama', 'uygulamasi', 'site', 'sitesi', 'proje', 'projesi', 'panel', 'paneli', 'api', 'veritabani', 'cihaz', 'bilgisayar', 'hesap', 'hesabi', 'abonelik', 'eklenti', 'arac', 'yontem', 'eski', 'yeni', 'system', 'server', 'service', 'app', 'application', 'website', 'project', 'dashboard', 'database', 'device', 'computer', 'account', 'subscription', 'plugin', 'tool', 'method', 'old', 'new']);

export function mentions(name: string, e: Pick<MemoryEntry, 'key' | 'text' | 'project'>): boolean {
  const n = fold(name);
  if (n.length < 2 || GENERIC.has(n)) return false;
  const hay = ` ${fold(`${e.key} ${e.project ?? ''} ${e.text}`)} `;
  // Suffixed forms ("Tracker'ın", "LiteLLM'i", "Tracker's") fold into a separate word; the name is matched at the start of a word
  return hay.includes(` ${n} `) || hay.includes(` ${n}`) && n.length >= 4;
}
