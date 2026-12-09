/**
 * Storage v3 tables (schema version 3): the single source of their columns and indexes. The server sets
 * them up at startup with `ensureSchema`.
 *
 * Rules: every column is optional (NULL until written); a column is never changed or deleted, only added.
 */

export type ColumnType = 'varchar' | 'text' | 'mediumtext' | 'integer' | 'float' | 'boolean' | 'datetime';

export interface ColumnSpec {
  key: string;
  type: ColumnType;
  /** varchar only: characters */
  size?: number;
}

export interface IndexSpec {
  key: string;
  columns: string[];
}

export interface TableSpec {
  id: string;
  name: string;
  columns: ColumnSpec[];
  indexes: IndexSpec[];
}

export const SPEC_VERSION = 3;

/** byte limit of a `text` column, and of a `mediumtext` one */
export const TEXT_BYTES = 65_535;
export const MEDIUMTEXT_BYTES = 16_777_215;

const V = (key: string, size: number): ColumnSpec => ({ key, type: 'varchar', size });
const T = (key: string): ColumnSpec => ({ key, type: 'text' });
const M = (key: string): ColumnSpec => ({ key, type: 'mediumtext' });
const I = (key: string): ColumnSpec => ({ key, type: 'integer' });
const F = (key: string): ColumnSpec => ({ key, type: 'float' });
const B = (key: string): ColumnSpec => ({ key, type: 'boolean' });
const D = (key: string): ColumnSpec => ({ key, type: 'datetime' });
const X = (key: string, columns: string[]): IndexSpec => ({ key, columns });

/** Table names */
export const V3 = {
  episodes: 'episodes',
  versions: 'fact_versions',
  aliases: 'aliases',
  edges: 'edges',
  summaries: 'summaries',
  jobs: 'jobs',
  ledger: 'model_ledger',
} as const;

export const V3_TABLES: TableSpec[] = [
  {
    id: V3.episodes,
    name: 'Evidence (append-only)',
    columns: [
      V('kind', 24), V('source', 16), V('actor', 128), D('occurredAt'), D('recordedAt'), V('writerId', 16), I('seq'),
      V('prevHash', 64), V('hash', 64), V('bodyHash', 64), I('size'), I('redactions'), M('body'), V('parentId', 36), I('chunk'),
      T('meta'), V('state', 12), I('attempts'), D('stateAt'), V('lastError', 300),
    ],
    indexes: [X('k_kind_state', ['kind', 'state']), X('k_occurred', ['occurredAt']), X('k_writer_seq', ['writerId', 'seq']), X('k_bodyhash', ['bodyHash'])],
  },
  {
    id: V3.versions,
    name: 'Fact versions (unbounded history)',
    columns: [
      V('factId', 36), V('key', 96), I('revision'), V('op', 24), V('origin', 12), V('reason', 400), V('actor', 64), T('snapshot'),
      V('snapshotHash', 64), V('prevVersionId', 36), V('episodeId', 36), V('jobId', 36), T('meta'), D('recordedAt'),
    ],
    indexes: [X('k_fact', ['factId', 'recordedAt']), X('k_op', ['op', 'recordedAt']), X('k_episode', ['episodeId'])],
  },
  {
    id: V3.aliases,
    name: 'Aliases (old key → fact)',
    columns: [V('ns', 16), V('alias', 128), V('targetId', 64), V('kind', 16), B('active'), V('origin', 12), D('createdAt'), D('updatedAt')],
    indexes: [X('k_target', ['targetId']), X('k_alias', ['ns', 'alias'])],
  },
  {
    id: V3.edges,
    name: 'Edges (typed, weighted, bitemporal)',
    columns: [
      V('pairHash', 32), I('epoch'), V('type', 24), V('srcKind', 12), V('srcId', 64), V('srcKey', 96), V('dstKind', 12), V('dstId', 64), V('dstKey', 96),
      V('status', 12), F('weight'), F('confidence'), D('validFrom'), D('validTo'), D('recordedAt'), D('invalidatedAt'),
      V('createdBy', 64), V('closedBy', 64), V('reason', 300), V('episodeId', 36), V('jobId', 36), V('origin', 12),
    ],
    indexes: [X('k_src', ['srcId', 'status']), X('k_dst', ['dstId', 'status']), X('k_pair', ['pairHash']), X('k_type', ['type', 'status'])],
  },
  {
    id: V3.summaries,
    name: 'Theme and area summaries (versioned)',
    columns: [
      V('sid', 32), V('level', 12), V('name', 120), T('summary'), M('members'), I('memberCount'), V('memberHash', 64), T('conflicts'),
      V('status', 12), D('validFrom'), D('validTo'), D('updatedAt'), V('supersededBy', 32), V('supersededByRow', 36),
      V('model', 64), V('jobId', 36), V('episodeId', 36), V('contentHash', 64), V('origin', 12),
    ],
    indexes: [X('k_level_status', ['level', 'status']), X('k_sid', ['sid'])],
  },
  {
    id: V3.jobs,
    name: 'Jobs (lease, retry, dead job)',
    columns: [
      V('kind', 24), V('dedupKey', 200), V('state', 12), I('priority'), I('attempts'), I('maxAttempts'), D('nextRunAt'), V('leaseOwner', 40),
      D('leaseUntil'), V('nonce', 16), V('lastError', 1000), M('payload'), T('result'), D('createdAt'), D('updatedAt'), D('doneAt'),
    ],
    indexes: [X('k_state_next', ['state', 'nextRunAt']), X('k_kind_state', ['kind', 'state'])],
  },
  {
    id: V3.ledger,
    name: 'Model call ledger',
    columns: [
      D('at'), V('writerId', 16), I('seq'), V('callId', 36), V('model', 64), V('requestedModel', 64), V('tier', 8), V('session', 40),
      V('operation', 32), I('attempt'), I('inTok'), I('outTok'), I('cachedTok'), I('reasoningTok'), I('ms'), I('httpStatus'), B('ok'),
      V('finishReason', 24), V('errorClass', 24), F('listUsd'), F('poolUsd'), B('priced'), V('jobId', 36), V('episodeId', 36),
    ],
    indexes: [X('k_at', ['at']), X('k_model_at', ['model', 'at'])],
  },
];

/** Two optional columns added to the existing `memories` table */
export const MEMORIES_TABLE = 'memories';
export const MEMORIES_V3_COLUMNS: ColumnSpec[] = [V('versionId', 36), V('contentHash', 64)];

export const tableSpec = (id: string): TableSpec | undefined => V3_TABLES.find((t) => t.id === id);

/** The column's varchar size in the schema (null if not varchar) */
export function varcharSize(table: string, column: string): number | null {
  const c = tableSpec(table)?.columns.find((x) => x.key === column);
  return c?.type === 'varchar' ? c.size ?? null : null;
}
