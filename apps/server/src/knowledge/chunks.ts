import { createHash } from 'node:crypto';
import { analyze } from '../search/analyzer.js';
import { MemoryIndex } from '../memory/retrieval.js';
import type { MemoryEntry } from '../memory/service.js';
import { cosine, embedProfile, semanticEnabled, type SemanticMemoryIndex } from '../memory/vector.js';
import { redactSecrets } from '../redact.js';
import type { KnowledgeDoc } from './service.js';

/**
 * Hybrid search over knowledge documents. The document body (and its attached files) is
 * split into sections by markdown headings, and long sections into chunks of at most 2,000 characters at paragraph boundaries (that is the semantic model's input size). Each
 * chunk gets the context header "Document › File › Heading › Subheading". Chunk text is stripped of
 * secrets before it enters the index (secret scan); the excerpt is taken from the stripped text too.
 *
 * Ranking: Turkish-aware BM25 (prefix-5 analyzer) + semantic model (bge-m3), RRF (k=60); a document's score is
 * the score of its best chunk. If semantics is off or the model cannot be loaded only the lexical order is used.
 * No model call; vectors are cached in the same file as the memory vectors under the `kchunk:` prefix.
 */

/** Semantic model input is limited to 2,000 characters (vector.ts): the chunk should be seen in full */
export const CHUNK_MAX = 2000;
const RRF_K = 60;
/** A document that matches only semantically must be this close to the best similarity */
export const SEMANTIC_MARGIN = 0.05;
const DEPTH = 50;

export interface KnowledgeChunk {
  id: string;
  slug: string;
  version: number;
  /** Context header: Document › File › Heading › Subheading */
  header: string;
  text: string;
  file: string | null;
}

interface Section { path: string[]; text: string }

/** Sections by markdown heading (# lines inside a code block do not count as headings) */
export function splitSections(body: string): Section[] {
  const out: Section[] = [];
  const stack: string[] = [];
  let lines: string[] = [];
  let fence = false;
  const flush = () => {
    const text = lines.join('\n').trim();
    // A section that is only a heading (a subheading follows right away) does not become a chunk of its own
    if (text && !/^#{1,6}\s+[^\n]*$/.test(text)) out.push({ path: [...stack], text });
    lines = [];
  };
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = fence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      stack.length = Math.min(stack.length, level - 1);
      while (stack.length < level - 1) stack.push('');
      stack[level - 1] = h[2]!.trim();
    }
    lines.push(line);
  }
  flush();
  return out.map((s) => ({ ...s, path: s.path.filter(Boolean) }));
}

/** Splits long text into chunks of at most `max` characters at paragraph boundaries (else sentence, else fixed length) */
export function splitLength(text: string, max = CHUNK_MAX): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  const push = (piece: string) => {
    if (!cur) cur = piece;
    else if (cur.length + 2 + piece.length <= max) cur += '\n\n' + piece;
    else {
      out.push(cur);
      cur = piece;
    }
  };
  for (const para of text.split(/\n{2,}/)) {
    if (para.length <= max) { push(para); continue; }
    // If a paragraph alone is too long split into sentences, and a sentence that is too long into fixed lengths
    for (const sentence of para.split(/(?<=[.!?])\s+/)) {
      if (sentence.length <= max) push(sentence);
      else for (let i = 0; i < sentence.length; i += max) push(sentence.slice(i, i + max));
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function chunkDoc(d: Pick<KnowledgeDoc, 'slug' | 'title' | 'version' | 'body' | 'files'>): KnowledgeChunk[] {
  const out: KnowledgeChunk[] = [];
  const sources = [{ file: null as string | null, body: d.body ?? '' }, ...(d.files ?? []).map((f) => ({ file: f.path, body: f.body }))];
  for (const src of sources) {
    for (const sec of splitSections(src.body)) {
      for (const piece of splitLength(sec.text)) {
        const text = redactSecrets(piece).text.trim();
        if (!text) continue;
        out.push({ id: `${d.slug}#${out.length}`, slug: d.slug, version: d.version, header: [d.title, src.file, ...sec.path].filter(Boolean).join(' › '), text, file: src.file });
      }
    }
  }
  return out;
}

export interface ChunkHit { chunk: KnowledgeChunk; score: number; lexicalRank: number | null; semanticRank: number | null; /** semantic similarity (cosine); null if the semantic arm did not run */ similarity: number | null }
export interface DocHit { slug: string; score: number; best: ChunkHit }

/** Excerpt: the start of the chunk (heading line skipped), at most `max` characters, a single line */
export function excerpt(c: KnowledgeChunk, max = 280): string {
  const body = c.text.replace(/^#{1,6}\s+[^\n]*\n+/, '').replace(/\s+/g, ' ').trim();
  return body.length > max ? body.slice(0, max - 1).trimEnd() + '…' : body;
}

export class KnowledgeSearch {
  private cache: { fingerprint: string; chunks: KnowledgeChunk[]; byId: Map<string, KnowledgeChunk>; index: MemoryIndex } | null = null;

  constructor(private readonly semantic: SemanticMemoryIndex | null) {}

  private build(docs: KnowledgeDoc[]) {
    const fingerprint = docs.map((d) => `${d.slug}:${d.version}`).sort().join('|');
    if (this.cache?.fingerprint === fingerprint) return this.cache;
    const chunks = docs.flatMap((d) => chunkDoc(d));
    const meta = new Map(docs.map((d) => [d.slug, d]));
    const entries: MemoryEntry[] = chunks.map((c, i) => {
      const d = meta.get(c.slug)!;
      // The description joins the lexical index of the document's first chunk (the title is already in the context header)
      const first = i === 0 || chunks[i - 1]!.slug !== c.slug;
      return { id: c.id, key: c.id, text: `${c.header}\n${first && d.description ? d.description + '\n' : ''}${c.text}`, category: 'fact', project: d.project, tags: d.tags.filter((t) => !t.includes(':')), pinned: false, source: 'knowledge', revision: c.version, createdAt: d.updatedAt, updatedAt: d.updatedAt };
    });
    this.cache = { fingerprint, chunks, byId: new Map(chunks.map((c) => [c.id, c])), index: new MemoryIndex(entries, analyze) };
    return this.cache;
  }

  /** Hybrid ranking at chunk level (best first) */
  async chunks(docs: KnowledgeDoc[], query: string, opts: { semantic?: boolean } = {}): Promise<ChunkHit[]> {
    const q = query.trim();
    if (!q || !docs.length) return [];
    const { chunks, byId, index } = this.build(docs);
    const lexical = index.rank(q, DEPTH).map(([id]) => id);
    let dense: string[] = [];
    const similarity = new Map<string, number>();
    if (opts.semantic !== false && this.semantic && semanticEnabled()) {
      try {
        const qv = await this.semantic.embed('query', q);
        const scored: Array<[string, number]> = [];
        for (const c of chunks) {
          const text = `${c.header}\n${c.text}`;
          const v = await this.semantic.embed('passage', text, `kchunk:${c.id}`, createHash('sha1').update(text).digest('hex').slice(0, 12));
          const s = cosine(qv, v);
          similarity.set(c.id, s);
          if (s >= embedProfile().thresholds.search) scored.push([c.id, s]);
        }
        dense = scored.sort((a, b) => b[1] - a[1]).slice(0, DEPTH).map(([id]) => id);
        this.semantic.forget('kchunk:', new Set(chunks.map((c) => `kchunk:${c.id}`)));
      } catch {
        dense = [];
      }
    }
    const scores = new Map<string, number>();
    const lr = new Map(lexical.map((id, i) => [id, i]));
    const dr = new Map(dense.map((id, i) => [id, i]));
    for (const [id, rank] of lr) scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
    for (const [id, rank] of dr) scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
    return [...scores]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id, score]) => ({ chunk: byId.get(id)!, score, lexicalRank: lr.get(id) ?? null, semanticRank: dr.get(id) ?? null, similarity: similarity.get(id) ?? null }))
      .filter((h) => h.chunk);
  }

  /**
   * Document level: the best chunk of each document; the document's score is that chunk's score. A
   * document with a lexical match is always returned; a document that matches only semantically is
   * returned if it is within `SEMANTIC_MARGIN` of the best similarity (at most 3). The semantic arm gives
   * every chunk a similarity, so otherwise all documents would be returned; in measurements relevant
   * semantic matches scored 0.40–0.52 and irrelevant ones 0.24–0.44 (an absolute threshold does not separate them).
   */
  async docs(docs: KnowledgeDoc[], query: string, opts: { semantic?: boolean } = {}): Promise<DocHit[]> {
    const best = new Map<string, ChunkHit>();
    // A document's lexical match and its highest similarity can be in any of its chunks
    const lexical = new Set<string>();
    const top = new Map<string, number>();
    for (const hit of await this.chunks(docs, query, opts)) {
      const slug = hit.chunk.slug;
      if (!best.has(slug)) best.set(slug, hit);
      if (hit.lexicalRank !== null) lexical.add(slug);
      if (hit.similarity !== null) top.set(slug, Math.max(top.get(slug) ?? -1, hit.similarity));
    }
    const peak = Math.max(-1, ...top.values());
    let semanticOnly = 0;
    const out: DocHit[] = [];
    for (const b of best.values()) {
      if (!lexical.has(b.chunk.slug)) {
        if ((top.get(b.chunk.slug) ?? -1) < peak - SEMANTIC_MARGIN || semanticOnly >= 3) continue;
        semanticOnly++;
      }
      out.push({ slug: b.chunk.slug, score: b.score, best: b });
    }
    return out;
  }
}
