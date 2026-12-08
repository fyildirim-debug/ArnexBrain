import { hexId } from '../crypto.js';
import { memoryKeySlug } from '../memory/slug.js';
import type { RowStore, StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';

/**
 * Aliases: former key → fact. A single lookup is a single `getRow` (id = hexId('al', ns, norm)).
 * Keys longer than 36 characters and renames also resolve. The `save()` match does not change
 * (current key only); an alias is used only when `get(ref)` finds nothing.
 */

export type AliasNs = 'fact' | 'fact-id';
export type AliasKind = 'current' | 'former' | 'trashed' | 'legacy_id';

export const aliasNorm = (ns: AliasNs, alias: string): string => (ns === 'fact' ? memoryKeySlug(alias) : String(alias).trim().toLowerCase().slice(0, 128));
export const aliasId = (ns: AliasNs, alias: string): string => hexId('al', ns, aliasNorm(ns, alias));

export interface AliasFact {
  id: string;
  key: string;
}

export class AliasRepo {
  constructor(private readonly rows: RowStore) {}

  static row(ns: AliasNs, alias: string, targetId: string, kind: AliasKind, origin: string, at = new Date().toISOString()): { id: string; data: Record<string, unknown> } {
    return { id: aliasId(ns, alias), data: { ns, alias: aliasNorm(ns, alias), targetId, kind, active: kind !== 'trashed', origin, createdAt: at, updatedAt: at } };
  }

  private async put(ns: AliasNs, alias: string, targetId: string, kind: AliasKind): Promise<void> {
    if (!aliasNorm(ns, alias)) return;
    const { id, data } = AliasRepo.row(ns, alias, targetId, kind, 'live');
    const { createdAt: _c, ...patch } = data;
    const have = await this.rows.get(V3.aliases, id);
    if (have) await this.rows.update(V3.aliases, id, patch);
    else await this.rows.upsert(V3.aliases, id, data);
  }

  get(ns: AliasNs, alias: string): Promise<StoredRow | null> {
    return aliasNorm(ns, alias) ? this.rows.get(V3.aliases, aliasId(ns, alias)) : Promise.resolve(null);
  }

  /**
   * After a head change (best effort):
   *  - create/restore → key is `current`;
   *  - rename → new key `current`, and the old key `former` if it points to this fact;
   *  - trash → key is `trashed` (inactive) unless it is the current name of another fact.
   * If a new fact is created with an old key, the alias goes back to it as `current`.
   */
  async onCommit(kind: 'create' | 'update' | 'trash' | 'restore', before: AliasFact | null, after: AliasFact | null): Promise<void> {
    if (kind === 'trash' && before) {
      const have = await this.get('fact', before.key);
      if (!have || have.targetId === before.id) await this.put('fact', before.key, before.id, 'trashed');
      return;
    }
    if (!after) return;
    await this.put('fact', after.key, after.id, 'current');
    if (kind === 'update' && before && aliasNorm('fact', before.key) !== aliasNorm('fact', after.key)) {
      const old = await this.get('fact', before.key);
      if (!old || old.targetId === after.id) await this.put('fact', before.key, after.id, 'former');
    }
  }

  /** Key or legacy id → fact id (active aliases: current, former, legacy_id) */
  async resolve(ref: string): Promise<{ targetId: string; kind: AliasKind } | null> {
    for (const ns of ['fact', 'fact-id'] as const) {
      const row = await this.get(ns, ref).catch(() => null);
      if (row && row.active !== false && row.targetId && row.kind !== 'trashed') return { targetId: String(row.targetId), kind: row.kind as AliasKind };
    }
    return null;
  }

  /** Id of the trashed fact (for a history query by key) */
  async trashed(ref: string): Promise<string | null> {
    const row = await this.get('fact', ref).catch(() => null);
    return row?.kind === 'trashed' && row.targetId ? String(row.targetId) : null;
  }
}
