import { createHash } from 'node:crypto';
import { EXACT, analyze, foldTr } from '../search/analyzer.js';
import type { ToolDef } from '../skills/manifest.js';
import { BUILTIN_KEYWORDS } from './keywords.js';

/**
 * Free local tool finder (brain_route). The catalog can hold hundreds of tools; the request is ranked
 * against the tool cards in two ways and the results are fused with RRF (k=60):
 *  - lexical: the same analyzer as memory (prefix-5 + exact identifiers), the tool name is split into
 *    words at '_'; a name word match weighs more than a description match, a rare term more than a
 *    frequent one (IDF). If only a common verb (add, list, delete, search, read, save, get, update, show)
 *    matches, the name match counts as weak: the knowledge_* tools carry these verbs in their names and
 *    pulled "list X" requests to themselves (35.5% of the lexical errors in the measurement).
 *  - semantic: memory's local embedding model (bge-m3); card vectors are cached by the card's digest.
 * It is deterministic, changes no data and sends nothing to the network.
 *
 * Measured (eval/route-cases.json, 121 labelled requests, 116 tools; pnpm route:eval): old lexical
 * top-1 37.2%; old hybrid (lexical + e5, enriched card) top-1 43.8% / top-5 68.6%;
 * current hybrid with e5 top-1 52.9% / top-5 71.9%, with bge-m3 top-1 58.7% / top-5 77.7%.
 *
 * Search hints: tool cards did not carry the user's words (a "block" request does not match
 * the description "adds an IP access rule"). Every tool got `keywords` in its manifest (routing/keywords.ts
 * for built-in skills); a hint feeds both the lexical index (heavier than the description, lighter than the
 * name) and the semantic card. On 171 requests (44 written before the hints) hybrid top-1 58% → 88%, top-5 78% → 99%.
 * The same person wrote the hints and the questions, so the gain in real use is expected to be lower.
 */

export interface ToolParamCard {
  type: string;
  required: boolean;
  description: string;
  enum?: string[];
}

/** Routing card of a tool: the ranking and the candidate view returned to the client come from the same data */
export interface ToolCard {
  name: string;
  skillTitle: string;
  title: string | null;
  description: string;
  params: Record<string, ToolParamCard>;
  readOnly: boolean;
  destructive: boolean;
  /** Search hints (manifest `keywords`): the words a user says when asking for this job */
  keywords?: string[];
}

export function toolCard(name: string, skillTitle: string, tool: ToolDef): ToolCard {
  const params: Record<string, ToolParamCard> = {};
  for (const [key, p] of Object.entries(tool.params)) params[key] = { type: p.type, required: !!p.required, description: p.description, ...(p.enum ? { enum: [...p.enum] } : {}) };
  // A package skill carries its hints in its manifest; those of built-in skills are in routing/keywords.ts
  const keywords = tool.keywords?.length ? tool.keywords : BUILTIN_KEYWORDS[name];
  return { name, skillTitle, title: tool.title ?? null, description: tool.description, params, readOnly: tool.readOnly, destructive: tool.destructive, ...(keywords?.length ? { keywords: [...keywords] } : {}) };
}

/** Enriched card: full name (split into words) + skill + title + description + parameter names + search hints */
export function cardText(card: ToolCard): string {
  const params = Object.keys(card.params);
  return `${card.name.replace(/_/g, ' ')}. ${card.skillTitle}: ${card.title ? `${card.title}. ` : ''}${card.description}${params.length ? ` Parameters: ${params.join(', ')}.` : ''}${card.keywords?.length ? ` Example requests: ${card.keywords.join('; ')}.` : ''}`;
}

/** Cache version of the card vector: re-embedded when the card text changes */
export const cardVersion = (card: ToolCard) => createHash('sha256').update(cardText(card)).digest('hex').slice(0, 16);

/** Common verbs, Turkish and English, whose name match counts as weak when nothing else matches (in analyzer form) */
export const COMMON_VERBS = new Set(analyze('ekle listele sil ara oku kaydet getir güncelle göster add list delete search read save get update show'));

const KEY_WEIGHT = 5;
const DESC_WEIGHT = 2;
/** Search hint match: heavier than the description (the user's own words), lighter than the name */
const HINT_WEIGHT = 4;
const VERB_ONLY_WEIGHT = 1;
/** Clear decision threshold: the best score is at least this much and at least 3 times the second (no wrong clear decision in the measurement) */
const CLEAR_MIN = 15;
const CLEAR_RATIO = 3;
export const RRF_K = 60;
/**
 * The lexical rank enters RRF only for tools that reach this share of the best lexical score. A weak match
 * on a single shared word used to collect the "in both lists" bonus and move ahead of the semantically
 * nearest tool (top-1 in the measurement: without hints 58.3 → 59.8; with hints 86.0 → 88.3).
 */
const LEXICAL_FLOOR = 0.4;

/** Lexical index of the catalog: built once per request (~1 ms for 116 tools) */
export class ToolIndex {
  private readonly keyTerms: Array<Set<string>>;
  private readonly textTerms: Array<Set<string>>;
  private readonly hintTerms: Array<Set<string>>;
  private readonly df = new Map<string, number>();

  constructor(readonly cards: ToolCard[]) {
    this.keyTerms = cards.map((c) => new Set(analyze(c.name.replace(/_/g, ' '))));
    this.textTerms = cards.map((c) => new Set(analyze(`${c.skillTitle} ${c.title ?? ''} ${c.description} ${Object.keys(c.params).join(' ')}`)));
    this.hintTerms = cards.map((c) => new Set(analyze((c.keywords ?? []).join(' '))));
    cards.forEach((_, i) => {
      for (const t of new Set([...this.keyTerms[i]!, ...this.textTerms[i]!, ...this.hintTerms[i]!])) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    });
  }

  private idf(term: string): number {
    const n = this.df.get(term) ?? 0;
    return Math.log(1 + (this.cards.length - n + 0.5) / (n + 0.5));
  }

  /** Tools named in full in the request (e.g. "find it with example_search") */
  named(request: string): string[] {
    const lowered = foldTr(request);
    return this.cards.map((c) => c.name).filter((name) => new RegExp(`(^|[^a-z0-9_])${name.replace(/[^a-z0-9_]/gi, '')}($|[^a-z0-9_])`, 'i').test(lowered));
  }

  /**
   * Lexical scores (only > 0), highest first; catalog order on ties. `hints: false` does not count search
   * hints: a clear decision (the router runs the tool itself) rests only on the tool's own name and
   * description; a hint match alone does not run a tool.
   */
  lexical(request: string, opts: { hints?: boolean } = {}): Array<{ name: string; score: number }> {
    const hints = opts.hints !== false;
    const terms = [...new Set(analyze(request))];
    const out: Array<{ name: string; score: number; index: number }> = [];
    this.cards.forEach((card, i) => {
      const keys = this.keyTerms[i]!;
      const hits = terms.filter((t) => keys.has(t));
      const verbOnly = hits.length > 0 && hits.every((t) => COMMON_VERBS.has(t));
      let score = 0;
      for (const t of terms) {
        if (keys.has(t)) score += (verbOnly ? VERB_ONLY_WEIGHT : KEY_WEIGHT) * this.idf(t);
        else if (hints && this.hintTerms[i]!.has(t)) score += HINT_WEIGHT * this.idf(t);
        else if (this.textTerms[i]!.has(t)) score += DESC_WEIGHT * this.idf(t);
      }
      // The full-name term (=example_search) beats everything
      if (terms.includes(EXACT + card.name)) score += 100;
      if (score > 0) out.push({ name: card.name, score, index: i });
    });
    return out.sort((a, b) => b.score - a.score || a.index - b.index).map(({ name, score }) => ({ name, score }));
  }
}

export interface LocalDecision {
  choice: string;
  /** local confidence between 0 and 1 */
  confidence: number;
  /** Is it clear enough for the router to run the tool itself */
  clear: boolean;
}

/**
 * Local decision. It counts as clear if the request contains the full name of exactly one tool, or the best
 * candidate is clearly ahead of the second on the lexical score; otherwise candidates are suggested to the client.
 */
export function localDecision(request: string, index: ToolIndex): LocalDecision | null {
  if (!index.cards.length) return null;
  const named = index.named(request);
  if (named.length === 1) return { choice: named[0]!, confidence: 0.99, clear: true };
  const [top, second] = index.lexical(request, { hints: false });
  if (!top) return null;
  const runnerUp = second?.score ?? 0;
  const margin = top.score / Math.max(1, runnerUp);
  const clear = named.length === 0 && top.score >= CLEAR_MIN && runnerUp * CLEAR_RATIO <= top.score;
  return { choice: top.name, confidence: Math.round(Math.min(0.95, 0.5 + Math.min(margin, 4) / 10 + Math.min(top.score, 40) / 200) * 100) / 100, clear };
}

/** Memory's embedding function (same signature as SemanticMemoryIndex.embed) */
export type Embedder = (kind: 'query' | 'passage', text: string, cacheId?: string, version?: string) => Promise<ArrayLike<number>>;

export interface RankedTool {
  name: string;
  score: number;
  /** rank starting at 1; null if there is no match on that path */
  lexicalRank: number | null;
  semanticRank: number | null;
}

export interface ToolRanking {
  ranked: RankedTool[];
  /** hybrid: lexical + semantic; lexical: the model is off or could not be loaded */
  mode: 'hybrid' | 'lexical';
  /** Why the semantic path could not be used */
  note?: string;
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < a.length && i < b.length; i++) s += a[i]! * b[i]!;
  return s;
};

/**
 * Ranks the request against the catalog: the lexical (strong matches only) and semantic ranks are fused with RRF (k=60);
 * tools named in full in the request go first, those that match nothing go last. Without an embedding function, with the
 * model off (ARNEX_SEMANTIC=off) or failing to load, only the lexical rank is returned.
 */
export async function rankTools(request: string, catalog: ToolCard[] | ToolIndex, opts: { embed?: Embedder } = {}): Promise<ToolRanking> {
  const index = catalog instanceof ToolIndex ? catalog : new ToolIndex(catalog);
  const lexical = index.lexical(request);
  const lexicalRank = new Map(lexical.map((x, i) => [x.name, i + 1]));
  let semantic: string[] | null = null;
  let note: string | undefined;
  if (opts.embed && index.cards.length) {
    try {
      const query = await opts.embed('query', request);
      const scored: Array<{ name: string; s: number }> = [];
      for (const card of index.cards) scored.push({ name: card.name, s: dot(query, await opts.embed('passage', cardText(card), `tool:${card.name}`, cardVersion(card))) });
      semantic = scored.sort((a, b) => b.s - a.s).map((x) => x.name);
    } catch (err) {
      note = err instanceof Error ? err.message : String(err);
    }
  }
  const semanticRank = new Map((semantic ?? []).map((name, i) => [name, i + 1]));
  const score = new Map<string, number>();
  const floor = (lexical[0]?.score ?? 0) * LEXICAL_FLOOR;
  lexical.forEach((x, i) => { if (x.score >= floor) score.set(x.name, (score.get(x.name) ?? 0) + 1 / (RRF_K + i + 1)); });
  for (const [name, r] of semanticRank) score.set(name, (score.get(name) ?? 0) + 1 / (RRF_K + r));
  const named = new Set(index.named(request));
  const order = new Map(index.cards.map((c, i) => [c.name, i]));
  // Tools that match on no path go last, in catalog order: the ranking always covers the whole catalog
  for (const card of index.cards) if (!score.has(card.name)) score.set(card.name, 0);
  const ranked = [...score]
    .map(([name, s]) => ({ name, score: s + (named.has(name) ? 1 : 0), lexicalRank: lexicalRank.get(name) ?? null, semanticRank: semanticRank.get(name) ?? null }))
    .sort((a, b) => b.score - a.score || order.get(a.name)! - order.get(b.name)!);
  return { ranked, mode: semantic ? 'hybrid' : 'lexical', ...(note ? { note } : {}) };
}
