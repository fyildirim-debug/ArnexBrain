import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { bodyMac, decrypt, hexId, sealText, sha256hex } from '../crypto.js';
import { redactSecrets } from '../redact.js';
import type { AiEvent } from '../memory/control.js';
import type { DeadLetter, JournalEvent } from '../memory/journal.js';
import type { MemoryRevision, MemoryTrashItem } from '../memory/service.js';
import { factHash, type FactLike } from '../store/heads.js';
import { RowConflict, W, chunks, packJson, unpackJson, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { MemoryRow, SecretRow } from '../store/types.js';
import { AliasRepo, aliasId, aliasNorm, type AliasKind } from './aliases.js';
import { deriveEdges, edgeRow, pairHashOf, type DesiredEdge, type EdgeEnd, type FactTags } from './edges.js';
import { episodeHash, redactionCount } from './episodes.js';
import { runIntegrity, type IntegrityReport } from './integrity.js';
import { summaryRow, type SummaryItem, type SummaryLevel } from './summaries.js';
import { PURGED_TEXT, VersionRepo, versionId } from './versions.js';
import type { StorageV3 } from './v3.js';

/**
 * Migration v3 (append-only, re-runnable): frozen legacy blobs and `memories` rows are copied into the new
 * tables. The dry run is read-only (except for the report); apply writes the same deterministic plan
 * in a fixed phase order: versions → aliases → edges → summaries → summary edges → evidence → heads →
 * verification. Every write only creates (createMany ≤100; on conflict one by one, an identical
 * digest counts as success). Legacy rows are never updated or deleted; blobs are not touched.
 * Heads are linked with CAS: skipped if a live write already linked one. If interrupted it resumes at the phase it stopped in.
 *
 * If verification is not clean the state does not become `applied` but stays `blocked` (legacy blobs keep being read).
 * On apply the fingerprint of the frozen blobs is stored; it is recomputed at every boot and in the daily job.
 * If it changed (legacy path, ARNEX_STORAGE_V3=off, rollback, boot window) the state becomes `stale` and dry run +
 * apply rerun on their own: trash/history/theme/journal/brain events written on the legacy path
 * are imported (create only). The pre-deletion state of a permanently deleted fact is not imported.
 */

export const MIGRATE_JOB = 'migrate-v3';
export const PHASES = ['versions', 'aliases', 'edges', 'summaries', 'summary-edges', 'episodes', 'heads', 'verify'] as const;
export type Phase = (typeof PHASES)[number];
type RowPhase = Exclude<Phase, 'heads' | 'verify'>;
const TABLE_OF: Record<RowPhase, string> = { versions: V3.versions, aliases: V3.aliases, edges: V3.edges, summaries: V3.summaries, 'summary-edges': V3.edges, episodes: V3.episodes };
const LABEL: Record<RowPhase | 'heads', string> = { versions: 'version', aliases: 'alias', edges: 'edge', summaries: 'summary', 'summary-edges': 'summary edge', episodes: 'evidence', heads: 'head' };
/** The dry-run report that does not overwrite the state of an applied migration is written to this job row */
export const CHECK_JOB = 'migrate-v3-check';
/** Legacy blob sources (secrets.skill) */
export const SOURCE_SKILLS = ['memory-history', 'memory-merge-backup', 'memory-ai-trash', 'memory-themes', 'memory-areas', 'memory-journal', 'memory-ai'] as const;

/** Migration state conflicts with this operation (409): dry run/legacy path while applying, or the state changed meanwhile */
export class MigrationConflict extends Error {
  readonly status = 409;
}

/** Whether a frozen blob row enters the fingerprint (from memory-ai only the brain events) */
const frozen = (skill: string, key: string): boolean => skill !== 'memory-ai' || key === 'history';

/** Fingerprint of the frozen legacy blobs: sha256(sorted `${skill}/${key}\t${sha256(value)}`) */
export function legacyFingerprint(secrets: Partial<Record<string, SecretRow[]>>): string {
  const lines: string[] = [];
  for (const skill of SOURCE_SKILLS) for (const r of secrets[skill] ?? []) if (frozen(skill, r.key)) lines.push(`${skill}/${r.key}\t${sha256hex(r.value)}`);
  return sha256hex(lines.sort().join('\n'));
}

export type IssueLevel = 'blocking' | 'warn' | 'info';
export interface Issue {
  level: IssueLevel;
  code: string;
  detail: string;
}

export interface PlannedRow {
  id: string;
  data: Record<string, unknown>;
  /** comparison digest: version snapshotHash, summary contentHash, evidence hash; edge/alias id */
  contentHash: string;
}

export interface Plan {
  rows: Record<RowPhase, PlannedRow[]>;
  heads: Array<{ id: string; versionId: string; contentHash: string }>;
  issues: Issue[];
  sourceHash: string;
  /** fingerprint of the frozen blobs (legacyFingerprint) */
  fingerprint: string;
  sources: Record<string, number>;
  /** number of legacy records not imported because they were permanently deleted */
  erased: number;
}

export interface MigrationPayload {
  state: 'planned' | 'blocked' | 'applying' | 'applied' | 'stale';
  bootId?: string;
  firstCleanAt?: string | null;
  at?: string;
  counts?: Record<string, unknown>;
  hashes?: Record<string, string>;
  issues?: Issue[];
  issueCounts?: Record<IssueLevel, number>;
  reportHash?: string;
  reportEpisodeId?: string | null;
  phase?: Phase;
  cursor?: string | null;
  appliedAt?: string;
  applyMs?: number;
  verify?: { equal: boolean; missing: number; mismatched?: number; collided?: number; skipped?: number };
  integrity?: Pick<IntegrityReport, 'headMismatch' | 'chainBroken' | 'edgeDiff' | 'aliasDiff' | 'orphanVersions'>;
  acknowledged?: string[];
  /** frozen blob fingerprint at apply time; if different at boot, missing rows are imported again */
  legacyFingerprint?: string;
  staleAt?: string;
  staleWhy?: string;
}

export interface DryRunReport extends MigrationPayload {
  state: 'planned' | 'blocked';
  /** `state`: written to the migration row; `check`: the migration was already applied, the report went to a separate row (state unchanged); `none`: not written */
  persisted?: 'state' | 'check' | 'none';
  counts: { sources: Record<string, number>; plan: Record<string, number>; new: Record<string, number>; same: Record<string, number>; different: Record<string, number> };
  hashes: Record<string, string>;
  issues: Issue[];
  issueCounts: Record<IssueLevel, number>;
  reportHash: string;
}

const iso = (v: unknown): string => {
  const ms = Date.parse(String(v ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
};
const tagsOf = (tags: string | string[]): string[] => {
  if (Array.isArray(tags)) return tags.map(String);
  try {
    const t = JSON.parse(tags || '[]') as unknown;
    return Array.isArray(t) ? t.map(String) : [];
  } catch {
    return [];
  }
};

/** Decodes encodeBlob / journal encode (gzip:base64 or plain JSON) */
function decodeBlob<T>(raw: string): T {
  const plain = decrypt(raw);
  return JSON.parse(plain.startsWith('gzip:') ? gunzipSync(Buffer.from(plain.slice(5), 'base64')).toString() : plain) as T;
}

/** Evidence row (legacy event): writer `legacy`, a standalone digest (no chain) */
function legacyEpisode(kind: string, natural: string, input: { actor: string; body: string; meta: Record<string, unknown>; occurredAt: string; state: string; attempts: number; lastError?: string | null }): PlannedRow {
  const id = hexId('legacy', kind, natural);
  const meta = packJson(input.meta);
  const fields = { prevHash: null, id, writerId: 'legacy', seq: null, kind, source: 'legacy', actor: input.actor.slice(0, 128), occurredAt: iso(input.occurredAt), bodyHash: bodyMac(input.body), size: Buffer.byteLength(input.body), redactions: redactionCount(input.body), parentId: null, chunk: null, meta };
  const hash = episodeHash(fields);
  const { id: _id, ...columns } = fields;
  return { id, contentHash: hash, data: { ...columns, hash, recordedAt: new Date().toISOString(), body: sealText(input.body), state: input.state, attempts: input.attempts, stateAt: iso(input.occurredAt), lastError: input.lastError ? input.lastError.slice(0, 300) : null } };
}

const COMPARE_COLUMN: Record<RowPhase, string> = { versions: 'snapshotHash', aliases: '$id', edges: 'pairHash', summaries: 'contentHash', 'summary-edges': 'pairHash', episodes: 'hash' };

/** Comparison value of the stored row (same format as contentHash in the plan) */
function storedHash(phase: RowPhase, row: StoredRow): string {
  if (phase === 'aliases') return row.$id;
  if (phase === 'edges' || phase === 'summary-edges') return `${String(row.pairHash)}:${String(row.epoch)}`;
  return String(row[COMPARE_COLUMN[phase]] ?? '');
}

/** Version position: id, revision and record time (ms) */
interface Mark {
  id: string;
  revision: number;
  at: number;
}

/** The migration lease is held by another process (not expired) */
export class LeaseBusy extends Error {
  constructor(
    readonly owner: string,
    readonly until: number,
  ) {
    super(`Migration is being applied by another process (${owner})`);
  }
}

export class Migrator {
  constructor(
    private readonly s: StorageV3,
    private readonly opts: { log?: (line: string) => void; /** test: hook after a batch write */ afterBatch?: (phase: Phase, n: number) => Promise<void> | void } = {},
  ) {}

  private get log(): (line: string) => void {
    return this.opts.log ?? this.s.log;
  }

  async payload(): Promise<{ row: StoredRow | null; payload: MigrationPayload | null }> {
    const row = await this.s.rows.get(V3.jobs, MIGRATE_JOB).catch(() => null);
    return { row, payload: row ? unpackJson<MigrationPayload | null>(row.payload, null) : null };
  }

  // ---------------------------------------------------------------- plan

  /** Reads the sources and builds the deterministic plan (writes nothing) */
  async plan(): Promise<Plan> {
    const issues: Issue[] = [];
    const issue = (level: IssueLevel, code: string, detail: string) => issues.push({ level, code, detail });
    const store = this.s.store;
    const [memories, knowledge] = await Promise.all([store.listMemories(), store.listKnowledge()]);
    const secrets: Record<string, SecretRow[]> = {};
    for (const skill of SOURCE_SKILLS) {
      const first = await store.listSecrets(skill);
      // Paged read can return an incomplete list: if the second read does not match the count, the migration is blocked
      const again = await store.listSecrets(skill);
      if (again.length !== first.length) issue('blocking', 'incomplete-list', `${skill}: ${first.length} ≠ ${again.length}`);
      secrets[skill] = [...first].sort((a, b) => a.key.localeCompare(b.key));
    }
    const sourceLines: string[] = [];
    for (const skill of SOURCE_SKILLS) for (const r of secrets[skill]!) if (frozen(skill, r.key)) sourceLines.push(`${skill}/${r.key}\t${sha256hex(r.value)}`);
    const fingerprint = legacyFingerprint(secrets);
    for (const m of memories) sourceLines.push(`${m.id}\t${m.revision}\t${iso(m.updatedAt)}\t${sha256hex(m.tags)}`);
    for (const d of knowledge) sourceLines.push(`${d.slug}\t${sha256hex(d.tags)}`);
    const sourceHash = sha256hex(sourceLines.sort().join('\n'));

    // Permanently deleted fact: its pre-deletion state (older than the marker) and the deleted text are not imported
    const purgedAt = await this.purgeTimes();
    let erased = 0;
    const isErased = (e: FactLike, at: string): boolean => e.text === PURGED_TEXT || (purgedAt.has(e.id) && Date.parse(at) <= purgedAt.get(e.id)!);
    const byId = new Map(memories.map((m) => [m.id, m] as const));
    const liveKey = new Map<string, MemoryRow>();
    const dupKeys = new Map<string, MemoryRow[]>();
    for (const m of memories) dupKeys.set(m.key, [...(dupKeys.get(m.key) ?? []), m]);
    for (const [key, list] of dupKeys) {
      const newest = [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]!;
      liveKey.set(key, newest);
      if (list.length > 1) issue('warn', 'duplicate-key', `${key}: ${list.length} rows; alias points to the newest (${newest.id})`);
    }

    // ---- versions
    const versions = new Map<string, PlannedRow>();
    const historyOf = new Map<string, MemoryRevision[]>();
    const lastHistory = new Map<string, Mark>();
    // Latest content version already in the table (per fact): entries written on the legacy path after the migration
    // (legacy path, rollback) link to the v3 chain; intermediate versions written in v3 do not drop out of history
    const latest = await this.latestVersions();
    const newer = (a: Mark, b: Mark | undefined): boolean => !b || a.revision > b.revision || (a.revision === b.revision && a.at > b.at && a.id !== b.id);
    const addVersion = (input: Parameters<typeof VersionRepo.row>[0]): string | null => {
      if (input.op !== 'baseline' && isErased(input.entry, input.recordedAt ?? '')) {
        erased++;
        return null;
      }
      const planned = VersionRepo.row(input);
      if (!versions.has(planned.id)) versions.set(planned.id, { id: planned.id, data: planned.data, contentHash: planned.hash });
      return planned.id;
    };
    for (const row of secrets['memory-history']!) {
      let list: MemoryRevision[];
      try {
        list = decodeBlob<MemoryRevision[]>(row.value);
        if (!Array.isArray(list)) throw new Error('not an array');
      } catch {
        issue('warn', 'undecodable', `memory-history/${row.key}`);
        continue;
      }
      historyOf.set(row.key, list);
      let prev: string | null = null;
      let last: Mark | null = null;
      const tip = latest.get(row.key);
      let linked = !tip;
      for (const rev of list) {
        if (!rev?.entry?.id) continue;
        if (rev.entry.id !== row.key) issue('warn', 'history-id-mismatch', `memory-history/${row.key}: entry ${rev.entry.id}`);
        const mark: Mark = { id: versionId(rev.entry.id, Number(rev.entry.revision), factHash(rev.entry)), revision: Number(rev.entry.revision), at: Date.parse(iso(rev.recordedAt)) };
        // The first entry written on the legacy path after the v3 chain links to the latest v3 version
        const from = !linked && newer(mark, tip) ? tip!.id : prev;
        if (!linked && newer(mark, tip)) linked = true;
        const id = addVersion({ entry: rev.entry, op: 'legacy-history', origin: 'legacy', reason: String(rev.reason ?? ''), actor: rev.entry.source, prev: from, recordedAt: iso(rev.recordedAt) });
        if (id) {
          prev = id;
          last = mark;
        }
      }
      if (prev && last) lastHistory.set(row.key, last);
    }
    for (const row of secrets['memory-merge-backup']!) {
      try {
        const entry = JSON.parse(decrypt(row.value)) as FactLike;
        if (!entry?.id) throw new Error('no entry');
        addVersion({ entry, op: 'legacy-merge-backup', origin: 'legacy', reason: 'before merge', actor: entry.source, recordedAt: iso(row.updatedAt) });
      } catch {
        issue('warn', 'undecodable', `memory-merge-backup/${row.key}`);
      }
    }
    const trash: Array<{ key: string; item: MemoryTrashItem }> = [];
    for (const row of secrets['memory-ai-trash']!) {
      try {
        const item = JSON.parse(decrypt(row.value)) as MemoryTrashItem;
        if (!item?.entry?.key) throw new Error('no entry');
        if (isErased(item.entry, iso(item.deletedAt))) {
          erased++;
          continue;
        }
        trash.push({ key: row.key, item });
        if (byId.has(item.entry.id)) issue('info', 'trash-id-has-head', `${item.entry.key} (${item.entry.id})`);
        const hash = factHash(item.entry);
        const same = versionId(item.entry.id, item.entry.revision, hash);
        const tip = latest.get(item.entry.id);
        const hist = lastHistory.get(item.entry.id);
        // State thrown into the trash: the version with the same content (plan or table), otherwise the newest history/table version
        const prev = versions.has(same) || tip?.id === same ? same : hist && newer(hist, tip) ? hist.id : tip?.id ?? hist?.id ?? null;
        addVersion({ entry: item.entry, op: 'trash', origin: 'legacy', reason: item.reason ?? '', actor: item.entry.source, prev, meta: { replacementKey: item.replacementKey ?? '', by: item.by ?? null }, recordedAt: iso(item.deletedAt) });
      } catch {
        issue('warn', 'undecodable', `memory-ai-trash/${row.key}`);
      }
    }
    const heads: Plan['heads'] = [];
    for (const m of [...memories].sort((a, b) => a.id.localeCompare(b.id))) {
      if (m.versionId) continue; // a live v3 write already linked it
      const hash = factHash(m);
      const self = versionId(m.id, m.revision, hash);
      const hist = lastHistory.get(m.id);
      const tip = latest.get(m.id);
      // Before the head: newest history entry or the last version in the table (a fact restored on the legacy path)
      const before = hist && newer(hist, tip) ? hist : tip ?? hist;
      const vid = addVersion({ entry: m, op: 'baseline', origin: 'baseline', reason: 'baseline', actor: m.source, prev: before && before.id !== self ? before.id : null, recordedAt: iso(m.updatedAt) })!;
      heads.push({ id: m.id, versionId: vid, contentHash: hash });
    }

    // ---- aliases
    const aliases = new Map<string, PlannedRow>();
    const addAlias = (ns: 'fact' | 'fact-id', alias: string, targetId: string, kind: AliasKind) => {
      if (!aliasNorm(ns, alias)) return;
      const { id, data } = AliasRepo.row(ns, alias, targetId, kind, 'legacy');
      if (!aliases.has(id)) aliases.set(id, { id, data, contentHash: id });
    };
    for (const [key, m] of [...liveKey.entries()].sort()) addAlias('fact', key, m.id, 'current');
    const liveNorm = new Set([...liveKey.keys()].map((k) => aliasNorm('fact', k)));
    for (const [factId, list] of [...historyOf.entries()].sort()) {
      const cur = byId.get(factId);
      if (!cur) continue;
      for (const rev of list) {
        const k = rev?.entry?.key;
        if (!k || k === cur.key) continue;
        if (liveNorm.has(aliasNorm('fact', k))) {
          if (liveKey.get(k)?.id !== factId) issue('warn', 'former-key-reused', `${k} → now ${liveKey.get(k)?.id ?? '?'}`);
          continue;
        }
        addAlias('fact', k, factId, 'former');
      }
    }
    for (const { item } of [...trash].sort((a, b) => Date.parse(b.item.deletedAt) - Date.parse(a.item.deletedAt))) {
      if (!liveNorm.has(aliasNorm('fact', item.entry.key))) addAlias('fact', item.entry.key, item.entry.id, 'trashed');
    }
    for (const m of memories) if (!/^[0-9a-f]{32}$/.test(m.id)) addAlias('fact-id', m.id, m.id, 'legacy_id');

    // ---- edges (tags)
    const facts: FactTags[] = memories.map((m) => ({ id: m.id, key: m.key, tags: tagsOf(m.tags) }));
    const docs = knowledge.map((d) => ({ slug: d.slug, tags: tagsOf(d.tags), updatedAt: d.updatedAt }));
    const formerTarget = (key: string): EdgeEnd | undefined => {
      const a = aliases.get(aliasId('fact', key));
      const target = a && a.data.kind === 'former' ? byId.get(String(a.data.targetId)) : undefined;
      return target ? { kind: 'fact', id: target.id, key: target.key } : undefined;
    };
    const derived = deriveEdges(facts, docs, formerTarget);
    for (const d of derived.dangling) issue('warn', 'dangling-tag', `${d.key}: ${d.tag}`);
    const firstSeen = (factId: string, tag: string): number | null => {
      for (const rev of historyOf.get(factId) ?? []) if (tagsOf(rev.entry.tags).includes(tag)) return Date.parse(rev.recordedAt);
      return null;
    };
    const edges = new Map<string, PlannedRow>();
    for (const [h, e] of [...derived.edges.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const src = byId.get(e.src.id);
      const candidates: Array<[string, string]> =
        e.type === 'related' ? [[e.src.id, `related:${e.dst.key}`], [e.dst.id, `related:${e.src.key}`], [e.src.id, `rel:related:${e.dst.key}`], [e.dst.id, `rel:related:${e.src.key}`]]
        : e.type === 'vault' || e.type === 'doc' ? [[e.src.id, `${e.type}:${e.dst.id}`]]
        : e.type === 'merged_into' ? [[e.src.id, `merged-into:${e.dst.key}`]]
        : [[e.src.id, `rel:${{ depends_on: 'depends_on', part_of: 'part_of', causes: 'cause_of' }[e.type as 'depends_on'] ?? ''}:${e.dst.key}`]];
      const seen = candidates.map(([f, t]) => firstSeen(f, t)).filter((x): x is number => x !== null);
      const doc = e.from === 'doc' ? docs.find((d) => d.slug === e.dst.id) : undefined;
      const at = e.validFrom ?? (seen.length ? new Date(Math.min(...seen)).toISOString() : iso(doc?.updatedAt ?? src?.updatedAt));
      const { id, data } = edgeRow({ ...e, validFrom: at }, 0, { origin: 'legacy', createdBy: 'legacy', at });
      edges.set(id, { id, data, contentHash: `${h}:0` });
    }

    // ---- summaries and membership edges
    const summaries = new Map<string, PlannedRow>();
    const summaryEdges = new Map<string, PlannedRow>();
    const tableCurrent = new Map<string, StoredRow>();
    for (const r of await this.s.rows.list(V3.summaries, { where: [W.eq('status', 'current')], limit: 5000, select: ['sid', 'level', 'validFrom'] }).catch(() => [] as StoredRow[])) tableCurrent.set(`${String(r.level)}|${String(r.sid)}`, r);
    for (const [skill, level] of [['memory-themes', 'theme'], ['memory-areas', 'area']] as const) {
      const items: SummaryItem[] = [];
      for (const row of secrets[skill]!) {
        try {
          const t = decodeBlob<SummaryItem>(row.value);
          if (!t?.id || !Array.isArray(t.members)) throw new Error('not a summary');
          items.push(t);
        } catch {
          issue('warn', 'undecodable', `${skill}/${row.key}`);
        }
      }
      const rowIdOf = new Map<string, string>();
      const plannedOf = (t: SummaryItem) => summaryRow(level as SummaryLevel, t, [], { status: 'current', validFrom: iso(t.updatedAt), origin: 'legacy' }).id;
      for (const t of items) if (!t.staleAt) rowIdOf.set(t.id, plannedOf(t));
      for (const t of [...items].sort((a, b) => a.id.localeCompare(b.id))) {
        const ids = t.members.map((k) => liveKey.get(k)?.id ?? null);
        const unresolved = t.members.filter((k) => !liveKey.has(k));
        if (unresolved.length) issue('info', 'member-unresolved', `${t.id}: ${unresolved.slice(0, 5).join(', ')}${unresolved.length > 5 ? ` (+${unresolved.length - 5})` : ''}`);
        // If live v3 already wrote a newer version of the same sid, the legacy blob comes as history (stale)
        const live = tableCurrent.get(`${level}|${t.id}`);
        const stale = !!t.staleAt || (!!live && Date.parse(String(live.validFrom)) >= Date.parse(t.updatedAt));
        const supersededBy = t.supersededBy ?? (stale && live ? t.id : null);
        const planned = summaryRow(level as SummaryLevel, t, ids, {
          status: stale ? 'stale' : 'current', validFrom: iso(t.updatedAt), validTo: stale ? iso(t.staleAt ?? live?.validFrom) : null, supersededBy,
          supersededByRow: supersededBy ? (live && supersededBy === t.id ? live.$id : rowIdOf.get(supersededBy) ?? null) : null, origin: 'legacy',
        });
        summaries.set(planned.id, { id: planned.id, data: planned.data, contentHash: planned.contentHash });
        if (stale) continue;
        const self: EdgeEnd = { kind: 'summary', id: planned.id, key: t.id };
        for (const factId of new Set(ids.filter((x): x is string => !!x))) {
          const m = byId.get(factId)!;
          const e: DesiredEdge = { type: 'summarizes', src: self, dst: { kind: 'fact', id: m.id, key: m.key }, weight: 1, from: 'fact' };
          const { id, data } = edgeRow(e, 0, { origin: 'legacy', createdBy: `summary:${level}`, at: iso(t.updatedAt) });
          summaryEdges.set(id, { id, data, contentHash: `${pairHashOf(e.type, e.src, e.dst)}:0` });
        }
      }
    }

    // ---- evidence (legacy journal and brain events)
    const episodes = new Map<string, PlannedRow>();
    const natural = (e: JournalEvent) => `${e.at}|${e.skill}|${e.tool}|${sha256hex(`${e.args}${e.result}`)}`;
    const journalBody = (e: JournalEvent) => JSON.stringify({ at: e.at, skill: e.skill, tool: e.tool, ok: e.ok, client: e.client, args: e.args, result: e.result });
    let journalPending = 0;
    let journalDead = 0;
    for (const row of secrets['memory-journal']!) {
      try {
        if (row.key === 'pending') {
          const saved = decodeBlob<{ events?: JournalEvent[] }>(row.value);
          for (const e of saved.events ?? []) {
            journalPending++;
            const p = legacyEpisode('journal', natural(e), { actor: e.client || 'mcp', body: journalBody(e), meta: { skill: e.skill, tool: e.tool, ok: e.ok }, occurredAt: e.at, state: 'new', attempts: e.attempts ?? 0 });
            if (!episodes.has(p.id)) episodes.set(p.id, p);
          }
        } else if (row.key.startsWith('dead-')) {
          const dead = decodeBlob<DeadLetter>(row.value);
          for (const e of dead.events ?? []) {
            journalDead++;
            const p = legacyEpisode('journal', natural(e), { actor: e.client || 'mcp', body: journalBody(e), meta: { skill: e.skill, tool: e.tool, ok: e.ok }, occurredAt: e.at, state: 'dead', attempts: e.attempts ?? 3, lastError: dead.reason ?? '' });
            episodes.set(p.id, p); // the dead state takes precedence over pending
          }
        }
      } catch {
        issue('warn', 'undecodable', `memory-journal/${row.key}`);
      }
    }
    let aiHistory = 0;
    for (const row of secrets['memory-ai']!.filter((r) => r.key === 'history')) {
      try {
        // The blob keeps newest first; write oldest to newest so the order (including same-millisecond entries) is preserved
        for (const ev of [...decodeBlob<AiEvent[]>(row.value)].reverse()) {
          if (!ev?.id) continue;
          aiHistory++;
          const body = redactSecrets(JSON.stringify(ev)).text;
          const p = legacyEpisode('ai-event', ev.id, { actor: `brain:${ev.operation}`, body, meta: { operation: ev.operation, ok: ev.ok, model: ev.model, ms: ev.ms }, occurredAt: ev.at, state: 'na', attempts: 0 });
          if (!episodes.has(p.id)) episodes.set(p.id, p);
        }
      } catch {
        issue('warn', 'undecodable', `memory-ai/history`);
      }
    }

    const sorted = (m: Map<string, PlannedRow>) => [...m.values()].sort((a, b) => a.id.localeCompare(b.id));
    return {
      // Versions and evidence in source order (deterministic): records in the same millisecond keep the $sequence order
      // of the legacy blob. The others in id order.
      rows: { versions: [...versions.values()], aliases: sorted(aliases), edges: sorted(edges), summaries: sorted(summaries), 'summary-edges': sorted(summaryEdges), episodes: [...episodes.values()] },
      heads,
      issues,
      sourceHash,
      fingerprint,
      erased,
      sources: {
        secrets: SOURCE_SKILLS.reduce((n, k) => n + secrets[k]!.filter((r) => k !== 'memory-ai' || r.key === 'history').length, 0),
        history: secrets['memory-history']!.length, mergeBackup: secrets['memory-merge-backup']!.length, trash: secrets['memory-ai-trash']!.length,
        themes: secrets['memory-themes']!.length, areas: secrets['memory-areas']!.length, journalPending, journalDead, aiHistory, memories: memories.length, knowledge: knowledge.length,
      },
    };
  }

  /**
   * Latest content version per fact in the table (excluding trash and permanent-delete markers). The table
   * is empty on the first migration; re-import after returning from the legacy path uses it to link chains.
   */
  private async latestVersions(): Promise<Map<string, Mark>> {
    const out = new Map<string, Mark>();
    await this.s.rows.scan(V3.versions, { limit: 100, select: ['factId', 'revision', 'recordedAt', 'op'] }, (page) => {
      for (const r of page) {
        if (r.op === 'trash' || r.op === 'purge') continue;
        const mark: Mark = { id: r.$id, revision: Number(r.revision ?? 0), at: Date.parse(String(r.recordedAt)) || 0 };
        const cur = out.get(String(r.factId));
        if (!cur || mark.revision > cur.revision || (mark.revision === cur.revision && mark.at >= cur.at)) out.set(String(r.factId), mark);
      }
    }).catch(() => undefined);
    return out;
  }

  /** Permanent-delete markers: fact → latest marker time (ms) */
  private async purgeTimes(): Promise<Map<string, number>> {
    const rows = await this.s.rows.list(V3.versions, { where: [W.eq('op', 'purge')], limit: 5000, select: ['factId', 'recordedAt'] }).catch(() => [] as StoredRow[]);
    const out = new Map<string, number>();
    for (const r of rows) out.set(String(r.factId), Math.max(out.get(String(r.factId)) ?? 0, Date.parse(String(r.recordedAt)) || 0));
    return out;
  }

  /** Current fingerprint of the frozen legacy blobs */
  async fingerprint(): Promise<string> {
    const secrets: Record<string, SecretRow[]> = {};
    for (const skill of SOURCE_SKILLS) secrets[skill] = await this.s.store.listSecrets(skill);
    return legacyFingerprint(secrets);
  }

  /**
   * Permanent deletion changes the legacy blobs on purpose: if the fingerprint equals the one stored before the deletion
   * (no un-imported legacy-path write in between) it is refreshed; otherwise the next boot imports again.
   */
  async refreshFingerprint(before: string): Promise<boolean> {
    const { row, payload } = await this.payload();
    if (!row || payload?.state !== 'applied' || payload.legacyFingerprint !== before) return false;
    const now = await this.fingerprint();
    await this.s.rows.update(V3.jobs, MIGRATE_JOB, { payload: packJson({ ...payload, legacyFingerprint: now } satisfies MigrationPayload), updatedAt: new Date().toISOString() }, String(row.$updatedAt));
    return true;
  }

  static planHash(rows: PlannedRow[]): string {
    return sha256hex(rows.map((r) => `${r.id}\t${r.contentHash}`).sort().join('\n'));
  }

  /** The planned ids as found in the store (`$id` query in batches of 100) */
  private async existing(phase: RowPhase, ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const select = phase === 'aliases' ? [] : phase === 'edges' || phase === 'summary-edges' ? ['pairHash', 'epoch'] : [COMPARE_COLUMN[phase]];
    for (const batch of chunks(ids, 100)) {
      for (const r of await this.s.rows.list(TABLE_OF[phase], { where: [W.eq('$id', ...batch)], limit: 100, select })) out.set(r.$id, storedHash(phase, r));
    }
    return out;
  }

  // ---------------------------------------------------------------- dry run

  /**
   * Read-only dry run; the report is written to the migrate-v3 job row (CAS) and to a migration-report evidence row.
   * It does not run while the migration is applying (MigrationConflict). If the migration was already applied the state is not
   * overwritten: the report goes to a separate row (migrate-v3-check). If the row changed since the start of the dry run
   * (e.g. apply started) it is not written, MigrationConflict.
   */
  async dryRun(opts: { persist?: boolean } = {}): Promise<DryRunReport> {
    const { row: prevRow, payload: prev } = await this.payload();
    if (prev?.state === 'applying') throw new MigrationConflict('Migration is being applied right now; the dry run can be refreshed once it finishes.');
    const plan = await this.plan();
    const issues = [...plan.issues];
    if (!this.s.active) issues.unshift({ level: 'blocking', code: 'schema-not-ready', detail: 'v3 is not active' });
    const counts: DryRunReport['counts'] = { sources: plan.sources, plan: {}, new: {}, same: {}, different: {} };
    const hashes: Record<string, string> = { source: plan.sourceHash };
    for (const phase of Object.keys(plan.rows) as RowPhase[]) {
      const rows = plan.rows[phase];
      const have = await this.existing(phase, rows.map((r) => r.id));
      let fresh = 0, same = 0, diff = 0;
      for (const r of rows) {
        const h = have.get(r.id);
        if (h === undefined) fresh++;
        else if (h === r.contentHash) same++;
        else {
          diff++;
          if (issues.filter((i) => i.code === 'id-collision').length < 20) issues.push({ level: 'blocking', code: 'id-collision', detail: `${TABLE_OF[phase]}/${r.id}` });
        }
      }
      counts.plan[phase] = rows.length;
      counts.new[phase] = fresh;
      counts.same[phase] = same;
      counts.different[phase] = diff;
      hashes[phase] = Migrator.planHash(rows);
    }
    counts.plan.heads = plan.heads.length;
    const issueCounts: Record<IssueLevel, number> = { blocking: 0, warn: 0, info: 0 };
    for (const i of issues) issueCounts[i.level]++;
    const reportHash = sha256hex(JSON.stringify({ counts, hashes, issues: issues.map((i) => `${i.level}:${i.code}:${i.detail}`).sort() }));
    const clean = issueCounts.blocking === 0;
    // The first clean dry run time and boot are kept (gate: clean on a previous boot or 12 hours ago)
    const firstCleanAt = clean ? (prev?.state === 'planned' && prev.firstCleanAt ? prev.firstCleanAt : new Date().toISOString()) : null;
    const bootId = clean && prev?.state === 'planned' && prev.firstCleanAt ? prev.bootId : this.s.bootId;
    const report: DryRunReport = { state: clean ? 'planned' : 'blocked', bootId, firstCleanAt, at: new Date().toISOString(), counts, hashes, issues: issues.slice(0, 50), issueCounts, reportHash, reportEpisodeId: null, persisted: 'none' };
    if (opts.persist !== false) {
      const ref = await this.s.episodes.append({ kind: 'migration-report', source: 'system', actor: this.s.writerId, body: JSON.stringify({ ...report, issues }), meta: { reportHash, state: report.state }, state: 'na' }).catch(() => null);
      report.reportEpisodeId = ref?.id ?? null;
      const data = { kind: 'migration', dedupKey: MIGRATE_JOB, state: report.state, payload: packJson(report), updatedAt: new Date().toISOString() };
      if (prev?.state === 'applied') {
        // The state of an applied migration is not overwritten (otherwise the next boot would merge the legacy blobs again)
        await this.s.rows.upsert(V3.jobs, CHECK_JOB, { ...data, kind: 'migration-check', dedupKey: CHECK_JOB });
        report.persisted = 'check';
      } else {
        try {
          if (prevRow) await this.s.rows.update(V3.jobs, MIGRATE_JOB, data, String(prevRow.$updatedAt));
          else await this.s.rows.create(V3.jobs, MIGRATE_JOB, { ...data, createdAt: data.updatedAt });
        } catch (err) {
          if (!(err instanceof RowConflict)) throw err;
          throw new MigrationConflict('Migration state changed during the dry run (e.g. apply started); report not written, refresh the dry run.');
        }
        report.persisted = 'state';
      }
    }
    const n = (k: string) => counts.new[k] ?? 0;
    this.log(`[storage] migration v3 dry run${report.persisted === 'check' ? ' (migration already applied; state unchanged)' : ''}: source ${plan.sources.secrets} secrets (history ${plan.sources.history}, trash ${plan.sources.trash}, themes ${plan.sources.themes}, areas ${plan.sources.areas}, journal ${plan.sources.journalPending}+${plan.sources.journalDead}, events ${plan.sources.aiHistory}) · memories ${plan.sources.memories} · plan +${n('versions')} versions/+${n('aliases')} aliases/+${n('edges') + n('summary-edges')} edges/+${n('summaries')} summaries/+${n('episodes')} evidence/${plan.heads.length} heads · ${issueCounts.blocking} blocking, ${issueCounts.warn} warnings · report ${reportHash.slice(0, 12)}`);
    return report;
  }

  // ---------------------------------------------------------------- apply

  /**
   * Applies the plan. `acknowledge`: blocking codes passed on purpose (panel). `resume`: continue an interrupted
   * apply from the phase it stopped in. Only creates; heads are linked with CAS.
   */
  async apply(opts: { acknowledge?: string[] } = {}): Promise<MigrationPayload> {
    const started = Date.now();
    if (!this.s.active) throw new Error('v3 is not active');
    const { row: leaseRow, payload: prev } = await this.payload();
    const resume = prev?.state === 'applying' ? prev : null;
    const plan = await this.plan();
    const blocking = plan.issues.filter((i) => i.level === 'blocking' && !(opts.acknowledge ?? []).includes(i.code));
    if (blocking.length) throw new Error(`Migration blocked: ${blocking.map((b) => b.code).join(', ')}`);
    // Lease: the migrate-v3 row is applying (CAS)
    let lease = await this.lease(leaseRow, { ...(prev ?? {}), state: 'applying', phase: resume?.phase ?? 'versions', cursor: resume?.cursor ?? null, acknowledged: opts.acknowledge ?? [] });
    const counts: Record<string, { created: number; existed: number; collided: number }> = {};
    const collisions: Issue[] = [];
    /** Versions of a fact permanently deleted during apply (not written, excluded from verification) */
    const skipped = new Set<string>();
    const startPhase = resume?.phase ? PHASES.indexOf(resume.phase) : 0;
    for (const phase of PHASES.slice(startPhase)) {
      this.log(`[storage] migration v3 applying: phase ${phase}`);
      if (phase === 'verify' || phase === 'heads') continue;
      const c = (counts[phase] = { created: 0, existed: 0, collided: 0 });
      // Where it stopped: in the plan, after the cursor (last written id); if the plan changed the phase restarts (only creates)
      const cursor = resume?.phase === phase ? resume.cursor ?? null : null;
      const at = cursor ? plan.rows[phase].findIndex((r) => r.id === cursor) : -1;
      const rows = plan.rows[phase].slice(at + 1);
      let n = 0;
      for (const batch of chunks(rows, 100)) {
        // If the panel switched back to the legacy path it stops (state stays applying; resumes where it stopped when v3 is enabled)
        if (!this.s.active) throw new MigrationConflict('Migration stopped: v3 was disabled meanwhile; it resumes where it stopped when v3 is enabled.');
        // Older versions of a fact permanently deleted after the plan was built are not written
        let write = batch;
        if (phase === 'versions') {
          const purgedNow = await this.purgeTimes();
          write = batch.filter((r) => {
            const t = purgedNow.get(String(r.data.factId));
            if (t === undefined || Date.parse(String(r.data.recordedAt)) > t) return true;
            skipped.add(r.id);
            return false;
          });
        }
        if (write.length) await this.writeBatch(TABLE_OF[phase], phase, write, c, collisions);
        n++;
        lease = await this.checkpoint(lease, { phase, cursor: batch[batch.length - 1]!.id, counts });
        await this.opts.afterBatch?.(phase, n);
      }
    }
    // Heads: a row without versionId is linked with CAS; skipped if a live write linked it
    const headCount = { linked: 0, skipped: 0 };
    if (startPhase <= PHASES.indexOf('heads')) {
      for (const h of plan.heads) {
        const row = await this.s.store.getMemory(h.id);
        if (!row?.stamp || row.versionId || factHash(row) !== h.contentHash) {
          headCount.skipped++;
          continue;
        }
        try {
          await this.s.store.updateMemoryIf({ ...row, versionId: h.versionId, contentHash: h.contentHash }, row.stamp);
          headCount.linked++;
        } catch (err) {
          if (!(err instanceof RowConflict)) throw err;
          headCount.skipped++;
        }
      }
      lease = await this.checkpoint(lease, { phase: 'verify', cursor: null, counts: { ...counts, heads: headCount } });
    }
    // Verification: every planned id is read and its digest compared. Excluding conflicts passed on purpose (acknowledged)
    // and skipped versions of a fact permanently deleted during apply
    const tolerated = new Set((opts.acknowledge ?? []).includes('id-collision') ? collisions.map((i) => i.detail) : []);
    let missing = 0;
    let mismatched = 0;
    for (const phase of Object.keys(plan.rows) as RowPhase[]) {
      const rows = plan.rows[phase].filter((r) => !skipped.has(r.id));
      const have = await this.existing(phase, rows.map((r) => r.id));
      for (const r of rows) {
        const h = have.get(r.id);
        if (h === undefined) missing++;
        else if (h !== r.contentHash && !tolerated.has(`${TABLE_OF[phase]}/${r.id}`)) mismatched++;
      }
    }
    const equal = mismatched === 0;
    const verify = { equal, missing, mismatched, collided: collisions.length, skipped: skipped.size };
    const created = Object.entries(counts).map(([k, v]) => `+${v.created} ${LABEL[k as RowPhase] ?? k}`).join(', ');
    if (!equal || missing > 0) {
      // Verification failed: the migration does not count as applied, legacy blobs keep being read. The integrity job
      // can repair heads/edges; then the dry run is refreshed and the gate applies again (only creates)
      const integrity = await runIntegrity(this.s, { log: this.log }).catch(() => null);
      const failed: MigrationPayload = {
        ...(prev ?? {}), state: 'blocked', applyMs: Date.now() - started, phase: 'verify', cursor: null, counts: { ...counts, heads: headCount }, verify,
        ...(integrity ? { integrity: { headMismatch: integrity.headMismatch, chainBroken: integrity.chainBroken, edgeDiff: integrity.edgeDiff, aliasDiff: integrity.aliasDiff, orphanVersions: integrity.orphanVersions } } : {}),
        issues: [{ level: 'blocking' as const, code: 'verify-failed', detail: `verification failed: missing ${missing}, different ${mismatched}` }, ...collisions, ...(prev?.issues ?? []).filter((i) => i.code !== 'verify-failed')].slice(0, 50),
        firstCleanAt: null, acknowledged: opts.acknowledge ?? [],
      };
      failed.issueCounts = { blocking: 0, warn: 0, info: 0 };
      for (const i of failed.issues ?? []) failed.issueCounts[i.level]++;
      await this.checkpoint(lease, failed, true);
      this.log(`[storage] !!! migration v3 verification failed (${Math.round((Date.now() - started) / 1000)} s): ${created} · missing ${missing}, different ${mismatched}, collisions ${collisions.length}. State is BLOCKED (not applied): legacy blobs keep being read; the integrity job can repair, then refresh the dry run.`);
      return failed;
    }
    this.s.legacyMerge = false;
    const integrity = await runIntegrity(this.s, { log: this.log });
    const done: MigrationPayload = {
      ...(prev ?? {}), state: 'applied', appliedAt: new Date().toISOString(), applyMs: Date.now() - started, phase: 'verify', cursor: null, counts: { ...counts, heads: headCount }, verify,
      integrity: { headMismatch: integrity.headMismatch, chainBroken: integrity.chainBroken, edgeDiff: integrity.edgeDiff, aliasDiff: integrity.aliasDiff, orphanVersions: integrity.orphanVersions },
      issues: [...(prev?.issues ?? []).filter((i) => i.code !== 'verify-failed'), ...collisions].slice(0, 50), acknowledged: opts.acknowledge ?? [],
      legacyFingerprint: plan.fingerprint, staleAt: undefined, staleWhy: undefined,
    };
    await this.checkpoint(lease, done, true);
    this.log(`[storage] migration v3 applied (${Math.round((Date.now() - started) / 1000)} s): ${created}, ${headCount.linked} heads linked · verification: hash equal, missing 0${skipped.size ? ` · skipped because permanently deleted ${skipped.size}` : ''}`);
    return done;
  }

  /** createMany (≤100); on conflict one by one: identical digest is success, otherwise id-collision and skip */
  private async writeBatch(table: string, phase: RowPhase, batch: PlannedRow[], c: { created: number; existed: number; collided: number }, collisions: Issue[]): Promise<void> {
    try {
      await this.s.rows.createMany(table, batch.map((r) => ({ ...r.data, $id: r.id })));
      c.created += batch.length;
      return;
    } catch (err) {
      if (!(err instanceof RowConflict)) throw err;
    }
    for (const r of batch) {
      try {
        await this.s.rows.create(table, r.id, r.data);
        c.created++;
      } catch (err) {
        if (!(err instanceof RowConflict)) throw err;
        const have = await this.s.rows.get(table, r.id);
        if (have && storedHash(phase, have) === r.contentHash) c.existed++;
        else {
          c.collided++;
          collisions.push({ level: 'blocking', code: 'id-collision', detail: `${table}/${r.id}` });
        }
      }
    }
  }

  private async lease(row: StoredRow | null, payload: MigrationPayload): Promise<StoredRow> {
    const data = { kind: 'migration', dedupKey: MIGRATE_JOB, state: payload.state, leaseOwner: this.s.writerId, leaseUntil: new Date(Date.now() + 90_000).toISOString(), nonce: randomBytes(8).toString('hex'), payload: packJson(payload), updatedAt: new Date().toISOString() };
    if (!row) return this.s.rows.create(V3.jobs, MIGRATE_JOB, { ...data, createdAt: new Date().toISOString() });
    const prevOwner = row.leaseOwner && row.state === 'applying' && row.leaseOwner !== this.s.writerId && Date.parse(String(row.leaseUntil)) > Date.now();
    if (prevOwner) throw new LeaseBusy(String(row.leaseOwner), Date.parse(String(row.leaseUntil)));
    return this.s.rows.update(V3.jobs, MIGRATE_JOB, data, String(row.$updatedAt));
  }

  private async checkpoint(lease: StoredRow, patch: Partial<MigrationPayload>, final = false): Promise<StoredRow> {
    const payload = { ...unpackJson<MigrationPayload>(lease.payload, { state: 'applying' }), ...patch };
    return this.s.rows.update(V3.jobs, MIGRATE_JOB, { state: final ? payload.state : 'applying', leaseUntil: new Date(Date.now() + 90_000).toISOString(), nonce: randomBytes(8).toString('hex'), payload: packJson(payload), updatedAt: new Date().toISOString() }, String(lease.$updatedAt));
  }

  // ---------------------------------------------------------------- gate and boot

  /** Automatic apply gate */
  gate(p: MigrationPayload | null): { ok: boolean; why: string } {
    if (!p || p.state !== 'planned') return { ok: false, why: p?.state === 'blocked' ? 'blocking issue present' : 'no dry run' };
    if (this.s.settings.hold) return { ok: false, why: 'held from the panel' };
    if (!this.s.bootBackupOk) return { ok: false, why: 'the backup of this boot could not be taken' };
    const age = Date.now() - Date.parse(String(p.firstCleanAt ?? ''));
    if (p.bootId !== this.s.bootId || age >= 12 * 3_600_000) return { ok: true, why: p.bootId !== this.s.bootId ? 'clean dry run on a previous boot' : 'clean for 12 hours' };
    return { ok: false, why: 'next boot or after 12 hours' };
  }

  /**
   * After activation (boot, return to v3 from the panel): on an applied migration the fingerprint of the frozen blobs
   * is checked; if `stale` it is imported again; an interrupted apply resumes. In other states null
   * (boot goes through dry run and gate). `force`: the owner explicitly returned to v3 (hold is ignored).
   */
  async resync(opts: { force?: boolean } = {}): Promise<MigrationPayload | null> {
    const { row, payload } = await this.payload();
    if (payload?.state === 'applied' && row) return (await this.checkLegacy(row, payload, opts)).payload;
    if (payload?.state === 'stale') return this.reimport(payload.staleWhy ?? 'returned from the legacy path', opts);
    if (payload?.state === 'applying') {
      this.log('[storage] migration v3 was interrupted: resuming where it stopped');
      try {
        return await this.apply({ acknowledge: payload.acknowledged ?? [] });
      } catch (err) {
        if (!(err instanceof LeaseBusy)) throw err;
        // The previous process (overlapping deploy) still holds the lease: retry when the lease expires
        this.log(`[storage] migration v3 is being applied by another process (${err.owner}); will retry when the lease expires`);
        const timer = setTimeout(() => { void this.resync().catch((e: Error) => this.log(`[storage] !!! migration v3 failed (${e.message})`)); }, Math.max(1000, err.until - Date.now() + 1000));
        timer.unref?.();
        return payload;
      }
    }
    return null;
  }

  /** Boot flow: fingerprint if applied, re-import if stale, resumes if interrupted; otherwise dry run and gate */
  async boot(): Promise<MigrationPayload | null> {
    const done = await this.resync();
    if (done) return done;
    const report = await this.dryRun();
    return this.maybeApply(report);
  }

  /**
   * Applied migration: is the fingerprint of the frozen blobs the same as when it was applied? If not, data was written
   * on the legacy path (panel legacy, ARNEX_STORAGE_V3=off, rollback to an old image, boot window): the state becomes `stale`,
   * readers merge the legacy blobs again and dry run + apply run on their own (only creates; safe).
   */
  async checkLegacy(row: StoredRow, payload: MigrationPayload, opts: { force?: boolean } = {}): Promise<{ changed: boolean; payload: MigrationPayload }> {
    const fp = await this.fingerprint();
    if (payload.legacyFingerprint === fp) {
      this.s.legacyMerge = false;
      return { changed: false, payload };
    }
    const why = payload.legacyFingerprint ? 'legacy blobs changed after the migration' : 'migration fingerprint missing';
    this.log(`[storage] !!! migration v3 data written on the legacy path after apply (${why}): trash, history, themes, journal and brain events are being imported again`);
    await this.markStale(row, payload, why);
    return { changed: true, payload: await this.reimport(why, opts) };
  }

  /** Marks an applied migration `stale` (CAS); readers merge the legacy blobs again */
  async markStale(row: StoredRow, payload: MigrationPayload, why: string): Promise<void> {
    this.s.legacyMerge = true;
    const at = new Date().toISOString();
    try {
      await this.s.rows.update(V3.jobs, MIGRATE_JOB, { state: 'stale', payload: packJson({ ...payload, state: 'stale', staleAt: at, staleWhy: why } satisfies MigrationPayload), updatedAt: at }, String(row.$updatedAt));
    } catch (err) {
      if (!(err instanceof RowConflict)) throw err;
      throw new MigrationConflict('Migration state changed meanwhile; try again.');
    }
  }

  /** stale migration: dry run + apply (the gate is not awaited; the panel hold is honored unless `force`) */
  async reimport(why: string, opts: { force?: boolean } = {}): Promise<MigrationPayload> {
    this.s.legacyMerge = true;
    if (this.s.settings.hold && !opts.force) {
      this.log(`[storage] migration v3 re-import is held (from the panel; ${why}): legacy blobs are read together with the tables`);
      return (await this.payload()).payload ?? { state: 'stale' };
    }
    const report = await this.dryRun();
    if (report.state !== 'planned') {
      this.log(`[storage] !!! migration v3 could not be re-imported (${report.issueCounts.blocking} blocking; ${why}): legacy blobs keep being read together with the tables, see the report in the panel`);
      return report;
    }
    return this.apply();
  }

  /** Applies the plan if the gate is open; otherwise a waiting row */
  async maybeApply(report: MigrationPayload): Promise<MigrationPayload> {
    const g = this.gate(report);
    if (!g.ok) {
      this.log(`[storage] migration v3 waiting (${g.why})`);
      return report;
    }
    return this.apply();
  }
}
