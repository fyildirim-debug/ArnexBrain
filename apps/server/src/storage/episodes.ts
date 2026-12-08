import { bodyMac, openText, sealText, sha256hex } from '../crypto.js';
import { REDACTED, redactSecrets } from '../redact.js';
import { RowConflict, W, packJson, unpackJson, type Filter, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import { AppendQueue } from './queue.js';

/**
 * Evidence log (episodes): append-only. Each process writes a sequence-numbered chain under its own
 * writer id (12 hex): `hash = sha256(prevHash, id, writer, seq, kind, source, …, bodyHash,
 * sha256(meta))`. Mutable fields (state, attempts, stateAt, lastError) are not part of the chain.
 * The body is plain text with secrets redacted, written sealed (gzip + AES-GCM);
 * `bodyHash` is a keyed digest. Bodies longer than 512 KiB are split into chunk rows.
 */

export const EPISODE_CHUNK = 512 * 1024;
export type EpisodeSource = 'mcp' | 'panel' | 'brain' | 'system' | 'legacy';
export type EpisodeState = 'na' | 'new' | 'done' | 'dead' | 'rejected';

export interface EpisodeInput {
  kind: string;
  source: EpisodeSource;
  actor: string;
  /** plain text with secrets redacted */
  body: string;
  /** immutable, non-secret metadata */
  meta?: Record<string, unknown>;
  state?: EpisodeState;
  occurredAt?: string;
  attempts?: number;
}

export interface EpisodeRef {
  id: string;
  seq: number;
  hash: string;
}

export interface Episode {
  id: string;
  kind: string;
  source: string;
  actor: string;
  occurredAt: string;
  recordedAt: string;
  writerId: string;
  seq: number | null;
  meta: Record<string, unknown>;
  state: EpisodeState;
  attempts: number;
  lastError: string | null;
  bodyHash: string;
  body: string;
}

/** The evidence store did not respond: no interactive operation is performed (502) */
export class EvidenceUnavailable extends Error {}

const isoZ = (v: unknown): string => {
  const ms = Date.parse(String(v ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v ?? '');
};

export interface HashFields {
  prevHash: string | null;
  id: string;
  writerId: string;
  seq: number | null;
  kind: string;
  source: string;
  actor: string;
  occurredAt: string;
  bodyHash: string;
  size: number;
  redactions: number;
  parentId: string | null;
  chunk: number | null;
  meta: string | null;
}

export function episodeHash(f: HashFields): string {
  return sha256hex([f.prevHash ?? '', f.id, f.writerId, f.seq ?? 0, f.kind, f.source, f.actor, isoZ(f.occurredAt), f.bodyHash, f.size, f.redactions, f.parentId ?? '', f.chunk ?? 0, sha256hex(f.meta ?? '')].join('\n'));
}

/** Chain fields from a row (excluding mutable fields) */
export function hashFieldsOf(row: StoredRow): HashFields {
  return {
    prevHash: (row.prevHash as string | null) ?? null,
    id: row.$id,
    writerId: String(row.writerId ?? ''),
    seq: row.seq === null || row.seq === undefined ? null : Number(row.seq),
    kind: String(row.kind ?? ''),
    source: String(row.source ?? ''),
    actor: String(row.actor ?? ''),
    occurredAt: String(row.occurredAt ?? ''),
    bodyHash: String(row.bodyHash ?? ''),
    size: Number(row.size ?? 0),
    redactions: Number(row.redactions ?? 0),
    parentId: (row.parentId as string | null) ?? null,
    chunk: row.chunk === null || row.chunk === undefined ? null : Number(row.chunk),
    meta: (row.meta as string | null) ?? null,
  };
}

/** Redaction count: how many times the secret marker appears in the text */
export const redactionCount = (text: string): number => text.split(REDACTED).length - 1;

/** Splits the body into chunks of at most `size` bytes, split at character boundaries */
function splitBytes(text: string, size: number): string[] {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= size) return [text];
  const parts: string[] = [];
  let start = 0;
  while (start < buf.length) {
    let end = Math.min(buf.length, start + size);
    // do not split on a UTF-8 continuation byte
    while (end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
    parts.push(buf.subarray(start, end).toString('utf8'));
    start = end;
  }
  return parts;
}

interface Prepared {
  input: EpisodeInput;
  occurredAt: string;
  parts: string[];
  meta: string;
  size: number;
  bodyHash: string;
  redactions: number;
  written: EpisodeRef[];
}

export class EpisodeLog {
  private head: { seq: number; hash: string } | null = null;

  constructor(
    private readonly rows: RowStore,
    readonly writerId: string,
    readonly queue: AppendQueue,
    /** clamps varchar columns to the real size in the schema (the chain digest is computed from the clamped value) */
    private readonly clamp: (column: string, value: string) => string = (_c, v) => v,
  ) {}

  get started(): boolean {
    return this.head !== null;
  }

  /** Anchors on the last evidence row and writes `writer-start`: writer chains are linked across deployments */
  async start(meta: Record<string, unknown> = {}): Promise<EpisodeRef> {
    const [anchor] = await this.rows.list(V3.episodes, { order: [['$sequence', 'desc']], limit: 1, select: ['writerId', 'seq', 'hash'] });
    this.head = { seq: -1, hash: String(anchor?.hash ?? '0'.repeat(64)) };
    const p = this.prepare({ kind: 'writer-start', source: 'system', actor: this.writerId, body: '', meta: { anchorId: anchor?.$id ?? null, ...meta }, state: 'na' });
    return this.queue.push(() => this.write(p), true);
  }

  private prepare(input: EpisodeInput): Prepared {
    const body = String(input.body ?? '');
    return {
      input: { ...input, kind: this.clamp('kind', input.kind), source: this.clamp('source', input.source) as EpisodeSource, actor: this.clamp('actor', String(input.actor ?? '')) },
      occurredAt: isoZ(input.occurredAt ?? new Date().toISOString()),
      parts: splitBytes(body, EPISODE_CHUNK),
      meta: packJson(input.meta ?? {}),
      size: Buffer.byteLength(body, 'utf8'),
      bodyHash: bodyMac(body),
      redactions: redactionCount(body),
      written: [],
    };
  }

  /** Single row: seq = head + 1; if the id exists an identical digest is a lost reply, otherwise the head is adopted */
  private async writeRow(p: Prepared, chunk: number): Promise<EpisodeRef> {
    for (let guard = 0; guard < 8; guard++) {
      if (!this.head) throw new Error('Evidence log not started');
      const seq = this.head.seq + 1;
      const id = `${this.writerId}-${seq.toString(16).padStart(10, '0')}`;
      const main = p.written[0];
      const part = p.parts[chunk]!;
      const fields: HashFields = {
        prevHash: this.head.hash, id, writerId: this.writerId, seq, kind: p.input.kind, source: p.input.source, actor: p.input.actor, occurredAt: p.occurredAt,
        bodyHash: chunk ? bodyMac(part) : p.bodyHash, size: chunk ? Buffer.byteLength(part) : p.size, redactions: chunk ? 0 : p.redactions,
        parentId: chunk ? main!.id : null, chunk: p.parts.length > 1 ? chunk : null, meta: chunk ? null : p.meta,
      };
      const hash = episodeHash(fields);
      const state = chunk ? 'na' : p.input.state ?? 'na';
      try {
        const { id: _id, ...columns } = fields;
        await this.rows.create(V3.episodes, id, {
          ...columns, hash, recordedAt: new Date().toISOString(), body: sealText(part), state, attempts: p.input.attempts ?? 0, stateAt: new Date().toISOString(), lastError: null,
        });
        this.head = { seq, hash };
        return { id, seq, hash };
      } catch (err) {
        if (!(err instanceof RowConflict) || err.kind !== 'exists') throw err;
        const row = await this.rows.get(V3.episodes, id, ['hash', 'seq']);
        if (row && row.hash === hash) {
          this.head = { seq, hash };
          return { id, seq, hash };
        }
        // A write earlier thought "failed" actually landed: take it as the head and try the next sequence
        if (row) this.head = { seq: Number(row.seq), hash: String(row.hash) };
        else throw err;
      }
    }
    throw new Error('Evidence sequence could not resolve the conflict');
  }

  private async write(p: Prepared): Promise<EpisodeRef> {
    while (p.written.length < p.parts.length) p.written.push(await this.writeRow(p, p.written.length));
    return p.written[0]!;
  }

  /** Interactive append: waits for the ack; EvidenceUnavailable if not written within `timeoutMs` */
  appendNow(input: EpisodeInput, timeoutMs = 10_000): Promise<EpisodeRef> {
    const p = this.prepare(input);
    const run = () => this.write(p);
    return new Promise<EpisodeRef>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.queue.cancel((r) => r === run);
        reject(new EvidenceUnavailable(`Evidence could not be written within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      timer.unref?.();
      this.queue.push(run, true).then(
        (ref) => { clearTimeout(timer); resolve(ref); },
        (err: unknown) => { clearTimeout(timer); reject(err instanceof EvidenceUnavailable ? err : new EvidenceUnavailable(`Evidence could not be written: ${(err as Error)?.message ?? String(err)}`)); },
      );
    });
  }

  /** Background append (journal, brain event): buffered; the promise resolves once written (size and kind are given for the tail byte limit) */
  append(input: EpisodeInput): Promise<EpisodeRef> {
    const p = this.prepare(input);
    return this.queue.push(() => this.write(p), false, { bytes: p.size + p.meta.length + 512, label: p.input.kind });
  }

  /**
   * Mutable fields. `lastError` has secrets redacted (it may carry client input or a model reply).
   * `stateAt` if given is written as is (e.g. per-item backoff: not retried before this time);
   * otherwise now.
   */
  async setState(id: string, patch: { state?: EpisodeState; attempts?: number; lastError?: string | null; stateAt?: string }): Promise<void> {
    const { stateAt, ...rest } = patch;
    await this.rows.update(V3.episodes, id, { ...rest, ...(rest.lastError ? { lastError: this.clamp('lastError', redactSecrets(rest.lastError).text) } : {}), stateAt: stateAt ?? new Date().toISOString() });
  }

  async setStates(ids: string[], patch: { state: EpisodeState }): Promise<void> {
    for (let i = 0; i < ids.length; i += 100) await this.rows.updateMany(V3.episodes, ids.slice(i, i + 100), { ...patch, stateAt: new Date().toISOString() });
  }

  /** Opens the row (body decrypted, chunks joined) */
  async open(row: StoredRow): Promise<Episode> {
    const meta = unpackJson<Record<string, unknown>>(row.meta, {});
    let body = row.body ? openText(String(row.body)) : '';
    const chunks = Number(meta.chunks ?? 0);
    if (row.chunk === 0 || chunks > 1) {
      const rest = await this.rows.list(V3.episodes, { where: [W.eq('parentId', row.$id)], order: [['chunk', 'asc']], limit: 100 });
      for (const r of rest) body += r.body ? openText(String(r.body)) : '';
    }
    return {
      id: row.$id, kind: String(row.kind), source: String(row.source), actor: String(row.actor ?? ''), occurredAt: String(row.occurredAt), recordedAt: String(row.recordedAt ?? row.$createdAt),
      writerId: String(row.writerId ?? ''), seq: row.seq === null || row.seq === undefined ? null : Number(row.seq), meta, state: (row.state as EpisodeState) ?? 'na',
      attempts: Number(row.attempts ?? 0), lastError: (row.lastError as string | null) ?? null, bodyHash: String(row.bodyHash ?? ''), body,
    };
  }

  async get(id: string): Promise<Episode | null> {
    const row = await this.rows.get(V3.episodes, id);
    return row ? this.open(row) : null;
  }

  /** List by kind/state (without body; use open to read it) */
  list(where: Filter[], opts: { order?: 'asc' | 'desc'; limit: number; select?: string[] }): Promise<StoredRow[]> {
    return this.rows.list(V3.episodes, { where: [...where, W.isNull('parentId')], order: [['$sequence', opts.order ?? 'asc']], limit: opts.limit, select: opts.select });
  }
}
