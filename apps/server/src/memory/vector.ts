import fs from 'node:fs/promises';
import path from 'node:path';
import type { MemoryEntry } from './service.js';
import { resourceGuard } from '../resource-guard.js';
import { ANN_MIN, ProjectedIndex } from './ann.js';

type Extractor = (text: string) => Promise<Float32Array>;

/** Vector held in memory: Float32Array instead of number[] (4 bytes per element instead of 8) */
export type Vector = Float32Array;

/**
 * Embedding model profile. The cosine distribution differs a lot between models (two unrelated entries
 * score ~0.80 with e5, ~0.43 with bge-m3), so the thresholds come with the profile. The bge-m3 thresholds
 * are the percentile equivalents of the e5 thresholds on a memory-like corpus (eval/memory-cases.json).
 */
export interface EmbedProfile {
  key: 'bge-m3' | 'e5-small';
  id: string;
  pooling: 'mean' | 'cls';
  /** e5 expects the "query: " / "passage: " prefixes; bge-m3 takes no prefix */
  prefix: { query: string; passage: string };
  thresholds: {
    /** lowest similarity in the semantic search arm (filters nothing in practice, ranking is left to RRF) */
    search: number;
    /** automatic Vault/document link candidate (seed ↔ entry) */
    link: number;
    /** strong neighbour for bridging/matching */
    neighbour: number;
    /** neuron map semantic link: [lower bound, span from the lower bound to full weight] */
    edge: [number, number];
    /** pruning: near duplicate (bge-m3 measurement: real duplicates 0.89–0.95, different facts on the same subject 0.63–0.80) */
    duplicate: number;
  };
}

export const EMBED_PROFILES: Record<EmbedProfile['key'], EmbedProfile> = {
  'bge-m3': {
    key: 'bge-m3', id: 'Xenova/bge-m3', pooling: 'cls', prefix: { query: '', passage: '' },
    thresholds: { search: 0.1, link: 0.58, neighbour: 0.53, edge: [0.45, 0.28], duplicate: 0.86 },
  },
  'e5-small': {
    key: 'e5-small', id: 'Xenova/multilingual-e5-small', pooling: 'mean', prefix: { query: 'query: ', passage: 'passage: ' },
    thresholds: { search: 0.35, link: 0.87, neighbour: 0.85, edge: [0.82, 0.14], duplicate: 0.95 },
  },
};

/** Active profile: ARNEX_EMBED_MODEL=e5-small switches back to the older model (default bge-m3) */
export function embedProfile(): EmbedProfile {
  const want = (process.env.ARNEX_EMBED_MODEL ?? 'bge-m3').toLowerCase();
  return EMBED_PROFILES[want as EmbedProfile['key']] ?? EMBED_PROFILES['bge-m3'];
}

/** After a failed load no retry is made for this long (not every query should wait for a download) */
const RETRY_AFTER_MS = 10 * 60_000;
const SAVE_DELAY_MS = 30_000;
/** Query vector cache (LRU): the same question or request is not embedded again */
const QUERY_CACHE = 256;

/**
 * One model per process: MemoryService.invalidate() or a new service instance does not
 * reload the ONNX session. ARNEX_SEMANTIC=off turns it off entirely (tests).
 */
let extractor: Extractor | null = null;
let loading: Promise<Extractor> | null = null;
let failedAt = 0;

export function semanticEnabled(): boolean {
  return (process.env.ARNEX_SEMANTIC ?? 'on').toLowerCase() !== 'off';
}

async function loadExtractor(): Promise<Extractor> {
  if (extractor) return extractor;
  if (!semanticEnabled()) throw new Error('Semantic search is off (ARNEX_SEMANTIC=off)');
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_MS) throw new Error('The semantic model failed to load recently; local lexical search is in use');
  loading ??= (async () => {
    const profile = embedProfile();
    const pipe = await createPipeline(profile);
    extractor = async (text: string) => {
      const output = await pipe(text, { pooling: profile.pooling, normalize: true });
      // Copy: the tensor's buffer is not retained
      return Float32Array.from(output.data as Float32Array);
    };
    return extractor;
  })().catch((err: Error & { cause?: unknown }) => {
    loading = null;
    failedAt = Date.now();
    lastError = `${err.message}${err.cause ? ` (${String((err.cause as Error).message ?? err.cause)})` : ''}`;
    console.warn('[memory] could not load the semantic model:', lastError);
    throw err;
  });
  return loading;
}

let lastError: string | null = null;
/** For the panel: is the model loaded, which one, what was the last error */
export function semanticStatus(): { ready: boolean; model: string; error: string | null } {
  return { ready: !!extractor, model: embedProfile().key, error: extractor ? null : lastError };
}

/**
 * Model files are read first from the directory baked into the image (ARNEX_MODEL_DIR, downloaded
 * during the Dockerfile build); if they are not there they are downloaded into the HF_HOME cache.
 * At runtime nothing depends on a network download.
 */
export async function createPipeline(profile: EmbedProfile = embedProfile()) {
  const { pipeline, env } = await import('@huggingface/transformers');
  const baked = process.env.ARNEX_MODEL_DIR;
  const bakedReady = baked ? await fs.stat(path.join(baked, profile.id, 'onnx', 'model_quantized.onnx')).then(() => true, () => false) : false;
  env.cacheDir = bakedReady ? baked! : process.env.HF_HOME || '/app/runtime/huggingface';
  // Thread limit: embedding work must not eat the cores of the other services on the server (Appwrite, mail, games)
  const threads = Math.max(1, Math.min(16, Number(process.env.ARNEX_EMBED_THREADS ?? 4) || 4));
  return pipeline('feature-extraction', profile.id, { dtype: 'q8', session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 } });
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let score = 0;
  for (let i = 0; i < a.length && i < b.length; i++) score += a[i]! * b[i]!;
  return score;
}

// The disk format did not change: base64 of the float32 bytes. Old files are read as they are.
const toB64 = (v: Vector) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
/** A corrupt entry or one of the wrong length returns null (skipped, recomputed from the text) */
const fromB64 = (s: string): Vector | null => {
  const bytes = Buffer.from(String(s ?? ''), 'base64');
  if (!bytes.length || bytes.length % 4) return null;
  // A fresh aligned buffer: the offset in the Buffer pool may not be a multiple of 4
  const vector = new Float32Array(bytes.length / 4);
  new Uint8Array(vector.buffer).set(bytes);
  return vector.every(Number.isFinite) ? vector : null;
};

/**
 * Local multilingual semantic index. Vectors are cached by id + version and
 * (if a path is given) written to disk: thousands of entries are not re-embedded
 * on restart. Memory, the Vault (public metadata only) and knowledge documents can be
 * compared with the same model. Search is brute-force cosine; at 1024 dimensions tens of
 * thousands of entries take milliseconds, so no separate vector database is needed.
 */
export class SemanticMemoryIndex {
  private vectors = new Map<string, { version: string; vector: Vector }>();
  /** Query text → vector; Map insertion order is the LRU order */
  private queries = new Map<string, Vector>();
  private loaded: Promise<void> | null = null;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly persistPath: string | null = null) {}

  private async ensureLoaded(): Promise<void> {
    if (!this.persistPath) return;
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(this.persistPath!, 'utf8')) as { model?: string; items?: Record<string, [string, string]> };
        if (raw.model !== embedProfile().id) return;
        let dims = 0;
        for (const [id, item] of Object.entries(raw.items ?? {})) {
          if (this.vectors.has(id) || !Array.isArray(item)) continue;
          const vector = fromB64(item[1]);
          // An unreadable vector or one of a different dimension is skipped: it is re-embedded from the entry's text
          if (!vector || (dims && vector.length !== dims)) continue;
          dims ||= vector.length;
          this.vectors.set(id, { version: String(item[0] ?? ''), vector });
        }
      } catch {
        /* file missing or corrupt: recomputed */
      }
    })();
    await this.loaded;
  }

  private scheduleSave(): void {
    if (!this.persistPath) return;
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save().catch(() => undefined);
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** Writes the cache to disk (atomically); also called on shutdown */
  async save(): Promise<void> {
    if (!this.persistPath || !this.dirty) return;
    this.dirty = false;
    const items: Record<string, [string, string]> = {};
    for (const [id, v] of this.vectors) items[id] = [v.version, toB64(v.vector)];
    await fs.mkdir(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ model: embedProfile().id, items }));
    await fs.rename(tmp, this.persistPath);
  }

  get size(): number {
    return this.vectors.size;
  }

  /**
   * Generic text embedding (prefix from the profile: "query:"/"passage:" for e5, none for bge-m3). A vector
   * with a cacheId is stored by id + version (and written to disk); query vectors without an id are
   * kept in an in-process LRU cache.
   */
  async embed(kind: 'query' | 'passage', text: string, cacheId?: string, version = ''): Promise<Vector> {
    const input = `${embedProfile().prefix[kind]}${text.slice(0, 2000)}`;
    if (cacheId) {
      await this.ensureLoaded();
      const hit = this.vectors.get(cacheId);
      if (hit && hit.version === version) return hit.vector;
    } else {
      const hit = this.queries.get(input);
      if (hit) {
        this.queries.delete(input);
        this.queries.set(input, hit);
        return hit;
      }
    }
    const vector = await (await loadExtractor())(input);
    if (cacheId) {
      this.vectors.set(cacheId, { version, vector });
      this.scheduleSave();
    } else {
      this.queries.set(input, vector);
      if (this.queries.size > QUERY_CACHE) this.queries.delete(this.queries.keys().next().value!);
    }
    return vector;
  }

  private passage(entry: MemoryEntry): Promise<Vector> {
    const text = `${entry.key}. ${entry.text}. ${entry.project ?? ''}. ${entry.tags.filter((t) => !t.includes(':')).join(' ')}`;
    return this.embed('passage', text, `memory:${entry.key}`, `${entry.revision}:${entry.updatedAt}`);
  }

  /**
   * A separate vector for search hints (hints.ts): it is not mixed into the entry's own vector, so the neighbour,
   * link and duplicate thresholds do not change. In search an entry scores the higher of its two vectors.
   */
  hintsOf: ((e: MemoryEntry) => { text: string; version: string } | null) | null = null;

  private async hintVector(entry: MemoryEntry): Promise<Vector | null> {
    const h = this.hintsOf?.(entry);
    if (!h) return null;
    return this.embed('passage', `${entry.key}. ${h.text}`, `hint:${entry.key}`, h.version);
  }

  async search(entries: MemoryEntry[], query: string, limit: number, minScore = embedProfile().thresholds.search): Promise<Array<{ entry: MemoryEntry; score: number }>> {
    if (!query.trim() || !entries.length) return [];
    const queryVector = await this.embed('query', query);
    // Vector ladder: two-stage search in a large corpus (when the projected index is ready)
    if (entries.length >= ANN_MIN) {
      const staged = await this.searchStaged(entries, queryVector, limit, minScore);
      if (staged) return staged;
    }
    const results: Array<{ entry: MemoryEntry; score: number }> = [];
    for (const entry of entries) {
      let score = cosine(queryVector, await this.passage(entry));
      const hint = await this.hintVector(entry);
      if (hint) score = Math.max(score, cosine(queryVector, hint));
      if (score >= minScore) results.push({ entry, score });
    }
    this.prune(new Set(entries.map((e) => `memory:${e.key}`)), 'memory:');
    this.prune(new Set(entries.filter((e) => this.hintsOf?.(e)).map((e) => `hint:${e.key}`)), 'hint:');
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  // ---------------------------------------------------------------- vector ladder (ann.ts)

  private ann: ProjectedIndex | null = null;
  /** Id in the index → version (re-projected when the entry changes) */
  private annVersions = new Map<string, string>();
  private annBuilding: Promise<void> | null = null;

  /**
   * Two-stage search. If the index is incomplete (first build, bulk import) it returns null for this query (brute
   * force carries on) and the index is completed in the background, yielding to the event loop; a handful of
   * changes are applied at query time. Deleted entries are removed from the index.
   */
  private async searchStaged(entries: MemoryEntry[], queryVector: Vector, limit: number, minScore: number): Promise<Array<{ entry: MemoryEntry; score: number }> | null> {
    const byId = new Map<string, MemoryEntry>();
    const stale: MemoryEntry[] = [];
    for (const e of entries) {
      const id = `memory:${e.key}`;
      byId.set(id, e);
      const hint = this.hintsOf?.(e) ?? null;
      if (hint) byId.set(`hint:${e.key}`, e);
      if (this.annVersions.get(id) !== `${e.revision}:${e.updatedAt}` || (this.annVersions.get(`hint:${e.key}`) ?? null) !== (hint?.version ?? null)) stale.push(e);
    }
    if (!this.ann || stale.length > 256) {
      this.annBuilding ??= this.buildStaged(stale).finally(() => { this.annBuilding = null; });
      return null;
    }
    for (const e of stale) await this.index(e);
    for (const id of [...this.annVersions.keys()]) if (!byId.has(id)) { this.ann.delete(id); this.annVersions.delete(id); }
    // An entry may come up with both its own and its hint vector: the higher score stays
    const seen = new Set<string>();
    const out: Array<{ entry: MemoryEntry; score: number }> = [];
    for (const r of this.ann.search(queryVector, limit * 2, { allow: (id) => byId.has(id) })) {
      const entry = byId.get(r.id)!;
      if (r.score < minScore || seen.has(entry.key)) continue;
      seen.add(entry.key);
      out.push({ entry, score: r.score });
      if (out.length >= limit) break;
    }
    return out;
  }

  private async index(e: MemoryEntry): Promise<void> {
    const v = await this.passage(e);
    this.ann ??= new ProjectedIndex(v.length);
    this.ann.set(`memory:${e.key}`, v);
    this.annVersions.set(`memory:${e.key}`, `${e.revision}:${e.updatedAt}`);
    const hint = this.hintsOf?.(e) ?? null;
    const hv = hint ? await this.hintVector(e) : null;
    if (hint && hv) {
      this.ann.set(`hint:${e.key}`, hv);
      this.annVersions.set(`hint:${e.key}`, hint.version);
    } else if (this.annVersions.has(`hint:${e.key}`)) {
      this.ann.delete(`hint:${e.key}`);
      this.annVersions.delete(`hint:${e.key}`);
    }
  }

  private async buildStaged(entries: MemoryEntry[]): Promise<void> {
    for (let i = 0; i < entries.length; i++) {
      while (resourceGuard.check().tight) await new Promise((resolve) => setTimeout(resolve, 30_000));
      await this.index(entries[i]!);
      if (i % 64 === 63) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** Vectors of the entries (missing ones are computed); key → vector */
  async vectorsFor(entries: MemoryEntry[]): Promise<Map<string, Vector>> {
    const out = new Map<string, Vector>();
    for (const e of entries) out.set(e.key, await this.passage(e));
    return out;
  }

  /** Entries semantically closest to a memory entry */
  async neighbours(seed: MemoryEntry, entries: MemoryEntry[], limit: number): Promise<Array<{ entry: MemoryEntry; score: number }>> {
    const base = await this.passage(seed);
    const out: Array<{ entry: MemoryEntry; score: number }> = [];
    for (const entry of entries) if (entry.key !== seed.key) out.push({ entry, score: cosine(base, await this.passage(entry)) });
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Embeds all entries in the background; yields to the event loop after every entry so that warm-up at
   * startup does not hold up requests; waits while the server is under pressure. Returns the number embedded.
   */
  async warm(entries: MemoryEntry[]): Promise<number> {
    let n = 0;
    for (const entry of entries) {
      // Warm-up waits while the server is under pressure; a vector that is needed is computed one at a time at query time
      while (resourceGuard.check().tight) await new Promise((resolve) => setTimeout(resolve, 30_000));
      await this.passage(entry);
      await this.hintVector(entry);
      n++;
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.prune(new Set(entries.map((e) => `memory:${e.key}`)), 'memory:');
    this.prune(new Set(entries.filter((e) => this.hintsOf?.(e)).map((e) => `hint:${e.key}`)), 'hint:');
    return n;
  }

  /** Drops prefixed cache entries that no longer exist (e.g. `kchunk:` document chunks) */
  forget(prefix: string, live: Set<string>): void {
    this.prune(live, prefix);
  }

  /** Drops the vectors of deleted entries (keeps memory and the file bounded) */
  private prune(live: Set<string>, prefix: string): void {
    for (const id of this.vectors.keys()) {
      if (id.startsWith(prefix) && !live.has(id)) {
        this.vectors.delete(id);
        this.scheduleSave();
      }
    }
  }
}
