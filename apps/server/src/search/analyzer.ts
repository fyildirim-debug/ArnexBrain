/**
 * Shared Turkish-aware analyzer: the memory BM25 index (both indexing and querying) and the local tool
 * finder produce the same terms. Steps: NFC → toLocaleLowerCase('tr') (İ→i, I→ı) → ASCII
 * folding (ç→c, ğ→g, ı→i, ö→o, ş→s, ü→u, â/î/û) → words → the first 5 letters of every word
 * ("prefix-5": trims Turkish inflection suffixes crudely but cheaply) + identifiers in full.
 *
 * Measured (XQuAD-tr sentence retrieval, BM25 MRR@10): old tokenizer 65.3 → prefix-5 74.0. The old
 * tokenizer split "İstanbul" into "stanbul" and "İZMİR" into "zmi".
 *
 * Memory key generation (memoryKeySlug, derivedKey) does NOT use this module: the keys of
 * existing entries must not change.
 */
const FOLD: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };

/** Short, very frequent conjunctions/prepositions and question words, Turkish and English (in folded form); 2 letters and below are dropped anyway */
export const STOPWORDS = new Set([
  've', 'ile', 'bir', 'bu', 'su', 'o', 'da', 'de', 'icin', 'ama', 'her', 'gibi', 'daha', 'cok', 'en', 'the', 'a', 'is', 'of', 'to',
  'and', 'for', 'are', 'was', 'were', 'with', 'from', 'that', 'this', 'these', 'those', 'has', 'have', 'had', 'but', 'its', 'you', 'your', 'our', 'their', 'they', 'them',
  'what', 'which', 'who', 'how', 'why', 'when', 'where', 'does', 'did', 'will', 'would', 'should', 'could', 'been', 'into', 'than', 'then', 'there', 'about', 'also',
]);

/** Prefix length: the best measured between 4 (merges too much) and 6-7 (keeps the suffixes) */
export const PREFIX = 5;

/** Prefix of identifier terms: cannot clash with word prefixes */
export const EXACT = '=';

/** NFC + Turkish lowercase + ASCII folding; non-Turkish accents (é, ñ) are dropped too */
export function foldTr(text: string): string {
  return String(text ?? '')
    .normalize('NFC')
    .toLocaleLowerCase('tr')
    .replace(/[çğıöşüâîû]/g, (ch) => FOLD[ch] ?? ch)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
}

/**
 * Folded words (3+ letters, no stop words); no prefix is applied. A suffix after an apostrophe
 * is dropped: "Rusya'dan" → "rusya" (so that "dan" does not become a term of its own and match unrelated entries).
 */
export function words(text: string): string[] {
  return foldTr(text)
    .replace(/(?<=[a-z0-9])['’][a-z]+/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

/**
 * All tokens that contain a digit, dot, hyphen or underscore: keys (git-commit-signature),
 * domains (example.com), IPs, model ids (glm-5.3-flash), tool names
 * (knowledge_memory_ask), dates and ports. Turkish apostrophe suffixes (example.com'da) are dropped.
 */
export function identifiers(text: string): string[] {
  const out: string[] = [];
  for (const raw of foldTr(text).split(/[^a-z0-9._'’-]+/)) {
    const token = raw.replace(/['’][a-z]*$/, '').replace(/['’]/g, '').replace(/^[._-]+|[._-]+$/g, '');
    if (token.length >= 2 && /[0-9._-]/.test(token) && /[a-z0-9]/.test(token)) out.push(token);
  }
  return out;
}

/**
 * BM25 terms (repeats are kept: term frequency counts). Prefix-5 terms + identifiers as separate
 * terms with the `=` prefix; "example.com" yields both "examp"+"com" and "=example.com".
 */
export function analyze(text: string): string[] {
  const terms = words(text).map((w) => w.slice(0, PREFIX));
  for (const id of identifiers(text)) terms.push(EXACT + id);
  return terms;
}
