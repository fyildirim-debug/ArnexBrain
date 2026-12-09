import type { ColumnSpec, TableSpec } from './schema.js';

/**
 * Generic row store (storage v3), implemented by SqliteStore: case-insensitive ids, `$sequence`,
 * `$updatedAt` advances only when a value changes, conditional writes fail with RowConflict, default
 * limit 25. The id is checked with `assertId` on every call.
 */

export interface StoredRow {
  $id: string;
  $sequence: number;
  $createdAt: string;
  $updatedAt: string;
  [column: string]: unknown;
}

export type FilterOp = 'equal' | 'notEqual' | 'lessThan' | 'lessThanEqual' | 'greaterThan' | 'greaterThanEqual' | 'isNull' | 'isNotNull';

export interface Filter {
  op: FilterOp;
  col: string;
  values?: unknown[];
}

/** Filter shortcuts */
export const W = {
  eq: (col: string, ...values: unknown[]): Filter => ({ op: 'equal', col, values }),
  ne: (col: string, value: unknown): Filter => ({ op: 'notEqual', col, values: [value] }),
  lt: (col: string, value: unknown): Filter => ({ op: 'lessThan', col, values: [value] }),
  lte: (col: string, value: unknown): Filter => ({ op: 'lessThanEqual', col, values: [value] }),
  gt: (col: string, value: unknown): Filter => ({ op: 'greaterThan', col, values: [value] }),
  gte: (col: string, value: unknown): Filter => ({ op: 'greaterThanEqual', col, values: [value] }),
  isNull: (col: string): Filter => ({ op: 'isNull', col }),
  notNull: (col: string): Filter => ({ op: 'isNotNull', col }),
};

export interface RowQuery {
  where?: Filter[];
  /** ordering; ties broken by `$sequence` */
  order?: Array<[string, 'asc' | 'desc']>;
  /** required: there is no unbounded list */
  limit: number;
  cursorAfter?: string;
  /** only these columns ($id, $sequence, $createdAt, $updatedAt are always returned) */
  select?: string[];
}

/** 409: id already exists / row changed after it was read / row missing (CAS) */
export class RowConflict extends Error {
  constructor(
    readonly kind: 'exists' | 'modified' | 'missing',
    readonly table: string,
    readonly id: string,
  ) {
    super(kind === 'exists' ? `Row already exists: ${table}/${id}` : kind === 'modified' ? `Row changed in the meantime: ${table}/${id}` : `Row not found: ${table}/${id}`);
  }
}

/** A refused call: `status` follows HTTP (400 bad input, 404 no such table), `type` names the reason */
export class RowStoreError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ColumnDrift {
  table: string;
  column: string;
  kind: 'type' | 'size' | 'failed' | 'missing-table';
  expected: string;
  actual: string;
  blocking: boolean;
}

export interface SchemaReport {
  ok: boolean;
  ms: number;
  tables: { created: number; existing: number };
  columns: { created: number; existing: number };
  indexes: { created: number; existing: number };
  /** columns added to the memories table */
  memories: number;
  drift: ColumnDrift[];
  /** Actual size of varchar columns smaller than expected: writes are truncated to it */
  sizes: Record<string, Record<string, number>>;
  error?: string;
}

export interface RowStore {
  ensureSchema(tables: TableSpec[], extra?: Array<{ table: string; columns: ColumnSpec[] }>): Promise<SchemaReport>;
  get(table: string, id: string, select?: string[]): Promise<StoredRow | null>;
  create(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow>;
  /** at most 100 rows, each with `$id`; all or nothing (a single conflict → RowConflict('exists')) */
  createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<void>;
  upsert(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow>;
  /** `ifUnmodifiedSince`: the $updatedAt that was read; RowConflict('modified') if the row is newer */
  update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): Promise<StoredRow>;
  /** 1..100 ids; there is no bulk update without ids */
  updateMany(table: string, ids: string[], data: Record<string, unknown>): Promise<number>;
  remove(table: string, id: string, ifUnmodifiedSince?: string): Promise<boolean>;
  /** single page (total=false) */
  list(table: string, q: RowQuery): Promise<StoredRow[]>;
  /** counts up to 5000; for small sets only */
  count(table: string, where: Filter[]): Promise<number>;
  /** all rows in `$sequence` order, page by page (cursorAfter + select + total=false) */
  scan(table: string, q: Omit<RowQuery, 'cursorAfter' | 'order'>, onPage: (rows: StoredRow[]) => Promise<void> | void): Promise<void>;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,35}$/;

/** id in v3 tables: lowercase, at most 36 characters, does not start with `_ . -` */
export function assertId(id: string): string {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new RowStoreError(400, 'general_argument_invalid', `Invalid row id: ${String(id).slice(0, 60)}`);
  return id;
}

/** JSON column: the value wrapped with a format version */
export function packJson(value: unknown): string {
  return JSON.stringify({ v: 1, d: value ?? null });
}

export function unpackJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { v?: number; d?: T };
    return parsed && typeof parsed === 'object' && 'd' in parsed ? (parsed.d ?? fallback) : fallback;
  } catch {
    return fallback;
  }
}

/** Table missing (before the schema is set up) */
export const isMissingTable = (err: unknown): boolean => {
  const e = err as { status?: number; type?: string; message?: string };
  return e?.status === 404 && /table|collection|database/i.test(`${e.type ?? ''} ${e.message ?? ''}`);
};

/** Batch size: at most 100 rows per bulk write */
export const BATCH = 100;

export function chunks<T>(items: T[], size = BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
