import { bodyMac, openText } from '../crypto.js';
import { factHash } from '../store/heads.js';
import { RowConflict, W, packJson, unpackJson, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import { deriveEdges, type EdgeEnd, type FactTags } from './edges.js';
import { episodeHash, hashFieldsOf } from './episodes.js';
import { PURGED_TEXT, VersionRepo } from './versions.js';
import { AliasRepo, aliasNorm } from './aliases.js';
import { SCHEMA_JOB } from './jobs.js';
import type { StorageV3 } from './v3.js';

/**
 * Integrity job (after the migration and every day after the backup):
 *  1. evidence chains: contiguous sequence per writer, previous-digest link, recomputed digest;
 *     50 random bodies are decrypted and compared with the keyed digest;
 *  2. heads: every memories row has a versionId and the snapshot digest equals the head; if not,
 *     a reconcile version is written and the pointer is fixed with CAS (legacy code write, restore);
 *  3. tag ↔ edge equality: a missing edge is opened, an extra one is closed (source: reconcile);
 *  4. aliases: the current alias of every live key points to its own fact;
 *  5. orphan versions (not linked to a head) and 50 random snapshots (permanently deleted ones are accepted).
 */

export interface IntegrityReport {
  at: string;
  ms: number;
  facts: number;
  versions: number;
  headMismatch: number;
  headFixed: number;
  writers: number;
  chainBroken: number;
  hashMismatch: number;
  bodyChecked: number;
  bodyBad: number;
  /** evidence without a body (restored without a body from a backup: the old body is only in a backup of the store itself) */
  bodyMissing: number;
  edgeDiff: number;
  edgesOpened: number;
  edgesClosed: number;
  aliasDiff: number;
  aliasFixed: number;
  orphanVersions: number;
  snapshotChecked: number;
  snapshotBad: number;
  purged: number;
  deadJobs: number;
  issues: string[];
}

const sample = <T>(items: T[], n: number): T[] => {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, n);
};

const tagList = (tags: string): string[] => {
  try {
    const t = JSON.parse(tags || '[]') as unknown;
    return Array.isArray(t) ? t.map(String) : [];
  } catch {
    return [];
  }
};

async function scanAll(s: StorageV3, table: string, select?: string[]): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  await s.rows.scan(table, { limit: 100, ...(select ? { select } : {}) }, (page) => { out.push(...page); });
  return out;
}

export function integrityLine(r: IntegrityReport): string {
  return `[storage] integrity: facts ${r.facts} · versions ${r.versions} · head mismatch ${r.headMismatch} · writers ${r.writers} chain broken ${r.chainBroken} · edge diff ${r.edgeDiff} · alias diff ${r.aliasDiff} · orphan versions ${r.orphanVersions} · dead jobs ${r.deadJobs}`;
}

/**
 * Evidence chain check (single pass, linear): every row's digest is recomputed; per writer
 * only the small record needed for the chain is kept (no body or metadata), then sequence
 * contiguity and the previous-digest link are checked. 50 random ids (reservoir) for the body check.
 */
export class ChainCheck {
  private readonly writers = new Map<string, Array<{ id: string; seq: number; prevHash: string | null; hash: string; anchorId: string | null | undefined }>>();
  private readonly hashOf = new Map<string, string>();
  private readonly sample: string[] = [];
  private candidates = 0;
  private hashMismatch = 0;

  constructor(private readonly issue: (m: string) => void = () => undefined, private readonly sampleSize = 50) {}

  add(e: StoredRow): void {
    const w = String(e.writerId ?? '');
    const hash = String(e.hash ?? '');
    this.hashOf.set(e.$id, hash);
    if (episodeHash(hashFieldsOf(e)) !== e.hash) {
      this.hashMismatch++;
      this.issue(`evidence digest mismatch: ${e.$id}`);
    }
    if (w !== 'legacy') {
      let list = this.writers.get(w);
      if (!list) this.writers.set(w, (list = []));
      list.push({ id: e.$id, seq: Number(e.seq), prevHash: (e.prevHash as string | null) ?? null, hash, anchorId: Number(e.seq) === 0 ? unpackJson<{ anchorId?: string | null }>(e.meta, {}).anchorId : undefined });
    }
    if (e.chunk === null || e.chunk === undefined) {
      this.candidates++;
      if (this.sample.length < this.sampleSize) this.sample.push(e.$id);
      else {
        const j = Math.floor(Math.random() * this.candidates);
        if (j < this.sampleSize) this.sample[j] = e.$id;
      }
    }
  }

  finish(): { writers: number; broken: number; hashMismatch: number; sample: string[] } {
    let broken = 0;
    for (const [writer, rows] of this.writers) {
      rows.sort((a, b) => a.seq - b.seq);
      rows.forEach((row, i) => {
        if (row.seq !== i) {
          broken++;
          this.issue(`sequence gap: ${writer} expected ${i}, found ${String(row.seq)}`);
          return;
        }
        if (i === 0) {
          const expected = row.anchorId ? this.hashOf.get(row.anchorId) : '0'.repeat(64);
          if (expected !== undefined && row.prevHash !== expected) {
            broken++;
            this.issue(`anchor link broken: ${row.id}`);
          }
        } else if (row.prevHash !== rows[i - 1]!.hash) {
          broken++;
          this.issue(`chain broken: ${row.id}`);
        }
      });
    }
    const out = { writers: this.writers.size, broken, hashMismatch: this.hashMismatch, sample: [...this.sample] };
    this.writers.clear();
    this.hashOf.clear();
    return out;
  }
}

export async function runIntegrity(s: StorageV3, opts: { repair?: boolean; log?: (line: string) => void } = {}): Promise<IntegrityReport> {
  const started = Date.now();
  const repair = opts.repair !== false;
  const issues: string[] = [];
  const issue = (m: string) => { if (issues.length < 20) issues.push(m); };
  const r: IntegrityReport = { at: new Date().toISOString(), ms: 0, facts: 0, versions: 0, headMismatch: 0, headFixed: 0, writers: 0, chainBroken: 0, hashMismatch: 0, bodyChecked: 0, bodyBad: 0, bodyMissing: 0, edgeDiff: 0, edgesOpened: 0, edgesClosed: 0, aliasDiff: 0, aliasFixed: 0, orphanVersions: 0, snapshotChecked: 0, snapshotBad: 0, purged: 0, deadJobs: 0, issues };

  // 1. Evidence chains: scanned page by page (bodies are not read); the chain check is linear. A random
  // sample (reservoir) is chosen for the body check, bodies are read only for those 50 rows
  const chains = new ChainCheck(issue);
  await s.rows.scan(V3.episodes, { limit: 100, select: ['writerId', 'seq', 'prevHash', 'hash', 'kind', 'source', 'actor', 'occurredAt', 'bodyHash', 'size', 'redactions', 'parentId', 'chunk', 'meta'] }, (page) => {
    for (const e of page) chains.add(e);
  });
  const chain = chains.finish();
  r.writers = chain.writers;
  r.chainBroken = chain.broken;
  r.hashMismatch = chain.hashMismatch;
  const bodySample = chain.sample;
  for (const id of bodySample) {
    const full = await s.rows.get(V3.episodes, id).catch(() => null);
    if (!full) continue;
    if (!full.body && Number(full.size ?? 0) > 0) {
      // Old evidence restored from a backup without a body: not corrupt, its body is only in a backup of the store itself
      r.bodyMissing++;
      continue;
    }
    r.bodyChecked++;
    try {
      if (bodyMac(full.body ? openText(String(full.body)) : '') !== full.bodyHash) throw new Error('digest');
    } catch {
      r.bodyBad++;
      issue(`evidence body could not be verified: ${id}`);
    }
  }

  // 2. Heads and orphan versions
  const heads = await s.store.listMemories();
  r.facts = heads.length;
  const versions = await scanAll(s, V3.versions, ['factId', 'op', 'origin', 'snapshotHash', 'prevVersionId', 'revision', 'recordedAt']);
  r.versions = versions.length;
  const vById = new Map(versions.map((v) => [v.$id, v]));
  const migrated = !s.legacyMerge;
  for (const row of heads) {
    const hash = factHash(row);
    const v = row.versionId ? vById.get(row.versionId) : undefined;
    if (v && v.snapshotHash === hash && row.contentHash === hash) continue;
    if (!row.versionId && !migrated) continue; // the migration will link these heads
    r.headMismatch++;
    issue(`head mismatch: ${row.key}`);
    if (!repair) continue;
    try {
      const fresh = await s.store.getMemory(row.id);
      if (!fresh?.stamp) continue;
      const vid = await s.versions.write({ entry: fresh, op: fresh.versionId ? 'reconcile' : 'baseline', origin: fresh.versionId ? 'reconcile' : 'baseline', reason: 'integrity', actor: fresh.source, prev: fresh.versionId ?? null, recordedAt: new Date(Date.parse(fresh.updatedAt)).toISOString() });
      await s.store.updateMemoryIf({ ...fresh, versionId: vid, contentHash: factHash(fresh) }, fresh.stamp);
      vById.set(vid, { $id: vid, $sequence: 0, $createdAt: '', $updatedAt: '', factId: fresh.id, op: fresh.versionId ? 'reconcile' : 'baseline', snapshotHash: factHash(fresh), prevVersionId: fresh.versionId ?? null });
      row.versionId = vid;
      r.headFixed++;
    } catch (err) {
      if (!(err instanceof RowConflict)) throw err;
    }
  }
  const byFact = new Map<string, StoredRow[]>();
  for (const v of vById.values()) byFact.set(String(v.factId), [...(byFact.get(String(v.factId)) ?? []), v]);
  const headOf = new Map(heads.map((h) => [h.id, h.versionId ?? null]));
  for (const [factId, rows] of byFact) {
    const committed = VersionRepo.committed(rows, headOf.get(factId) ?? null);
    for (const v of rows) if (!committed.has(v.$id) && v.op !== 'purge') {
      r.orphanVersions++;
      issue(`orphan version: ${v.$id}`);
    }
  }
  for (const v of sample(versions.filter((x) => x.op !== 'purge'), 50)) {
    const full = await s.versions.get(v.$id).catch(() => null);
    const snap = full ? VersionRepo.decode(full) : null;
    if (!full) continue;
    r.snapshotChecked++;
    if (snap?.text === PURGED_TEXT) r.purged++;
    else if (!snap || factHash(snap) !== full.snapshotHash) {
      r.snapshotBad++;
      issue(`snapshot could not be verified: ${v.$id}`);
    }
  }

  // 3. Tag ↔ edge equality
  await s.edges.load();
  const facts: FactTags[] = heads.map((h) => ({ id: h.id, key: h.key, tags: tagList(h.tags) }));
  const docs = (await s.store.listKnowledge()).map((d) => ({ slug: d.slug, tags: tagList(d.tags) }));
  const live = new Map(facts.map((f) => [f.id, f] as const));
  const first = deriveEdges(facts, docs);
  const resolved = new Map<string, EdgeEnd>();
  for (const d of first.dangling) {
    const key = d.tag.replace(/^(related:|merged-into:|superseded-by:|rel:[a-z]+:)/, '');
    if (resolved.has(key)) continue;
    const a = await s.aliases.resolve(key).catch(() => null);
    const target = a ? live.get(a.targetId) : undefined;
    if (target) resolved.set(key, { kind: 'fact', id: target.id, key: target.key });
  }
  const desired = resolved.size ? deriveEdges(facts, docs, (k) => resolved.get(k)).edges : first.edges;
  const open = s.edges.allOpen().filter((e) => e.type !== 'summarizes');
  const openSet = new Set(open.map((e) => String(e.pairHash)));
  for (const [h, e] of desired) {
    if (openSet.has(h)) continue;
    r.edgeDiff++;
    if (repair && (await s.edges.open(e, { origin: 'reconcile', createdBy: 'reconcile', reason: 'integrity' }))) r.edgesOpened++;
  }
  for (const e of open) {
    if (desired.has(String(e.pairHash))) continue;
    r.edgeDiff++;
    if (repair && (await s.edges.close(String(e.pairHash), { closedBy: 'reconcile' }))) r.edgesClosed++;
  }

  // 4. Aliases
  const keyCount = new Map<string, number>();
  for (const h of heads) keyCount.set(aliasNorm('fact', h.key), (keyCount.get(aliasNorm('fact', h.key)) ?? 0) + 1);
  for (const h of heads) {
    if ((keyCount.get(aliasNorm('fact', h.key)) ?? 0) > 1 || !aliasNorm('fact', h.key)) continue;
    const a = await s.aliases.get('fact', h.key).catch(() => null);
    if (a && a.targetId === h.id && a.kind === 'current' && a.active !== false) continue;
    r.aliasDiff++;
    if (!repair) continue;
    const { id, data } = AliasRepo.row('fact', h.key, h.id, 'current', 'reconcile');
    await s.rows.upsert(V3.aliases, id, a ? { ...data, createdAt: a.createdAt ?? data.createdAt } : data);
    r.aliasFixed++;
  }

  // 4b. An alias showing a non-live fact as `current` (trashed on the legacy path and imported again):
  // if the last marker is trash it becomes `trashed` (so restoring by key and history queries work)
  const liveIds = new Set(heads.map((h) => h.id));
  const stray: StoredRow[] = [];
  await s.rows.scan(V3.aliases, { limit: 100, select: ['ns', 'alias', 'targetId', 'kind', 'active'] }, (page) => {
    for (const a of page) if (a.ns === 'fact' && a.kind === 'current' && a.targetId && !liveIds.has(String(a.targetId))) stray.push(a);
  }).catch(() => undefined);
  for (const a of stray.slice(0, 200)) {
    const marker = VersionRepo.latestMarker(await s.versions.forFact(String(a.targetId)).catch(() => [] as StoredRow[]));
    if (marker?.op !== 'trash') continue;
    r.aliasDiff++;
    if (!repair) continue;
    await s.rows.update(V3.aliases, a.$id, { kind: 'trashed', active: false, origin: 'reconcile', updatedAt: new Date().toISOString() }).catch(() => undefined);
    r.aliasFixed++;
  }

  // 5. Repair jobs are closed; dead jobs are counted
  if (repair) {
    const queued = await s.rows.list(V3.jobs, { where: [W.eq('kind', 'repair'), W.eq('state', 'queued')], limit: 100, select: ['state'] }).catch(() => []);
    if (queued.length) await s.rows.updateMany(V3.jobs, queued.map((q) => q.$id), { state: 'done', doneAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  r.deadJobs = await s.rows.count(V3.jobs, [W.eq('state', 'dead')]).catch(() => s.jobs.deadCount());
  r.ms = Date.now() - started;
  (opts.log ?? s.log)(integrityLine(r));
  const schemaRow = await s.rows.get(V3.jobs, SCHEMA_JOB).catch(() => null);
  if (schemaRow) await s.rows.update(V3.jobs, SCHEMA_JOB, { payload: packJson({ ...unpackJson<Record<string, unknown>>(schemaRow.payload, {}), integrity: r }), updatedAt: new Date().toISOString() }).catch(() => undefined);
  return r;
}
