import { hexId, sha256hex } from '../crypto.js';
import { jaccard } from '../memory/galaxy.js';
import { RowConflict, W, packJson, unpackJson, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { DesiredEdge, EdgeEnd, EdgeRepo, Provenance } from './edges.js';

/**
 * Theme and area summaries: versioned rows tied to their sources. The same content lands on the same row
 * (`hexId('su', sid, contentHash)`). When a new summary is written, among the current rows of the same level the older version of the same
 * `sid`, those listed in `replaces` and those whose members overlap by more than half become `stale`
 * (with CAS); none is deleted. Each member is also an open `summarizes` edge (summary → fact).
 * Members are stored by id: a renamed fact stays a member.
 */

export type SummaryLevel = 'theme' | 'area';

export interface SummaryItem {
  id: string;
  name: string;
  summary: string;
  members: string[];
  conflicts?: Array<{ a: string; b: string; reason: string }>;
  updatedAt: string;
  staleAt?: string;
  supersededBy?: string;
}

export const summaryContentHash = (level: SummaryLevel, item: SummaryItem): string =>
  sha256hex(JSON.stringify([item.id, level, item.name, item.summary, item.members, level === 'theme' ? item.conflicts ?? [] : []]));

export const summaryRowId = (sid: string, contentHash: string): string => hexId('su', sid, contentHash);

export interface SummaryRowOptions {
  status: 'current' | 'stale';
  validFrom: string;
  validTo?: string | null;
  supersededBy?: string | null;
  supersededByRow?: string | null;
  model?: string | null;
  jobId?: string | null;
  episodeId?: string | null;
  origin: string;
}

export function summaryRow(level: SummaryLevel, item: SummaryItem, ids: Array<string | null>, o: SummaryRowOptions): { id: string; contentHash: string; data: Record<string, unknown> } {
  const contentHash = summaryContentHash(level, item);
  return {
    id: summaryRowId(item.id, contentHash),
    contentHash,
    data: {
      sid: item.id, level, name: item.name.slice(0, 120), summary: item.summary, members: packJson({ ids, keys: item.members }), memberCount: item.members.length,
      memberHash: sha256hex(item.members.join('\n')), conflicts: packJson(level === 'theme' ? item.conflicts ?? [] : []), status: o.status, validFrom: o.validFrom, validTo: o.validTo ?? null,
      updatedAt: item.updatedAt, supersededBy: o.supersededBy ?? null, supersededByRow: o.supersededByRow ?? null, model: o.model ?? null, jobId: o.jobId ?? null, episodeId: o.episodeId ?? null,
      contentHash, origin: o.origin,
    },
  };
}

/** Summary row → the panel's StoredTheme/StoredArea shape (member id is converted to the current key) */
export function summaryItem(row: StoredRow, keyOf: (id: string) => string | undefined): SummaryItem & { level: SummaryLevel; rowId: string; status: string } {
  const members = unpackJson<{ ids?: Array<string | null>; keys?: string[] }>(row.members, {});
  const keys = (members.keys ?? []).map((k, i) => (members.ids?.[i] ? keyOf(String(members.ids[i])) ?? k : k));
  const iso = (v: unknown) => (v ? new Date(Date.parse(String(v))).toISOString() : undefined);
  return {
    id: String(row.sid), name: String(row.name ?? ''), summary: String(row.summary ?? ''), members: keys, ...(row.level === 'theme' ? { conflicts: unpackJson(row.conflicts, []) } : {}), updatedAt: iso(row.updatedAt) ?? String(row.$updatedAt),
    ...(row.status === 'stale' ? { staleAt: iso(row.validTo) ?? iso(row.$updatedAt), ...(row.supersededBy ? { supersededBy: String(row.supersededBy) } : {}) } : {}),
    level: row.level as SummaryLevel, rowId: row.$id, status: String(row.status),
  };
}

export class SummaryRepo {
  constructor(
    private readonly rows: RowStore,
    private readonly edges: EdgeRepo,
  ) {}

  async list(level: SummaryLevel, status?: 'current' | 'stale'): Promise<StoredRow[]> {
    const out: StoredRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.rows.list(V3.summaries, { where: [W.eq('level', level), ...(status ? [W.eq('status', status)] : [])], order: [['updatedAt', 'asc']], limit: 100, cursorAfter: cursor });
      out.push(...page);
      if (page.length < 100) return out;
      cursor = page[page.length - 1]!.$id;
    }
  }

  async versions(sid: string): Promise<StoredRow[]> {
    return this.rows.list(V3.summaries, { where: [W.eq('sid', sid)], order: [['validFrom', 'asc']], limit: 1000 });
  }

  /** Writes the new summary, opens the membership edges and marks the summaries it replaces as stale */
  async save(level: SummaryLevel, item: SummaryItem, replaces: string[], resolve: (key: string) => EdgeEnd | undefined, p: Provenance & { model?: string | null }): Promise<string> {
    const now = new Date().toISOString();
    const ends = item.members.map(resolve);
    const { id, data } = summaryRow(level, item, ends.map((e) => e?.id ?? null), { status: 'current', validFrom: now, origin: 'live', model: p.model ?? null, jobId: p.jobId ?? null, episodeId: p.episodeId ?? null });
    try {
      await this.rows.create(V3.summaries, id, data);
    } catch (err) {
      if (!(err instanceof RowConflict) || err.kind !== 'exists') throw err;
      // The same content was written before: if it went stale it becomes current again
      const have = await this.rows.get(V3.summaries, id);
      if (have?.status === 'stale') await this.rows.update(V3.summaries, id, { status: 'current', validTo: null, supersededBy: null, supersededByRow: null }, String(have.$updatedAt));
    }
    const self: EdgeEnd = { kind: 'summary', id, key: item.id };
    const members: DesiredEdge[] = ends.filter((e): e is EdgeEnd => !!e && e.kind === 'fact').map((e) => ({ type: 'summarizes', src: self, dst: e, weight: 1, from: 'fact' }));
    await this.edges.openMany(members, { ...p, createdBy: p.createdBy ?? `summary:${level}`, at: now });
    const keys = new Set(item.members);
    const replaced = new Set(replaces);
    for (const row of await this.list(level, 'current')) {
      if (row.$id === id) continue;
      const stored = unpackJson<{ keys?: string[] }>(row.members, {}).keys ?? [];
      if (row.sid !== item.id && !replaced.has(String(row.sid)) && jaccard(stored, keys) < 0.5) continue;
      try {
        await this.rows.update(V3.summaries, row.$id, { status: 'stale', validTo: now, supersededBy: item.id, supersededByRow: id }, String(row.$updatedAt));
      } catch (err) {
        if (!(err instanceof RowConflict)) throw err;
        console.warn(`[storage] stale summary could not be marked (${level}/${String(row.sid)}): the row changed meanwhile`);
      }
    }
    return id;
  }
}
