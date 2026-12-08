import { AppwriteError, AppwriteRest, Q, type Query } from '../appwrite/rest.js';
import { RowConflict, assertId, type Filter, type RowQuery, type RowStore, type SchemaReport, type StoredRow } from './rows.js';
import { ensureSchemaVia, type EnsureOptions } from './schema-ensure.js';
import type { ColumnSpec, TableSpec } from './schema.js';

/** System columns: always read, even when `select` is given */
const SYSTEM = ['$id', '$sequence', '$createdAt', '$updatedAt'];

function toQuery(f: Filter): Query {
  const v = f.values ?? [];
  switch (f.op) {
    case 'equal':
      return Q.equal(f.col, ...v);
    case 'notEqual':
      return Q.notEqual(f.col, v[0]);
    case 'lessThan':
      return Q.lessThan(f.col, v[0]);
    case 'lessThanEqual':
      return Q.lessThanEqual(f.col, v[0]);
    case 'greaterThan':
      return Q.greaterThan(f.col, v[0]);
    case 'greaterThanEqual':
      return Q.greaterThanEqual(f.col, v[0]);
    case 'isNull':
      return Q.isNull(f.col);
    case 'isNotNull':
      return Q.isNotNull(f.col);
  }
}

const conflict = (err: unknown, table: string, id: string): unknown => {
  if (err instanceof AppwriteError && err.status === 409) return new RowConflict(/update_conflict/.test(err.type) ? 'modified' : 'exists', table, id);
  return err;
};

/**
 * RowStore on top of Appwrite TablesDB. Lists are read with `total=false`, scans are paged with
 * `orderAsc($sequence)` + `cursorAfter` + `select`; CAS uses `X-Appwrite-Timestamp`.
 */
export class AppwriteRowStore implements RowStore {
  constructor(
    private readonly api: AppwriteRest,
    private readonly ensureOpts: EnsureOptions = {},
  ) {}

  ensureSchema(tables: TableSpec[], extra: Array<{ table: string; columns: ColumnSpec[] }> = []): Promise<SchemaReport> {
    return ensureSchemaVia((m, p, b) => this.api.call(m, p, b), this.api.database, tables, extra, this.ensureOpts);
  }

  async get(table: string, id: string, select?: string[]): Promise<StoredRow | null> {
    return (await this.api.getRow(table, assertId(id), select?.length ? [...new Set([...SYSTEM, ...select])] : undefined)) as StoredRow | null;
  }

  async create(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    try {
      return (await this.api.createRow(table, assertId(id), data)) as StoredRow;
    } catch (err) {
      throw conflict(err, table, id);
    }
  }

  async createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<void> {
    if (!rows.length) return;
    for (const r of rows) assertId(r.$id);
    try {
      await this.api.createRows(table, rows);
    } catch (err) {
      throw conflict(err, table, rows[0]!.$id);
    }
  }

  async upsert(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    return (await this.api.upsertRow(table, assertId(id), data)) as StoredRow;
  }

  async update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): Promise<StoredRow> {
    try {
      return (await this.api.updateRow(table, assertId(id), data, { ifUnmodifiedSince })) as StoredRow;
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 404) throw new RowConflict('missing', table, id);
      throw conflict(err, table, id);
    }
  }

  async updateMany(table: string, ids: string[], data: Record<string, unknown>): Promise<number> {
    if (!ids.length) return 0;
    if (ids.length > 100) throw new AppwriteError(400, 'general_argument_invalid', 'updateMany takes at most 100 ids');
    for (const id of ids) assertId(id);
    return (await this.api.updateRows(table, data, [Q.equal('$id', ...ids)])).length;
  }

  async remove(table: string, id: string, ifUnmodifiedSince?: string): Promise<boolean> {
    try {
      return await this.api.deleteRow(table, assertId(id), { ifUnmodifiedSince });
    } catch (err) {
      throw conflict(err, table, id);
    }
  }

  private queries(q: Partial<RowQuery>): Query[] {
    const out: Query[] = (q.where ?? []).map(toQuery);
    for (const [col, dir] of q.order ?? []) out.push(dir === 'asc' ? Q.orderAsc(col) : Q.orderDesc(col));
    if (q.limit !== undefined) out.push(Q.limit(q.limit));
    if (q.cursorAfter) out.push(Q.cursorAfter(q.cursorAfter));
    if (q.select?.length) out.push(Q.select([...new Set([...SYSTEM, ...q.select])]));
    return out;
  }

  async list(table: string, q: RowQuery): Promise<StoredRow[]> {
    return (await this.api.listRows(table, this.queries(q), { total: false })).rows as StoredRow[];
  }

  async count(table: string, where: Filter[]): Promise<number> {
    return (await this.api.listRows(table, [...where.map(toQuery), Q.limit(1), Q.select(['$id'])])).total;
  }

  async scan(table: string, q: Omit<RowQuery, 'cursorAfter' | 'order'>, onPage: (rows: StoredRow[]) => Promise<void> | void): Promise<void> {
    let cursor: string | undefined;
    const limit = Math.max(1, Math.min(q.limit || 100, 100));
    for (;;) {
      const rows = await this.list(table, { ...q, order: [['$sequence', 'asc']], limit, cursorAfter: cursor });
      if (rows.length) await onPage(rows);
      if (rows.length < limit) return;
      cursor = rows[rows.length - 1]!.$id;
    }
  }
}
