import { hexId } from '../crypto.js';
import { RowConflict, W, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';

/**
 * Edges: typed, weighted, bitemporal, sourced link records. Until readers (search, graph) use edges they
 * read tags; every tag change opens or closes the edge through `commit()`.
 * Id: `hexId('ed', type, src, dst, epoch)`; a link reopened after closing gets a new epoch and
 * history stays. `related` is symmetric and reduced to one direction with `src.id < dst.id`.
 */

export type EdgeType = 'related' | 'depends_on' | 'part_of' | 'causes' | 'vault' | 'doc' | 'merged_into' | 'superseded_by' | 'summarizes';
export type EndKind = 'fact' | 'vault' | 'doc' | 'summary';

export interface EdgeEnd {
  kind: EndKind;
  id: string;
  key: string;
}

export interface DesiredEdge {
  type: EdgeType;
  src: EdgeEnd;
  dst: EdgeEnd;
  weight: number;
  /** when the relation started (superseded_by: the valid-until date) */
  validFrom?: string;
  /** side that carries the tag: fact tag or document tag (memory:/related:) */
  from: 'fact' | 'doc';
}

export interface Provenance {
  episodeId?: string | null;
  jobId?: string | null;
  createdBy?: string;
  confidence?: number | null;
  reason?: string;
  origin?: string;
  at?: string;
}

const end = (e: EdgeEnd) => `${e.kind}:${e.id}`;
export const pairHashOf = (type: EdgeType, src: EdgeEnd, dst: EdgeEnd): string => hexId('ed', type, end(src), end(dst));
export const edgeIdOf = (type: EdgeType, src: EdgeEnd, dst: EdgeEnd, epoch: number): string => hexId('ed', type, end(src), end(dst), epoch);

const REL: Record<string, EdgeType> = { depends_on: 'depends_on', part_of: 'part_of', cause_of: 'causes', related: 'related' };
/** same weights as service.ts:700 */
const WEIGHT: Record<EdgeType, number> = { related: 0.8, depends_on: 1, part_of: 1, causes: 1, vault: 0.6, doc: 0.6, merged_into: 1, superseded_by: 1, summarizes: 1 };

export interface FactTags {
  id: string;
  key: string;
  tags: string[];
}

/**
 * Desired edge set from tags. Key K is resolved first from live facts, then through `resolve`
 * (aliases); an unresolved tag is "dangling": no edge, a warning in the report.
 */
export function deriveEdges(facts: FactTags[], docs: Array<{ slug: string; tags: string[] }> = [], resolve: (key: string) => EdgeEnd | undefined = () => undefined): { edges: Map<string, DesiredEdge>; dangling: Array<{ key: string; tag: string }> } {
  const byKey = new Map(facts.map((f) => [f.key, f] as const));
  const lookup = (key: string): EdgeEnd | undefined => {
    const f = byKey.get(key);
    return f ? { kind: 'fact', id: f.id, key: f.key } : resolve(key);
  };
  const edges = new Map<string, DesiredEdge>();
  const dangling: Array<{ key: string; tag: string }> = [];
  const add = (e: DesiredEdge) => {
    if (e.src.kind === 'fact' && e.dst.kind === 'fact' && e.src.id === e.dst.id) return;
    const h = pairHashOf(e.type, e.src, e.dst);
    if (!edges.has(h)) edges.set(h, e);
  };
  const symmetric = (a: EdgeEnd, b: EdgeEnd, from: 'fact' | 'doc') => (a.id < b.id ? add({ type: 'related', src: a, dst: b, weight: WEIGHT.related, from }) : add({ type: 'related', src: b, dst: a, weight: WEIGHT.related, from }));
  for (const f of facts) {
    const self: EdgeEnd = { kind: 'fact', id: f.id, key: f.key };
    const validUntil = f.tags.find((t) => t.startsWith('valid-until:'))?.slice(12);
    for (const tag of f.tags) {
      let m: RegExpExecArray | null;
      if (tag.startsWith('related:')) {
        const other = lookup(tag.slice(8));
        if (other) symmetric(self, other, 'fact');
        else dangling.push({ key: f.key, tag });
      } else if ((m = /^rel:([a-z_]+):(.+)$/.exec(tag)) && REL[m[1]!]) {
        const other = lookup(m[2]!);
        if (!other) dangling.push({ key: f.key, tag });
        else if (REL[m[1]!] === 'related') symmetric(self, other, 'fact');
        else add({ type: REL[m[1]!]!, src: self, dst: other, weight: WEIGHT[REL[m[1]!]!], from: 'fact' });
      } else if (tag.startsWith('vault:') && tag.length > 6) {
        add({ type: 'vault', src: self, dst: { kind: 'vault', id: tag.slice(6), key: tag.slice(6) }, weight: WEIGHT.vault, from: 'fact' });
      } else if (tag.startsWith('doc:') && tag.length > 4) {
        add({ type: 'doc', src: self, dst: { kind: 'doc', id: tag.slice(4), key: tag.slice(4) }, weight: WEIGHT.doc, from: 'fact' });
      } else if (tag.startsWith('merged-into:')) {
        const other = lookup(tag.slice(12));
        if (other) add({ type: 'merged_into', src: self, dst: other, weight: WEIGHT.merged_into, from: 'fact' });
        else dangling.push({ key: f.key, tag });
      } else if (tag.startsWith('superseded-by:')) {
        const other = lookup(tag.slice(14));
        if (other) add({ type: 'superseded_by', src: self, dst: other, weight: WEIGHT.superseded_by, from: 'fact', ...(validUntil && Number.isFinite(Date.parse(validUntil)) ? { validFrom: new Date(Date.parse(validUntil)).toISOString() } : {}) });
        else dangling.push({ key: f.key, tag });
      }
    }
  }
  // Document side: a document with a memory:K or related:K tag → fact→document edge
  for (const d of docs) {
    for (const tag of d.tags) {
      const key = tag.startsWith('memory:') ? tag.slice(7) : tag.startsWith('related:') ? tag.slice(8) : null;
      if (!key) continue;
      const fact = lookup(key);
      if (fact?.kind === 'fact') add({ type: 'doc', src: fact, dst: { kind: 'doc', id: d.slug, key: d.slug }, weight: WEIGHT.doc, from: 'doc' });
    }
  }
  return { edges, dangling };
}

export function edgeRow(e: DesiredEdge, epoch: number, p: Provenance): { id: string; data: Record<string, unknown> } {
  const at = p.at ?? new Date().toISOString();
  return {
    id: edgeIdOf(e.type, e.src, e.dst, epoch),
    data: {
      pairHash: pairHashOf(e.type, e.src, e.dst), epoch, type: e.type, srcKind: e.src.kind, srcId: e.src.id, srcKey: e.src.key.slice(0, 96), dstKind: e.dst.kind, dstId: e.dst.id, dstKey: e.dst.key.slice(0, 96),
      status: 'open', weight: e.weight, confidence: p.confidence ?? null, validFrom: e.validFrom ?? at, validTo: null, recordedAt: at, invalidatedAt: null,
      createdBy: (p.createdBy ?? '').slice(0, 64) || null, closedBy: null, reason: p.reason ? p.reason.slice(0, 300) : null, episodeId: p.episodeId ?? null, jobId: p.jobId ?? null, origin: p.origin ?? 'live',
    },
  };
}

/** Edge store: the latest epoch row per pair, in memory (loaded on activation) */
export class EdgeRepo {
  private latest = new Map<string, StoredRow>();
  private byEnd = new Map<string, Set<string>>();
  loaded = false;

  constructor(private readonly rows: RowStore) {}

  private index(row: StoredRow): void {
    const h = String(row.pairHash);
    const cur = this.latest.get(h);
    if (cur && Number(cur.epoch) > Number(row.epoch)) return;
    this.latest.set(h, row);
    for (const id of [String(row.srcId), String(row.dstId)]) {
      let set = this.byEnd.get(id);
      if (!set) this.byEnd.set(id, (set = new Set()));
      set.add(h);
    }
  }

  async load(): Promise<number> {
    this.latest.clear();
    this.byEnd.clear();
    let n = 0;
    await this.rows.scan(V3.edges, { limit: 100, select: ['pairHash', 'epoch', 'type', 'srcKind', 'srcId', 'srcKey', 'dstKind', 'dstId', 'dstKey', 'status'] }, (page) => {
      for (const r of page) this.index(r);
      n += page.length;
    });
    this.loaded = true;
    return n;
  }

  /** Open edges touching an end */
  openOf(id: string): StoredRow[] {
    return [...(this.byEnd.get(id) ?? [])].map((h) => this.latest.get(h)!).filter((r) => r?.status === 'open');
  }

  allOpen(): StoredRow[] {
    return [...this.latest.values()].filter((r) => r.status === 'open');
  }

  latestOf(pairHash: string): StoredRow | undefined {
    return this.latest.get(pairHash);
  }

  /** Opens the edge: does nothing if the latest row is open; epoch+1 if closed, epoch 0 if none */
  async open(e: DesiredEdge, p: Provenance): Promise<boolean> {
    const h = pairHashOf(e.type, e.src, e.dst);
    const last = this.latest.get(h);
    if (last?.status === 'open') return false;
    const epoch = last ? Number(last.epoch) + 1 : 0;
    const { id, data } = edgeRow(e, epoch, p);
    try {
      const row = await this.rows.create(V3.edges, id, data);
      this.index(row);
      return true;
    } catch (err) {
      if (!(err instanceof RowConflict) || err.kind !== 'exists') throw err;
      // Another process opened it: adopt the row
      const row = await this.rows.get(V3.edges, id);
      if (row) this.index(row);
      return false;
    }
  }

  /** Closes an open edge (CAS); on conflict the row is re-read and retried once */
  async close(pairHash: string, p: { closedBy: string; at?: string }): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let last = this.latest.get(pairHash);
      if (!last || last.status !== 'open') return false;
      if (!last.$updatedAt) {
        // The stamp of a row from a bulk insert is unknown: read first
        const fresh = await this.rows.get(V3.edges, last.$id);
        if (!fresh) return false;
        this.latest.set(pairHash, (last = fresh));
        if (last.status !== 'open') return false;
      }
      const at = p.at ?? new Date().toISOString();
      try {
        const row = await this.rows.update(V3.edges, last.$id, { status: 'closed', validTo: at, invalidatedAt: at, closedBy: p.closedBy.slice(0, 64) }, String(last.$updatedAt));
        this.latest.set(pairHash, { ...last, ...row });
        return true;
      } catch (err) {
        if (!(err instanceof RowConflict)) throw err;
        const fresh = await this.rows.get(V3.edges, last.$id);
        if (!fresh) return false;
        this.latest.set(pairHash, fresh);
      }
    }
    return false;
  }

  /**
   * After a fact change, syncs the edges touching that fact with the tags. Trash: closes all open edges.
   * Document edges are only opened (the integrity job reconciles the tag on the document side).
   */
  async onCommit(kind: 'create' | 'update' | 'trash' | 'restore', factId: string, facts: FactTags[], p: Provenance): Promise<{ opened: number; closed: number }> {
    let opened = 0;
    let closed = 0;
    if (kind === 'trash') {
      for (const r of this.openOf(factId)) if (await this.close(String(r.pairHash), { closedBy: p.createdBy ?? 'trash', at: p.at })) closed++;
      return { opened, closed };
    }
    const { edges } = deriveEdges(facts);
    const desired = [...edges.entries()].filter(([, e]) => e.from === 'fact' && ((e.src.kind === 'fact' && e.src.id === factId) || (e.dst.kind === 'fact' && e.dst.id === factId)));
    const want = new Set(desired.map(([h]) => h));
    for (const [, e] of desired) if (await this.open(e, p)) opened++;
    for (const r of this.openOf(factId)) {
      if (r.type === 'summarizes' || r.type === 'doc' || want.has(String(r.pairHash))) continue;
      if (await this.close(String(r.pairHash), { closedBy: p.createdBy ?? 'commit', at: p.at })) closed++;
    }
    return { opened, closed };
  }

  /** Summary membership: summary row → fact (epoch 0, bulk) */
  async openMany(list: DesiredEdge[], p: Provenance): Promise<number> {
    let n = 0;
    const fresh = list.filter((e) => this.latest.get(pairHashOf(e.type, e.src, e.dst))?.status !== 'open');
    for (let i = 0; i < fresh.length; i += 100) {
      const batch = fresh.slice(i, i + 100).map((e) => {
        const last = this.latest.get(pairHashOf(e.type, e.src, e.dst));
        const { id, data } = edgeRow(e, last ? Number(last.epoch) + 1 : 0, p);
        return { $id: id, ...data };
      });
      try {
        await this.rows.createMany(V3.edges, batch);
        for (const r of batch) this.index({ ...r, $sequence: 0, $createdAt: '', $updatedAt: '' } as StoredRow);
        n += batch.length;
      } catch (err) {
        if (!(err instanceof RowConflict)) throw err;
        for (const e of fresh.slice(i, i + 100)) if (await this.open(e, p)) n++;
      }
    }
    return n;
  }

  /** The membership edges of a summary */
  async summaryMembers(summaryRowId: string): Promise<StoredRow[]> {
    return this.rows.list(V3.edges, { where: [W.eq('srcId', summaryRowId), W.eq('status', 'open')], limit: 5000, select: ['dstId', 'dstKey'] });
  }
}
