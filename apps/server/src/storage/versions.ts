import { hexId, openText, sealText } from '../crypto.js';
import { factHash, type FactLike } from '../store/heads.js';
import { RowConflict, W, chunks, packJson, unpackJson, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';

/**
 * Fact versions (fact_versions): unbounded history, written BEFORE the head. The id derives from the content
 * (`hexId('fv', factId, revision, snapshotHash)`): a retry, the initial version written by live code,
 * an entry from the legacy history blob and the migration all land on the same row. The trash marker gets a separate id
 * (so it does not collide with the version of the same content). Rows are only created; the one exception is "Delete permanently"
 * (real deletion on request): in that fact's snapshots the text is replaced with a marker and the digest is
 * recomputed from the new snapshot. The digest and id are keyed (factHash, HMAC): the deleted
 * text cannot be recovered or verified by dictionary from the id or the digest.
 */

export type VersionOp = 'create' | 'update' | 'touch' | 'merge' | 'trash' | 'restore' | 'purge' | 'baseline' | 'reconcile' | 'legacy-history' | 'legacy-merge-backup';
export type VersionOrigin = 'live' | 'legacy' | 'baseline' | 'reconcile';

/** The text in a snapshot after "Delete permanently" */
export const PURGED_TEXT = '[permanently deleted]';
/** Operations whose history counts as permanent regardless of the chain */
const ANCHORED = new Set<string>(['legacy-history', 'legacy-merge-backup', 'baseline', 'reconcile']);
export const MARKER_OPS = ['trash', 'restore', 'purge'] as const;

export interface VersionInput {
  entry: FactLike;
  op: VersionOp;
  origin: VersionOrigin;
  reason: string;
  actor?: string;
  prev?: string | null;
  episodeId?: string | null;
  jobId?: string | null;
  meta?: Record<string, unknown> | null;
  recordedAt?: string;
}

export const snapshotHash = (e: FactLike): string => factHash(e);

/** Version id: separate so the trash marker does not collide with the version of the same content */
export function versionId(factId: string, revision: number, hash: string, op?: string): string {
  return op === 'trash' ? hexId('fv', factId, revision, hash, 'trash') : hexId('fv', factId, revision, hash);
}

export const purgeVersionId = (factId: string, trashVersionId: string): string => hexId('fv', factId, 'purge', trashVersionId);

/** Snapshot: MemoryEntry fields (tags as an array) */
export function snapshotOf(e: FactLike): Record<string, unknown> {
  let tags = e.tags;
  if (typeof tags === 'string') {
    try {
      tags = JSON.parse(tags || '[]') as string[];
    } catch {
      tags = [];
    }
  }
  return { id: e.id, key: e.key, text: e.text, category: e.category, project: e.project ?? null, tags, pinned: e.pinned === true, source: e.source, revision: Number(e.revision), createdAt: e.createdAt, updatedAt: e.updatedAt };
}

export class VersionRepo {
  constructor(private readonly rows: RowStore) {}

  /** Row data for migration and live writes */
  static row(input: VersionInput): { id: string; hash: string; data: Record<string, unknown> } {
    const e = input.entry;
    const hash = snapshotHash(e);
    const id = versionId(e.id, Number(e.revision), hash, input.op);
    return {
      id,
      hash,
      data: {
        factId: e.id, key: e.key, revision: Number(e.revision), op: input.op, origin: input.origin, reason: String(input.reason ?? '').slice(0, 400), actor: String(input.actor ?? e.source ?? '').slice(0, 64),
        snapshot: sealText(JSON.stringify(snapshotOf(e))), snapshotHash: hash, prevVersionId: input.prev ?? null, episodeId: input.episodeId ?? null, jobId: input.jobId ?? null,
        meta: input.meta ? packJson(input.meta) : null, recordedAt: input.recordedAt ?? new Date().toISOString(),
      },
    };
  }

  /** Creates; if the id exists and the digest is the same it is success (retry), if different an error */
  async write(input: VersionInput): Promise<string> {
    const { id, hash, data } = VersionRepo.row(input);
    try {
      await this.rows.create(V3.versions, id, data);
    } catch (err) {
      if (!(err instanceof RowConflict) || err.kind !== 'exists') throw err;
      const have = await this.rows.get(V3.versions, id, ['snapshotHash']);
      if (have?.snapshotHash !== hash) throw err;
    }
    return id;
  }

  /**
   * All versions of a fact, oldest first. For two versions written in the same millisecond recordedAt is equal
   * and the database order is undefined: ties are broken by row order ($sequence).
   */
  async forFact(factId: string): Promise<StoredRow[]> {
    const out: StoredRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.rows.list(V3.versions, { where: [W.eq('factId', factId)], order: [['recordedAt', 'asc']], limit: 100, cursorAfter: cursor });
      out.push(...page);
      if (page.length < 100) break;
      cursor = page[page.length - 1]!.$id;
    }
    return out.sort((a, b) => Date.parse(String(a.recordedAt)) - Date.parse(String(b.recordedAt)) || Number(a.$sequence) - Number(b.$sequence));
  }

  /** All trash / restore / permanent-delete markers (with the trash snapshot) */
  async markers(): Promise<StoredRow[]> {
    const out: StoredRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.rows.list(V3.versions, { where: [W.eq('op', ...MARKER_OPS)], order: [['recordedAt', 'asc']], limit: 100, cursorAfter: cursor, select: ['factId', 'key', 'revision', 'op', 'recordedAt', 'reason', 'meta', 'prevVersionId', 'snapshot'] });
      out.push(...page);
      if (page.length < 100) return out;
      cursor = page[page.length - 1]!.$id;
    }
  }

  /** The latest marker of a fact (trash | restore | purge) */
  static latestMarker(rows: StoredRow[]): StoredRow | null {
    const marks = rows.filter((r) => (MARKER_OPS as readonly string[]).includes(String(r.op)));
    return marks.sort((a, b) => Date.parse(String(a.recordedAt)) - Date.parse(String(b.recordedAt)) || Number(a.$sequence) - Number(b.$sequence)).at(-1) ?? null;
  }

  async get(id: string): Promise<StoredRow | null> {
    return this.rows.get(V3.versions, id);
  }

  /** Decodes the snapshot (if permanently deleted the text is the marker) */
  static decode(row: StoredRow): (FactLike & { tags: string[] }) | null {
    if (!row.snapshot) return null;
    try {
      return JSON.parse(openText(String(row.snapshot))) as FactLike & { tags: string[] };
    } catch {
      return null;
    }
  }

  static meta(row: StoredRow): Record<string, unknown> {
    return unpackJson<Record<string, unknown>>(row.meta, {});
  }

  /**
   * Committed versions: legacy/baseline/reconcile versions and those carried over from legacy sources; those reached from the head through the `prevVersionId`
   * chain; for a fact without a head, those reached from the latest trash version. A version that could not be
   * linked to a head (write interrupted halfway) does not enter history.
   */
  static committed(rows: StoredRow[], headVersionId: string | null | undefined): Set<string> {
    const byId = new Map(rows.map((r) => [r.$id, r]));
    // Those carried over from legacy sources (history, merge backup, old trash) are evidence: independent of the chain
    const out = new Set<string>(rows.filter((r) => ANCHORED.has(String(r.op)) || r.origin === 'legacy').map((r) => r.$id));
    const seen = new Set<string>();
    const walk = (start: string | null | undefined) => {
      let cur = start ? byId.get(start) : undefined;
      while (cur && !seen.has(cur.$id)) {
        seen.add(cur.$id);
        out.add(cur.$id);
        cur = cur.prevVersionId ? byId.get(String(cur.prevVersionId)) : undefined;
      }
    };
    if (headVersionId) walk(headVersionId);
    else {
      const marker = VersionRepo.latestMarker(rows);
      if (marker) walk(marker.$id);
    }
    return out;
  }

  /**
   * Permanent deletion: first a `purge` marker is written (the migration never writes this fact's old text again), then
   * in all of the fact's snapshots the text becomes "[permanently deleted]" and `snapshotHash` becomes the digest of the new
   * snapshot (the integrity check stays consistent; no digest of the old text remains anywhere).
   * Id and times do not change.
   */
  async purge(factId: string, trashVersionId: string, entry: FactLike, ctx: { actor?: string; episodeId?: string | null }): Promise<{ id: string; rewritten: number }> {
    const id = purgeVersionId(factId, trashVersionId);
    try {
      await this.rows.create(V3.versions, id, {
        factId, key: entry.key, revision: Number(entry.revision), op: 'purge', origin: 'live', reason: 'permanently deleted', actor: String(ctx.actor ?? 'panel').slice(0, 64), snapshot: null,
        snapshotHash: null, prevVersionId: trashVersionId, episodeId: ctx.episodeId ?? null, jobId: null, meta: packJson({ purged: true }), recordedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (!(err instanceof RowConflict) || err.kind !== 'exists') throw err;
    }
    let rewritten = 0;
    for (const batch of chunks(await this.forFact(factId), 20)) {
      for (const row of batch) {
        const snap = VersionRepo.decode(row);
        if (!snap || snap.text === PURGED_TEXT) continue;
        const erased = { ...snap, text: PURGED_TEXT };
        await this.rows.update(V3.versions, row.$id, { snapshot: sealText(JSON.stringify(erased)), snapshotHash: factHash(erased), meta: packJson({ ...VersionRepo.meta(row), purged: id }) });
        rewritten++;
      }
    }
    return { id, rewritten };
  }
}
