import { RowStoreError, type Filter, type RowQuery, type StoredRow } from './rows.js';
import { MEDIUMTEXT_BYTES, TEXT_BYTES, type ColumnSpec, type ColumnType, type IndexSpec, type TableSpec } from './schema.js';

/**
 * In-memory table engine. The file store (FileStore.rows) and the fake Appwrite in tests share
 * this engine; it mimics Appwrite 1.9 behaviour:
 *  - ids are unique case-insensitively, at most 36 characters;
 *  - `$sequence` increases per table; `$createdAt`/`$updatedAt` are written with a monotonic ms clock
 *    in Appwrite format (+00:00); `$updatedAt` advances only when a value changes;
 *  - the equivalent of `X-Appwrite-Timestamp` is a CAS 409 (row_update_conflict), an existing id is 409
 *    (row_already_exists); bulk insert is at most 100 rows and all-or-nothing;
 *  - without `limit` it returns 25 rows (so mistakes show up in tests); an unknown `cursorAfter` is 400;
 *  - in a table with a registered schema, an unknown column, varchar overflow and a wrong type are 400:
 *    schema drift breaks in tests just as it does in production. Text equality is case-insensitive.
 */

export interface MemTablesOptions {
  /** Tables without a registered schema that are still writable (legacy tables in the fake Appwrite) */
  lenientTables?: string[];
  /** How many table reads until a new column/index is ready (0: immediately) */
  columnDelay?: number;
}

const INTERNAL: Record<string, ColumnType> = { $id: 'varchar', $sequence: 'integer', $createdAt: 'datetime', $updatedAt: 'datetime' };
const APPWRITE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
/** Appwrite column type name (float → double in the response model) */
const TYPE_NAME: Record<ColumnType, string> = { varchar: 'varchar', text: 'text', mediumtext: 'mediumtext', integer: 'integer', float: 'double', boolean: 'boolean', datetime: 'datetime' };
const TYPE_FROM: Record<string, ColumnType> = { varchar: 'varchar', string: 'varchar', text: 'text', mediumtext: 'mediumtext', integer: 'integer', float: 'float', double: 'float', boolean: 'boolean', datetime: 'datetime' };

export const awDate = (ms: number): string => new Date(ms).toISOString().replace('Z', '+00:00');

type Status = 'processing' | 'available' | 'failed';

export class MemTables {
  private readonly index = new Map<string, Map<string, StoredRow>>();
  private readonly seqs = new Map<string, number>();
  private last = 0;
  private readonly lenient: Set<string>;
  /** `table.column` / `table#index` → status and remaining reads */
  private readonly states = new Map<string, { status: Status; polls: number }>();
  /** Test: these columns become `failed` when created */
  readonly failColumns = new Set<string>();

  constructor(
    readonly rows: Record<string, StoredRow[]> = {},
    readonly specs: Record<string, TableSpec> = {},
    private readonly opts: MemTablesOptions = {},
  ) {
    this.lenient = new Set(opts.lenientTables ?? []);
    for (const [table, list] of Object.entries(rows)) {
      const map = new Map<string, StoredRow>();
      let seq = 0;
      for (const r of list) {
        map.set(r.$id.toLowerCase(), r);
        seq = Math.max(seq, Number(r.$sequence) || 0);
        this.last = Math.max(this.last, Date.parse(String(r.$updatedAt)) || 0);
      }
      this.index.set(table, map);
      this.seqs.set(table, seq);
    }
  }

  /** Monotonic ms clock: two writes in the same ms get different `$updatedAt` values */
  now(): string {
    const t = Math.max(Date.now(), this.last + 1);
    this.last = t;
    return awDate(t);
  }

  hasTable(table: string): boolean {
    return !!this.specs[table] || this.lenient.has(table);
  }

  private table(table: string): Map<string, StoredRow> {
    if (!this.hasTable(table)) throw new RowStoreError(404, 'table_not_found', `Table with the requested ID '${table}' could not be found.`);
    let map = this.index.get(table);
    if (!map) {
      map = new Map();
      this.index.set(table, map);
      this.rows[table] ??= [];
      this.seqs.set(table, 0);
    }
    return map;
  }

  private columns(table: string): Map<string, ColumnSpec> | null {
    const spec = this.specs[table];
    if (!spec) return null;
    return new Map(spec.columns.filter((c) => this.states.get(`${table}.${c.key}`)?.status !== 'processing' && this.states.get(`${table}.${c.key}`)?.status !== 'failed').map((c) => [c.key, c]));
  }

  private typeOf(table: string, col: string): ColumnType | null {
    if (INTERNAL[col]) return INTERNAL[col]!;
    return this.specs[table]?.columns.find((c) => c.key === col)?.type ?? null;
  }

  private static checkId(id: string): void {
    if (typeof id !== 'string' || !APPWRITE_ID.test(id)) {
      throw new RowStoreError(400, 'general_argument_invalid', 'Invalid `rowId` param: Parameter must contain at most 36 chars. Valid chars are a-z, A-Z, 0-9, period, hyphen, and underscore. Can\'t start with a special char');
    }
  }

  /** Validates the data against the schema and normalizes it (date → +00:00 format) */
  private clean(table: string, data: Record<string, unknown>): Record<string, unknown> {
    const cols = this.columns(table);
    const out: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(data)) {
      if (raw === undefined) continue;
      if (k.startsWith('$')) throw new RowStoreError(400, 'row_invalid_structure', `Invalid document structure: Attribute "${k}" is not allowed`);
      if (!cols) {
        out[k] = raw;
        continue;
      }
      const c = cols.get(k);
      if (!c) throw new RowStoreError(400, 'row_invalid_structure', `Invalid document structure: Unknown attribute: "${k}"`);
      if (raw === null) {
        out[k] = null;
        continue;
      }
      const bad = (why: string) => new RowStoreError(400, 'row_invalid_structure', `Invalid document structure: Attribute "${k}" has invalid ${why}`);
      switch (c.type) {
        case 'varchar':
          if (typeof raw !== 'string') throw bad('type. Value must be a valid string');
          if ([...raw].length > (c.size ?? 0)) throw bad(`format. Value must be a valid string and no longer than ${c.size} chars`);
          out[k] = raw;
          break;
        case 'text':
        case 'mediumtext':
          if (typeof raw !== 'string') throw bad('type. Value must be a valid string');
          if (Buffer.byteLength(raw) > (c.type === 'text' ? TEXT_BYTES : MEDIUMTEXT_BYTES)) throw bad('format. Value is too long');
          out[k] = raw;
          break;
        case 'integer':
          if (typeof raw !== 'number' || !Number.isInteger(raw)) throw bad('type. Value must be a valid integer');
          out[k] = raw;
          break;
        case 'float':
          if (typeof raw !== 'number' || !Number.isFinite(raw)) throw bad('type. Value must be a valid float');
          out[k] = raw;
          break;
        case 'boolean':
          if (typeof raw !== 'boolean') throw bad('type. Value must be a valid boolean');
          out[k] = raw;
          break;
        case 'datetime': {
          const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
          if (!Number.isFinite(ms)) throw bad('format. Value must be valid date');
          out[k] = awDate(ms);
          break;
        }
      }
    }
    return out;
  }

  private blank(table: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const c of this.specs[table]?.columns ?? []) out[c.key] = null;
    return out;
  }

  private insert(table: string, id: string, data: Record<string, unknown>): StoredRow {
    const map = this.table(table);
    const seq = (this.seqs.get(table) ?? 0) + 1;
    this.seqs.set(table, seq);
    const at = this.now();
    const row: StoredRow = { $id: id, $sequence: seq, $createdAt: at, $updatedAt: at, ...this.blank(table), ...data };
    map.set(id.toLowerCase(), row);
    (this.rows[table] ??= []).push(row);
    return row;
  }

  get(table: string, id: string): StoredRow | null {
    if (!this.hasTable(table)) throw new RowStoreError(404, 'table_not_found', `Table with the requested ID '${table}' could not be found.`);
    MemTables.checkId(id);
    const row = this.index.get(table)?.get(id.toLowerCase());
    return row ? { ...row } : null;
  }

  create(table: string, id: string, data: Record<string, unknown>): StoredRow {
    const map = this.table(table);
    MemTables.checkId(id);
    const clean = this.clean(table, data);
    if (map.has(id.toLowerCase())) throw new RowStoreError(409, 'row_already_exists', 'Row with the requested ID already exists. Try again with a different ID or use ID.unique() to generate a unique ID.');
    return { ...this.insert(table, id, clean) };
  }

  createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): StoredRow[] {
    const map = this.table(table);
    if (rows.length > 100) throw new RowStoreError(400, 'general_argument_invalid', 'Invalid `rows` param: Value must be a valid array no longer than 100 items');
    const seen = new Set<string>();
    const cleaned = rows.map((r) => {
      const { $id, ...data } = r;
      MemTables.checkId($id);
      const key = $id.toLowerCase();
      if (map.has(key) || seen.has(key)) throw new RowStoreError(409, 'row_already_exists', 'Row with the requested ID already exists.');
      seen.add(key);
      return { id: $id, data: this.clean(table, data) };
    });
    return cleaned.map((r) => ({ ...this.insert(table, r.id, r.data) }));
  }

  private apply(table: string, row: StoredRow, data: Record<string, unknown>): StoredRow {
    let changed = false;
    for (const [k, v] of Object.entries(data)) {
      if (JSON.stringify(row[k] ?? null) !== JSON.stringify(v ?? null)) {
        row[k] = v;
        changed = true;
      }
    }
    if (changed) row.$updatedAt = this.now();
    return row;
  }

  update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): StoredRow {
    const map = this.table(table);
    MemTables.checkId(id);
    const row = map.get(id.toLowerCase());
    if (!row) throw new RowStoreError(404, 'row_not_found', 'Row with the requested ID could not be found.');
    const clean = this.clean(table, data);
    if (ifUnmodifiedSince !== undefined && Date.parse(row.$updatedAt) > Date.parse(ifUnmodifiedSince)) {
      throw new RowStoreError(409, 'row_update_conflict', 'Remote row is newer than local.');
    }
    return { ...this.apply(table, row, clean) };
  }

  upsert(table: string, id: string, data: Record<string, unknown>): StoredRow {
    const map = this.table(table);
    MemTables.checkId(id);
    const row = map.get(id.toLowerCase());
    const clean = this.clean(table, data);
    return row ? { ...this.apply(table, row, clean) } : { ...this.insert(table, id, clean) };
  }

  updateWhere(table: string, data: Record<string, unknown>, where: Filter[]): StoredRow[] {
    const map = this.table(table);
    for (const f of where) this.checkColumn(table, f.col);
    const clean = this.clean(table, data);
    const out: StoredRow[] = [];
    for (const row of map.values()) if (this.matches(table, row, where)) out.push({ ...this.apply(table, row, clean) });
    return out;
  }

  remove(table: string, id: string, ifUnmodifiedSince?: string): void {
    const map = this.table(table);
    MemTables.checkId(id);
    const row = map.get(id.toLowerCase());
    if (!row) throw new RowStoreError(404, 'row_not_found', 'Row with the requested ID could not be found.');
    if (ifUnmodifiedSince !== undefined && Date.parse(row.$updatedAt) > Date.parse(ifUnmodifiedSince)) {
      throw new RowStoreError(409, 'row_update_conflict', 'Remote row is newer than local.');
    }
    map.delete(id.toLowerCase());
    const list = this.rows[table] ?? [];
    const i = list.indexOf(row);
    if (i >= 0) list.splice(i, 1);
  }

  // ---------------------------------------------------------------- query

  private checkColumn(table: string, col: string): void {
    if (this.specs[table] && !this.typeOf(table, col)) throw new RowStoreError(400, 'general_query_invalid', `Invalid query: Attribute not found in schema: ${col}`);
  }

  private static norm(type: ColumnType | null, v: unknown): unknown {
    if (v === null || v === undefined) return null;
    if (type === 'datetime') return Date.parse(String(v));
    if (typeof v === 'string') return v.toLowerCase();
    return v;
  }

  private static cmp(a: unknown, b: unknown): number {
    if (a === b) return 0;
    if (a === null) return -1;
    if (b === null) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }

  private matches(table: string, row: StoredRow, where: Filter[] = []): boolean {
    for (const f of where) {
      this.checkColumn(table, f.col);
      const type = this.typeOf(table, f.col);
      const v = MemTables.norm(type, row[f.col]);
      const vals = (f.values ?? []).map((x) => MemTables.norm(type, x));
      switch (f.op) {
        case 'equal':
          if (!vals.some((x) => MemTables.cmp(v, x) === 0 && v !== null)) return false;
          break;
        case 'notEqual':
          if (vals.some((x) => MemTables.cmp(v, x) === 0)) return false;
          break;
        case 'lessThan':
          if (v === null || MemTables.cmp(v, vals[0]) >= 0) return false;
          break;
        case 'lessThanEqual':
          if (v === null || MemTables.cmp(v, vals[0]) > 0) return false;
          break;
        case 'greaterThan':
          if (v === null || MemTables.cmp(v, vals[0]) <= 0) return false;
          break;
        case 'greaterThanEqual':
          if (v === null || MemTables.cmp(v, vals[0]) < 0) return false;
          break;
        case 'isNull':
          if (v !== null) return false;
          break;
        case 'isNotNull':
          if (v === null) return false;
          break;
      }
    }
    return true;
  }

  private comparator(table: string, order: Array<[string, 'asc' | 'desc']>): (a: StoredRow, b: StoredRow) => number {
    for (const [col] of order) this.checkColumn(table, col);
    const dir = order[0]?.[1] ?? 'asc';
    const all: Array<[string, 'asc' | 'desc']> = [...order, ['$sequence', dir]];
    return (a, b) => {
      for (const [col, d] of all) {
        const type = this.typeOf(table, col);
        const c = MemTables.cmp(MemTables.norm(type, a[col]), MemTables.norm(type, b[col]));
        if (c) return d === 'asc' ? c : -c;
      }
      return 0;
    };
  }

  list(table: string, q: Partial<RowQuery> = {}, opts: { total?: boolean } = {}): { total: number; rows: StoredRow[] } {
    const map = this.table(table);
    for (const f of q.where ?? []) this.checkColumn(table, f.col);
    const cmp = this.comparator(table, q.order ?? []);
    let rows = [...map.values()].filter((r) => this.matches(table, r, q.where));
    rows.sort(cmp);
    const total = opts.total === false ? 0 : Math.min(rows.length, 5000);
    if (q.cursorAfter !== undefined) {
      const cursor = map.get(String(q.cursorAfter).toLowerCase());
      if (!cursor) throw new RowStoreError(400, 'general_cursor_not_found', 'Cursor not found.');
      rows = rows.filter((r) => cmp(r, cursor) > 0);
    }
    const limit = q.limit ?? 25;
    rows = rows.slice(0, limit);
    const select = q.select?.length ? new Set(['$id', ...q.select]) : null;
    if (select) for (const col of select) this.checkColumn(table, col);
    return { total, rows: rows.map((r) => (select ? Object.fromEntries(Object.entries(r).filter(([k]) => select.has(k))) as StoredRow : { ...r })) };
  }

  // ---------------------------------------------------------------- schema endpoints

  private tick(key: string): Status {
    const s = this.states.get(key);
    if (!s) return 'available';
    if (s.status === 'processing' && --s.polls <= 0) s.status = this.failColumns.has(key) ? 'failed' : 'available';
    return s.status;
  }

  /** Appwrite table response (columns and indexes, with their statuses) */
  describe(table: string): Record<string, unknown> | null {
    const spec = this.specs[table];
    if (!spec) return null;
    return {
      $id: spec.id,
      name: spec.name,
      columns: spec.columns.map((c) => ({ key: c.key, type: TYPE_NAME[c.type], status: this.tick(`${table}.${c.key}`), required: false, ...(c.type === 'varchar' ? { size: c.size } : {}) })),
      indexes: spec.indexes.map((i) => ({ key: i.key, type: 'key', status: this.tick(`${table}#${i.key}`), columns: i.columns, lengths: i.lengths ?? [] })),
    };
  }

  /**
   * Counterpart of the Appwrite schema endpoints (GET table, POST table/column/index). The file store and
   * the fake Appwrite run the same `ensureSchema` code through these endpoints.
   */
  async schemaCall(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const b = (body ?? {}) as Record<string, unknown>;
    const m = /^\/tablesdb\/[^/]+\/tables(?:\/([^/]+)(?:\/(columns|indexes)(?:\/([^/]+))?)?)?$/.exec(path.split('?')[0]!);
    if (!m) return { status: 404, json: { type: 'general_route_not_found', message: 'Route not found' } };
    const [, tableId, sub, kind] = m;
    const conflict = (type: string) => ({ status: 409, json: { type, message: `${type}` } });
    if (!tableId && method === 'POST') {
      const id = String(b.tableId ?? '');
      if (this.specs[id]) return conflict('table_already_exists');
      this.specs[id] = { id, name: String(b.name ?? id), columns: [], indexes: [] };
      this.table(id);
      return { status: 201, json: { $id: id } };
    }
    const spec = tableId ? this.specs[decodeURIComponent(tableId)] : undefined;
    if (!spec) return { status: 404, json: { type: 'table_not_found', message: `Table with the requested ID could not be found.` } };
    if (!sub && method === 'GET') return { status: 200, json: this.describe(spec.id)! };
    if (sub === 'columns' && method === 'POST' && kind) {
      const type = TYPE_FROM[kind];
      const key = String(b.key ?? '');
      if (!type || !key) return { status: 400, json: { type: 'general_argument_invalid', message: 'Invalid column' } };
      if (spec.columns.some((c) => c.key === key)) return conflict('column_already_exists');
      spec.columns.push({ key, type, ...(type === 'varchar' ? { size: Number(b.size) } : {}) });
      const delay = this.opts.columnDelay ?? 0;
      if (delay > 0 || this.failColumns.has(`${spec.id}.${key}`)) this.states.set(`${spec.id}.${key}`, { status: 'processing', polls: Math.max(1, delay) });
      for (const row of this.rows[spec.id] ?? []) row[key] ??= null;
      return { status: 202, json: { key, type: TYPE_NAME[type], status: delay > 0 ? 'processing' : 'available' } };
    }
    if (sub === 'indexes' && method === 'POST') {
      const key = String(b.key ?? '');
      if (spec.indexes.some((i) => i.key === key)) return conflict('index_already_exists');
      const idx: IndexSpec = { key, columns: (b.columns as string[]) ?? [], ...(Array.isArray(b.lengths) && b.lengths.length ? { lengths: b.lengths as number[] } : {}) };
      spec.indexes.push(idx);
      const delay = this.opts.columnDelay ?? 0;
      if (delay > 0) this.states.set(`${spec.id}#${key}`, { status: 'processing', polls: delay });
      return { status: 202, json: { key, status: delay > 0 ? 'processing' : 'available' } };
    }
    return { status: 404, json: { type: 'general_route_not_found', message: 'Route not found' } };
  }
}
