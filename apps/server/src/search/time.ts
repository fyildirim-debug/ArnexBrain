import { foldTr } from './analyzer.js';

/**
 * Time expression parser for Turkish and English (no model call). Turns expressions in a question such as
 * "dün" / "yesterday", "geçen hafta" / "last week", "son 3 gün" / "last 3 days", "10 Eylül 2026" /
 * "10 September 2026", "2026-09-10", "Eylül'de" / "in September" into a date range; in memory search a
 * third "time" arm pulls the entries that fall into that range forward.
 * Day boundaries follow a fixed UTC offset (ARNEX_UTC_OFFSET in hours, default 0; no daylight saving).
 * A range is [from, to) in milliseconds: start inclusive, end exclusive.
 */

export interface TimeRange {
  from: number;
  to: number;
  /** readable label (for the log/trace) */
  label: string;
  /** a month name was given without a year: dates in the text match this month whatever their year */
  month?: number;
  /** relative expression ("yesterday", "this week", "last 3 days"): an entry written in that range comes before one that mentions the date */
  relative?: boolean;
}

/** Offset of the owner's local time from UTC in milliseconds (ARNEX_UTC_OFFSET, hours; fractions allowed) */
function tzMs(): number {
  const hours = Number(process.env.ARNEX_UTC_OFFSET ?? 0);
  return Number.isFinite(hours) && hours >= -12 && hours <= 14 ? Math.round(hours * 3_600_000) : 0;
}
const DAY = 86_400_000;

/** Folded Turkish month names (foldTr output) */
const MONTHS = ['ocak', 'subat', 'mart', 'nisan', 'mayis', 'haziran', 'temmuz', 'agustos', 'eylul', 'ekim', 'kasim', 'aralik'];
const MONTH_RE = MONTHS.join('|');
/** Month names with another meaning (ocak: stove, nişan: engagement, ekim: sowing, aralık: gap): not a month on their own */
const AMBIGUOUS = new Set(['ocak', 'nisan', 'ekim', 'aralik']);
/** English month names; abbreviations (jan, sept) count only next to a day or a year */
const MONTHS_EN = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_EN_RE = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
/** English month names that are also ordinary words: a month on their own only after "in/during/since" */
const AMBIGUOUS_EN = new Set(['may', 'march']);
const monthEn = (name: string) => MONTHS_EN.findIndex((mo) => mo.startsWith(name.slice(0, 3)));

/** Start of the local day (UTC ms) */
function localDayStart(t: number): number {
  const tz = tzMs();
  return Math.floor((t + tz) / DAY) * DAY - tz;
}

function localParts(t: number): { y: number; m: number; d: number; dow: number } {
  const x = new Date(t + tzMs());
  return { y: x.getUTCFullYear(), m: x.getUTCMonth(), d: x.getUTCDate(), dow: (x.getUTCDay() + 6) % 7 };
}

function localDate(y: number, m: number, d = 1): number {
  return Date.UTC(y, m, d) - tzMs();
}

function day(y: number, m: number, d: number, label: string): TimeRange | null {
  const from = localDate(y, m, d);
  // An invalid date (31 February) rolls over in the calendar: rejected
  const p = localParts(from);
  if (p.y !== y || p.m !== m || p.d !== d) return null;
  return { from, to: from + DAY, label };
}

function monthRange(y: number, m: number, label: string, anyYear = false): TimeRange {
  return { from: localDate(y, m), to: localDate(m === 11 ? y + 1 : y, (m + 1) % 12), label, ...(anyYear ? { month: m } : {}) };
}

/** Month/day without a year: if it lies in the future, last year is meant */
function pastYear(y: number, m: number, d: number, now: number): number {
  return localDate(y, m, d) > now ? y - 1 : y;
}

const UNIT: Record<string, number> = { gun: 1, hafta: 7, ay: 30, yil: 365, sene: 365, day: 1, week: 7, month: 30, year: 365 };
const NUMBERS = ['bir', 'iki', 'uc', 'dort', 'bes', 'alti', 'yedi'];
const NUMBERS_EN = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
/** "3", "uc", "three" → number; anything else ("a", no number) → 1 */
const count = (w: string) => (/^\d+$/.test(w) ? Number(w) : Math.max(NUMBERS.indexOf(w), NUMBERS_EN.indexOf(w)) + 1 || 1);

export function parseTimeRange(query: string, nowMs: number = Date.now()): TimeRange | null {
  const q = ` ${foldTr(query).replace(/[’'`]/g, ' ').replace(/[^\p{L}\p{N}.\-/]+/gu, ' ')} `;
  const today = localDayStart(nowMs);
  const now = localParts(nowMs);

  // ISO date: 2026-09-10
  let m = q.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
  if (m) return day(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[0]);
  // Dotted date: 10.09.2026
  m = q.match(/\b(\d{1,2})[./](\d{1,2})[./](20\d\d)\b/);
  if (m) return day(Number(m[3]), Number(m[2]) - 1, Number(m[1]), m[0]);
  // "10 eylul 2026", "10 eylul"
  m = q.match(new RegExp(`\\b(\\d{1,2}) (${MONTH_RE})\\w* (20\\d\\d)\\b`));
  if (m) return day(Number(m[3]), MONTHS.indexOf(m[2]!), Number(m[1]), m[0].trim());
  m = q.match(new RegExp(`\\b(\\d{1,2}) (${MONTH_RE})\\w*`));
  if (m) {
    const mo = MONTHS.indexOf(m[2]!);
    const d = Number(m[1]);
    return day(pastYear(now.y, mo, d, nowMs), mo, d, m[0].trim());
  }
  // "10 September 2026", "10th of September", "September 10, 2026", "Sep 10"
  m = q.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH_EN_RE}) (20\\d\\d)\\b`));
  if (m) return day(Number(m[3]), monthEn(m[2]!), Number(m[1]), m[0].trim());
  m = q.match(new RegExp(`\\b(${MONTH_EN_RE}) (\\d{1,2})(?:st|nd|rd|th)? (20\\d\\d)\\b`));
  if (m) return day(Number(m[3]), monthEn(m[1]!), Number(m[2]), m[0].trim());
  m = q.match(new RegExp(`\\b(\\d{1,2})(st|nd|rd|th)? (of )?(${MONTH_EN_RE})\\b`));
  // "10 may" alone is too easily not a date ("top 10 may be enough"): it needs "10th" or "of"
  if (m && (m[4] !== 'may' || m[2] || m[3])) {
    const mo = monthEn(m[4]!);
    const d = Number(m[1]);
    return day(pastYear(now.y, mo, d, nowMs), mo, d, m[0].trim());
  }
  m = q.match(new RegExp(`\\b(${MONTH_EN_RE}) (\\d{1,2})(?:st|nd|rd|th)?\\b`));
  if (m) {
    const mo = monthEn(m[1]!);
    const d = Number(m[2]);
    return day(pastYear(now.y, mo, d, nowMs), mo, d, m[0].trim());
  }
  // "eylul 2026", "eylulde", "eylul ayinda"
  m = q.match(new RegExp(`\\b(${MONTH_RE})\\w* (20\\d\\d)\\b`));
  if (m) return monthRange(Number(m[2]), MONTHS.indexOf(m[1]!), m[0].trim());
  for (const x of q.matchAll(new RegExp(`\\b(${MONTH_RE})( ?(da|de|ta|te)| ayinda| ayi| ayindan)?\\b`, 'g'))) {
    // An ambiguous month name counts as a month only with "ayında/ayı" or with a suffix ("ekimde")
    if (AMBIGUOUS.has(x[1]!) && !x[2]) continue;
    const mo = MONTHS.indexOf(x[1]!);
    return monthRange(pastYear(now.y, mo, 1, nowMs), mo, x[0].trim(), true);
  }
  // "September 2026", "in September", "September"
  m = q.match(new RegExp(`\\b(${MONTH_EN_RE}) (20\\d\\d)\\b`));
  if (m) return monthRange(Number(m[2]), monthEn(m[1]!), m[0].trim());
  for (const x of q.matchAll(new RegExp(`\\b(?:(in|during|since) )?(${MONTHS_EN.join('|')})\\b`, 'g'))) {
    if (AMBIGUOUS_EN.has(x[2]!) && !x[1]) continue;
    const mo = MONTHS_EN.indexOf(x[2]!);
    return monthRange(pastYear(now.y, mo, 1, nowMs), mo, x[0].trim(), true);
  }

  if (/\bbugun|\btoday\b/.test(q)) return { from: today, to: today + DAY, label: 'today', relative: true };
  if (/\bdun(ku|den|e)?\b|(?<!day before )\byesterday\b/.test(q)) return { from: today - DAY, to: today, label: 'yesterday', relative: true };
  if (/\b(evvelsi gun|onceki gun|day before yesterday)/.test(q)) return { from: today - 2 * DAY, to: today - DAY, label: 'day before yesterday', relative: true };

  // "son 3 gun", "son 2 hafta", "son bir ay"; "last 3 days", "past two weeks", "past week"
  m = q.match(/\bson (\d+|bir|iki|uc|dort|bes|alti|yedi) (gun|hafta|ay|yil|sene)/) ?? q.match(/\b(?:last|past) (\d+|one|two|three|four|five|six|seven) (day|week|month|year)/) ?? q.match(/\bpast ()(day|week|month|year)\b/);
  if (m) {
    const n = count(m[1]!);
    return { from: today + DAY - n * UNIT[m[2]!]! * DAY, to: today + DAY, label: m[0].trim(), relative: true };
  }
  // "3 gun once", "2 hafta once", "3 days ago", "a week ago": around that unit
  m = q.match(/\b(\d+|bir|iki|uc) (gun|hafta|ay) (once|evvel)/) ?? q.match(/\b(\d+|a|an|one|two|three) (day|week|month)s? ago\b/);
  if (m) {
    const n = count(m[1]!);
    const span = UNIT[m[2]!]! * DAY;
    const at = today - n * span;
    return m[2] === 'gun' || m[2] === 'day' ? { from: at, to: at + DAY, label: m[0].trim(), relative: true } : { from: at - span / 2, to: at + span / 2 + DAY, label: m[0].trim(), relative: true };
  }

  const weekStart = today - now.dow * DAY;
  if (/\bbu hafta(ki|da)?\b|\bthis week\b/.test(q)) return { from: weekStart, to: today + DAY, label: 'this week', relative: true };
  if (/\b(gecen|onceki) hafta(ki|da)?\b|\b(last|previous) week\b/.test(q)) return { from: weekStart - 7 * DAY, to: weekStart, label: 'last week', relative: true };
  if (/\bbu ay(ki|da)?\b|\bthis month\b/.test(q)) return { from: localDate(now.y, now.m), to: today + DAY, label: 'this month', relative: true };
  if (/\b(gecen|onceki) ay(ki|da)?\b|\b(last|previous) month\b/.test(q)) {
    const y = now.m === 0 ? now.y - 1 : now.y;
    return { ...monthRange(y, (now.m + 11) % 12, 'last month'), relative: true };
  }
  if (/\bbu (yil|sene)(ki|da|de)?\b|\bthis year\b/.test(q)) return { from: localDate(now.y, 0), to: today + DAY, label: 'this year', relative: true };
  if (/\b(gecen|onceki) (yil|sene)(ki|de|da)?\b|\b(last|previous) year\b/.test(q)) return { from: localDate(now.y - 1, 0), to: localDate(now.y, 0), label: 'last year', relative: true };
  // A year on its own only with a suffix or a preposition: "2025'te", "2025 yılında", "in 2025" (not a 2026 that appears as a version or a number)
  m = q.match(/\b(20\d\d) ?(de|da|te|ta|yilinda)\b/) ?? q.match(/\b(?:in|during) (20\d\d)\b/);
  if (m) return { from: localDate(Number(m[1]), 0), to: localDate(Number(m[1]) + 1, 0), label: m[1]! };
  return null;
}

/** Dates in a text (ISO, dotted, "10 Eylül 2026", "Eylül 2026", "10 September 2026", "September 10, 2026", "September 2026"): each a day or month range */
export function datesInText(text: string): TimeRange[] {
  const q = ` ${foldTr(text).replace(/[’'`]/g, ' ')} `;
  const out: TimeRange[] = [];
  for (const m of q.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)/g)) { const r = day(Number(m[1]), Number(m[2]) - 1, Number(m[3]), m[0]); if (r) out.push(r); }
  for (const m of q.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](20\d\d)\b/g)) { const r = day(Number(m[3]), Number(m[2]) - 1, Number(m[1]), m[0]); if (r) out.push(r); }
  for (const m of q.matchAll(new RegExp(`\\b(\\d{1,2}) (${MONTH_RE})\\w* (20\\d\\d)\\b`, 'g'))) { const r = day(Number(m[3]), MONTHS.indexOf(m[2]!), Number(m[1]), m[0]); if (r) out.push(r); }
  for (const m of q.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH_EN_RE}) (20\\d\\d)\\b`, 'g'))) { const r = day(Number(m[3]), monthEn(m[2]!), Number(m[1]), m[0]); if (r) out.push(r); }
  for (const m of q.matchAll(new RegExp(`\\b(${MONTH_EN_RE}) (\\d{1,2})(?:st|nd|rd|th)?,? (20\\d\\d)\\b`, 'g'))) { const r = day(Number(m[3]), monthEn(m[1]!), Number(m[2]), m[0]); if (r) out.push(r); }
  for (const m of q.matchAll(new RegExp(`(?<!\\d )\\b(${MONTH_RE})\\w* (20\\d\\d)\\b`, 'g'))) out.push(monthRange(Number(m[2]), MONTHS.indexOf(m[1]!), m[0]));
  for (const m of q.matchAll(new RegExp(`(?<!\\d(?:st|nd|rd|th)? (?:of )?)\\b(${MONTH_EN_RE}) (20\\d\\d)\\b`, 'g'))) out.push(monthRange(Number(m[2]), monthEn(m[1]!), m[0]));
  return out.slice(0, 20);
}

const overlaps = (a: TimeRange, b: { from: number; to: number }) => a.from < b.to && b.from < a.to;

/**
 * How an entry falls into the range: 'text' if its text has a date in that range (an explicit mention,
 * stronger), 'time' if only its creation/update time is in the range, null if neither. For a month
 * question without a year (e.g. "Mart'ta", "in March") the month of a date in the text matches whatever the year.
 */
export function matchRange(range: TimeRange, times: { createdAt?: string; updatedAt?: string; text?: string }): 'text' | 'time' | null {
  if (times.text) {
    for (const d of datesInText(times.text)) {
      if (overlaps(range, d)) return 'text';
      if (range.month !== undefined && localParts(d.from).m === range.month && d.to - d.from <= 31 * DAY) return 'text';
    }
  }
  for (const t of [times.createdAt, times.updatedAt]) {
    const ms = t ? Date.parse(t) : NaN;
    if (Number.isFinite(ms) && ms >= range.from && ms < range.to) return 'time';
  }
  return null;
}

export function inRange(range: TimeRange, times: { createdAt?: string; updatedAt?: string; text?: string }): boolean {
  return matchRange(range, times) !== null;
}

/** Time words and question words without content (the analyzer's folded prefix-5 terms), Turkish then English */
const TIME_TERMS = new Set(['dun', 'dunku', 'bugun', 'gecen', 'hafta', 'son', 'gun', 'gunde', 'gunu', 'ay', 'ayda', 'ayind', 'yil', 'yilda', 'sene', 'once', 'evvel', 'oncek', 'evvels', 'ocak', 'subat', 'mart', 'nisan', 'mayis', 'hazir', 'temmu', 'agust', 'eylul', 'ekim', 'kasim', 'arali',
  'today', 'yeste', 'last', 'past', 'day', 'days', 'week', 'weeks', 'month', 'year', 'years', 'ago', 'previ', 'befor', 'janua', 'febru', 'march', 'april', 'may', 'june', 'july', 'augus', 'septe', 'octob', 'novem', 'decem']);
const GENERIC_TERMS = new Set(['yapti', 'yapil', 'yapto', 'neler', 'neydi', 'degis', 'oldu', 'olan', 'olmus', 'hangi', 'isler', 'is', 'konus', 'calis', 'uzeri', 'etti', 'ettik', 'yeni', 'var', 'mi', 'mu', 'kim', 'nerde', 'nered',
  'done', 'made', 'make', 'happe', 'chang', 'work', 'worke', 'worki', 'talk', 'talke', 'discu', 'new', 'thing', 'anyth', 'somet', 'task', 'tasks', 'get', 'got', 'went', 'going']);

/**
 * Does the question carry no content besides the time expression ("dün ne yaptık", "what did we do yesterday"):
 * if so the lexical and semantic arms are noise and the time arm must dominate. Input: analyzer terms.
 */
export function contentless(terms: string[]): boolean {
  return terms.every((t) => TIME_TERMS.has(t) || GENERIC_TERMS.has(t) || /^=?[\d.\-/]+$/.test(t) || t.startsWith('=20'));
}

/**
 * Time arm: the entries that fall into the range (those with the date in their text first, then newest) and
 * the weight of the arm. If the range covers most of the corpus (for "in September", nearly every entry was
 * written in September) the arm does not discriminate; its weight drops with coverage: (1 - coverage)².
 */
export function timeArm<T extends { key: string; createdAt?: string; updatedAt: string; text: string }>(range: TimeRange, entries: T[], depth: number): { items: T[]; weight: number } {
  const hits: Array<{ e: T; how: 'text' | 'time' }> = [];
  for (const e of entries) { const how = matchRange(range, e); if (how) hits.push({ e, how }); }
  if (!hits.length) return { items: [], weight: 0 };
  // For an absolute date question ("what happened on 10 September") the entry that mentions that date comes first,
  // for a relative one ("what did we do yesterday") the entry written in that range
  const first = range.relative ? 'time' : 'text';
  hits.sort((a, b) => (a.how === b.how ? b.e.updatedAt.localeCompare(a.e.updatedAt) : a.how === first ? -1 : 1));
  const coverage = hits.length / Math.max(1, entries.length);
  return { items: hits.slice(0, depth).map((h) => h.e), weight: (1 - coverage) ** 2 };
}
