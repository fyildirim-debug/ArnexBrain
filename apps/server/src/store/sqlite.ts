import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { RowConflict, RowStoreError, assertId, type Filter, type RowQuery, type RowStore, type SchemaReport, type StoredRow } from './rows.js';
import { MEDIUMTEXT_BYTES, MEMORIES_TABLE, TEXT_BYTES, type ColumnSpec, type ColumnType, type TableSpec } from './schema.js';
import type { AuditEntry, KnowledgeRow, MemoryRow, OAuthClient, OAuthCode, OAuthToken, SecretRow, SkillDef, Store, VaultRow } from './types.js';

/**
 * The store: one SQLite database file (WAL), through Node's built-in `node:sqlite`. Nothing else has to
 * run next to the server and no native module is installed.
 *
 * Two groups of tables live in it:
 *  - the fixed tables of the Store interface (memories, knowledge, vault, skill definitions, secrets,
 *    OAuth clients/codes/tokens, audit), created at `init`;
 *  - the storage v3 tables (episodes, fact_versions, aliases, edges, summaries, jobs, model_ledger),
 *    created from their specs by `rows.ensureSchema` and reached through the generic RowStore.
 *
 * Every call is one synchronous statement or one transaction, so within a process calls never
 * interleave; across processes (the restore command) SQLite's own locking applies.
 */

type Value = null | number | bigint | string;
type Sqlite = typeof import('node:sqlite');

/**
 * `node:sqlite` is loaded through `require`: bundlers and test runners do not all know this built-in yet.
 * Node 22 prints an "experimental feature" warning the first time it is loaded; only that line is dropped.
 */
function loadSqlite(): Sqlite {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (/SQLite is an experimental feature/.test(typeof warning === 'string' ? warning : warning?.message ?? '')) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return createRequire(import.meta.url)('node:sqlite') as Sqlite;
  } finally {
    process.emitWarning = emit;
  }
}

const sqlite = loadSqlite();

/** Longest `source` kept on memories and knowledge documents */
const SOURCE_MAX = 16;
/** Longest encrypted secret value; a larger one is a bug in the caller, not something to store */
export const SECRET_VALUE_MAX = 16384;
const AUDIT_KEEP = 2000;

/** Row timestamps: ISO with milliseconds and a `+00:00` offset; fixed width, so text order is time order */
export const rowDate = (ms: number): string => new Date(ms).toISOString().replace('Z', '+00:00');

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// ------------------------------------------------------------------ fixed tables

type Kind = 'text' | 'int' | 'bool' | 'json';
/** [kind, value read back when the column is NULL] */
type Col = [Kind, unknown?];

interface Shape<T> {
  table: string;
  key: Array<keyof T & string>;
  cols: { [K in keyof T & string]-?: Col };
}

const MEMORY: Shape<Omit<MemoryRow, 'versionId' | 'contentHash' | 'stamp'>> = {
  table: 'memories',
  key: ['id'],
  cols: {
    id: ['text'], key: ['text', ''], text: ['text', ''], category: ['text', 'fact'], project: ['text'], tags: ['text', '[]'], pinned: ['bool'],
    source: ['text', 'mcp'], revision: ['int', 1], createdAt: ['text', ''], updatedAt: ['text', ''],
  },
};
const KNOWLEDGE: Shape<KnowledgeRow> = {
  table: 'knowledge',
  key: ['slug'],
  cols: {
    slug: ['text'], title: ['text', ''], kind: ['text', 'note'], description: ['text', ''], body: ['text', ''], files: ['text', '[]'], tags: ['text', '[]'],
    project: ['text'], enabled: ['bool', true], toInstructions: ['bool'], toFile: ['bool'], version: ['int', 1], checksum: ['text', ''], source: ['text', 'panel'],
    createdAt: ['text', ''], updatedAt: ['text', ''],
  },
};
const VAULT: Shape<VaultRow> = {
  table: 'vault',
  key: ['id'],
  cols: {
    id: ['text'], type: ['text', ''], title: ['text', ''], tags: ['text', '[]'], project: ['text'], category: ['text'], url: ['text'], favorite: ['bool'],
    expiresAt: ['text'], createdAt: ['text', ''], updatedAt: ['text', ''], lastRevealedAt: ['text'], secret: ['text', ''],
  },
};
const SKILL_DEF: Shape<SkillDef> = {
  table: 'skill_defs',
  key: ['name'],
  cols: { name: ['text'], manifest: ['json', {}], enabled: ['bool', true], createdAt: ['text', ''], updatedAt: ['text', ''] },
};
const SECRET: Shape<SecretRow> = {
  table: 'secrets',
  key: ['skill', 'key'],
  cols: { skill: ['text'], key: ['text'], value: ['text', ''], updatedAt: ['text', ''] },
};
const CLIENT: Shape<OAuthClient> = {
  table: 'oauth_clients',
  key: ['clientId'],
  cols: {
    clientId: ['text'], clientSecretHash: ['text'], name: ['text', ''], redirectUris: ['json', []], tokenEndpointAuthMethod: ['text', 'none'],
    grantTypes: ['json', ['authorization_code', 'refresh_token']], createdAt: ['text', ''], metadata: ['json', {}],
  },
};
const CODE: Shape<OAuthCode> = {
  table: 'oauth_codes',
  key: ['codeHash'],
  cols: {
    codeHash: ['text'], clientId: ['text', ''], userId: ['text', ''], userEmail: ['text', ''], redirectUri: ['text', ''], codeChallenge: ['text', ''],
    codeChallengeMethod: ['text', ''], scope: ['text', ''], resource: ['text'], expiresAt: ['text', ''],
  },
};
const TOKEN: Shape<OAuthToken> = {
  table: 'oauth_tokens',
  key: ['tokenHash'],
  cols: {
    tokenHash: ['text'], kind: ['text', 'access'], clientId: ['text', ''], userId: ['text', ''], userEmail: ['text', ''], scope: ['text', ''], resource: ['text'],
    family: ['text', ''], createdAt: ['text', ''], expiresAt: ['text', ''], revokedAt: ['text'], lastUsedAt: ['text'],
  },
};
const AUDIT: Shape<Required<AuditEntry>> = {
  table: 'audit',
  key: ['id'],
  cols: {
    id: ['text'], ts: ['text', ''], skill: ['text', ''], tool: ['text', ''], clientId: ['text', ''], userId: ['text', ''], ok: ['bool'], ms: ['int', 0],
    argsPreview: ['text', ''], resultPreview: ['text', ''],
  },
};

const SHAPES: Array<Shape<never>> = [MEMORY, KNOWLEDGE, VAULT, SKILL_DEF, SECRET, CLIENT, CODE, TOKEN, AUDIT] as unknown as Array<Shape<never>>;
/** Extra columns of `memories`: the storage v3 head pointer and the stamp used for conditional writes */
const MEMORY_EXTRA = ['versionId', 'contentHash', 'hasHead', 'stamp'] as const;
/** Tables that hold other things than a v3 spec; a spec may never take one of these names */
const RESERVED = new Set([...SHAPES.map((s) => (s as Shape<unknown>).table).filter((t) => t !== MEMORIES_TABLE), 'meta', 'meta_tables']);

function encode(kind: Kind, v: unknown): Value {
  if (v === undefined || v === null) return kind === 'json' ? 'null' : null;
  switch (kind) {
    case 'bool':
      return v === true ? 1 : 0;
    case 'int':
      return Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : null;
    case 'json':
      return JSON.stringify(v);
    default:
      return typeof v === 'string' ? v : String(v);
  }
}

function decode([kind, fallback]: Col, v: unknown): unknown {
  if (v === null || v === undefined) return fallback !== undefined ? structuredClone(fallback) : kind === 'bool' ? false : null;
  if (kind === 'bool') return v === 1 || v === 1n;
  if (kind === 'int') return Number(v);
  if (kind === 'json') {
    try {
      const parsed = JSON.parse(String(v)) as unknown;
      return parsed === null && fallback !== undefined ? structuredClone(fallback) : parsed;
    } catch {
      return fallback !== undefined ? structuredClone(fallback) : null;
    }
  }
  return v;
}

// ------------------------------------------------------------------ v3 tables

const INTERNAL: Record<string, ColumnType> = { $id: 'varchar', $sequence: 'integer', $createdAt: 'datetime', $updatedAt: 'datetime' };
const SQL_TYPE: Record<ColumnType, string> = {
  varchar: 'TEXT COLLATE NOCASE', text: 'TEXT COLLATE NOCASE', mediumtext: 'TEXT COLLATE NOCASE', integer: 'INTEGER', float: 'REAL', boolean: 'INTEGER', datetime: 'TEXT',
};
const AFFINITY: Record<ColumnType, string> = { varchar: 'TEXT', text: 'TEXT', mediumtext: 'TEXT', integer: 'INTEGER', float: 'REAL', boolean: 'INTEGER', datetime: 'TEXT' };

const tableMissing = (table: string) => new RowStoreError(404, 'table_not_found', `Table with the requested ID '${table}' could not be found.`);
const badRow = (message: string) => new RowStoreError(400, 'row_invalid_structure', `Invalid row structure: ${message}`);

/**
 * Generic row store over SQLite. Rules the callers rely on:
 *  - ids are unique case-insensitively; `$sequence` increases per table and is never reused;
 *  - `$createdAt`/`$updatedAt` come from a monotonic millisecond clock; `$updatedAt` advances only when
 *    a value really changes, and is the stamp for conditional update and delete;
 *  - text compares case-insensitively; `equal` never matches NULL, `notEqual` does;
 *  - an unknown column, a varchar longer than its size or a value of the wrong type is refused (400).
 */
class SqliteRowStore implements RowStore {
  private readonly specs = new Map<string, TableSpec>();

  constructor(private readonly owner: SqliteStore) {}

  /** @internal specs written by an earlier run */
  load(): void {
    this.specs.clear();
    for (const r of this.owner.all('SELECT name, spec FROM meta_tables')) {
      try {
        this.specs.set(String(r.name), JSON.parse(String(r.spec)) as TableSpec);
      } catch {
        // an unreadable spec is rebuilt by the next ensureSchema
      }
    }
  }

  private spec(table: string): TableSpec {
    const s = table === MEMORIES_TABLE ? undefined : this.specs.get(table);
    if (!s) throw tableMissing(table);
    return s;
  }

  private typeOf(spec: TableSpec, col: string): ColumnType | null {
    return INTERNAL[col] ?? spec.columns.find((c) => c.key === col)?.type ?? null;
  }

  private checkColumn(spec: TableSpec, col: string): ColumnType {
    const type = this.typeOf(spec, col);
    if (!type) throw new RowStoreError(400, 'general_query_invalid', `Invalid query: Attribute not found in schema: ${col}`);
    return type;
  }

  async ensureSchema(tables: TableSpec[], extra: Array<{ table: string; columns: ColumnSpec[] }> = []): Promise<SchemaReport> {
    return this.ensure(tables, extra);
  }

  /** @internal */
  ensure(tables: TableSpec[], extra: Array<{ table: string; columns: ColumnSpec[] }> = []): SchemaReport {
    const started = Date.now();
    const report: SchemaReport = { ok: true, ms: 0, tables: { created: 0, existing: 0 }, columns: { created: 0, existing: 0 }, indexes: { created: 0, existing: 0 }, memories: 0, drift: [], sizes: {} };
    try {
      this.owner.tx(() => {
        for (const want of tables) {
          for (const name of [want.id, ...want.columns.map((c) => c.key), ...want.indexes.map((i) => i.key)]) {
            if (!NAME_RE.test(name)) throw new Error(`Invalid name in the schema: ${name}`);
          }
          if (RESERVED.has(want.id) || want.id === MEMORIES_TABLE) throw new Error(`Table name is reserved: ${want.id}`);
          const have = new Map(this.owner.all(`PRAGMA table_info(${ident(want.id)})`).map((c) => [String(c.name), String(c.type ?? '')]));
          if (!have.size) {
            this.owner.run(`CREATE TABLE ${ident(want.id)} ("$sequence" INTEGER PRIMARY KEY AUTOINCREMENT, "$id" TEXT NOT NULL UNIQUE COLLATE NOCASE, "$createdAt" TEXT NOT NULL, "$updatedAt" TEXT NOT NULL)`);
            report.tables.created++;
          } else report.tables.existing++;
          for (const c of want.columns) {
            const actual = have.get(c.key);
            if (actual === undefined) {
              this.owner.run(`ALTER TABLE ${ident(want.id)} ADD COLUMN ${ident(c.key)} ${SQL_TYPE[c.type]}`);
              report.columns.created++;
              continue;
            }
            report.columns.existing++;
            if (actual.split(' ')[0]!.toUpperCase() !== AFFINITY[c.type]) {
              report.drift.push({ table: want.id, column: c.key, kind: 'type', expected: c.type, actual, blocking: true });
              report.ok = false;
            }
          }
          const indexes = new Set(this.owner.all(`PRAGMA index_list(${ident(want.id)})`).map((i) => String(i.name)));
          for (const idx of want.indexes) {
            const name = `${want.id}__${idx.key}`;
            if (indexes.has(name)) {
              report.indexes.existing++;
              continue;
            }
            this.owner.run(`CREATE INDEX ${ident(name)} ON ${ident(want.id)} (${idx.columns.map(ident).join(', ')})`);
            report.indexes.created++;
          }
          // Columns of an earlier spec that the new one no longer lists stay readable and writable
          const old = this.specs.get(want.id);
          const kept = (old?.columns ?? []).filter((c) => !want.columns.some((w) => w.key === c.key));
          const spec: TableSpec = { id: want.id, name: want.name, columns: [...want.columns, ...kept], indexes: want.indexes };
          this.specs.set(want.id, spec);
          this.owner.run('INSERT INTO meta_tables (name, spec) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET spec = excluded.spec', want.id, JSON.stringify(spec));
        }
        for (const e of extra) {
          if (e.table !== MEMORIES_TABLE) {
            report.drift.push({ table: e.table, column: '*', kind: 'missing-table', expected: 'table', actual: 'missing', blocking: true });
            report.ok = false;
            continue;
          }
          // The head columns are part of the memories table from the start; the first setup only records them
          const known = new Set(JSON.parse(String(this.owner.get('SELECT spec FROM meta_tables WHERE name = ?', MEMORIES_TABLE)?.spec ?? '[]')) as string[]);
          const fresh = e.columns.map((c) => c.key).filter((k) => !known.has(k));
          report.memories += fresh.length;
          if (fresh.length) {
            this.owner.run('INSERT INTO meta_tables (name, spec) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET spec = excluded.spec', MEMORIES_TABLE, JSON.stringify([...known, ...fresh]));
          }
        }
      });
    } catch (err) {
      this.load();
      report.ok = false;
      report.error = (err as Error)?.message ?? String(err);
    }
    report.ms = Date.now() - started;
    return report;
  }

  /** Checks the values against the spec and turns them into what is stored */
  private clean(spec: TableSpec, data: Record<string, unknown>): Record<string, Value> {
    const out: Record<string, Value> = {};
    for (const [k, raw] of Object.entries(data)) {
      if (raw === undefined) continue;
      if (k.startsWith('$')) throw badRow(`Attribute "${k}" is not allowed`);
      const c = spec.columns.find((x) => x.key === k);
      if (!c) throw badRow(`Unknown attribute: "${k}"`);
      if (raw === null) {
        out[k] = null;
        continue;
      }
      const bad = (why: string) => badRow(`Attribute "${k}" has invalid ${why}`);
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
          out[k] = raw ? 1 : 0;
          break;
        case 'datetime': {
          const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
          if (!Number.isFinite(ms)) throw bad('format. Value must be valid date');
          out[k] = rowDate(ms);
          break;
        }
      }
    }
    return out;
  }

  /** A row as callers see it: booleans back from 0/1, a plain object */
  private out(spec: TableSpec, row: Record<string, unknown>): StoredRow {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      const type = this.typeOf(spec, k);
      o[k] = v === null ? null : type === 'boolean' ? v === 1 || v === 1n : typeof v === 'bigint' ? Number(v) : v;
    }
    return o as StoredRow;
  }

  private read(spec: TableSpec, id: string): StoredRow | null {
    const row = this.owner.get(`SELECT * FROM ${ident(spec.id)} WHERE "$id" = ?`, id);
    return row ? this.out(spec, row) : null;
  }

  private insert(spec: TableSpec, id: string, data: Record<string, Value>): void {
    const at = this.owner.now();
    const cols = Object.keys(data);
    this.owner.run(
      `INSERT INTO ${ident(spec.id)} ("$id", "$createdAt", "$updatedAt"${cols.map((c) => `, ${ident(c)}`).join('')}) VALUES (?, ?, ?${', ?'.repeat(cols.length)})`,
      id, at, at, ...cols.map((c) => data[c]!),
    );
  }

  /** Writes only the values that differ; `$updatedAt` moves only then */
  private apply(spec: TableSpec, row: StoredRow, data: Record<string, Value>): void {
    const changed = Object.entries(data).filter(([k, v]) => {
      const cur = row[k];
      const stored = cur === true ? 1 : cur === false ? 0 : (cur ?? null);
      return stored !== v;
    });
    if (!changed.length) return;
    this.owner.run(
      `UPDATE ${ident(spec.id)} SET ${changed.map(([k]) => `${ident(k)} = ?`).join(', ')}, "$updatedAt" = ? WHERE "$sequence" = ?`,
      ...changed.map(([, v]) => v), this.owner.now(), row.$sequence,
    );
  }

  private static newer(row: StoredRow, since: string | undefined): boolean {
    return since !== undefined && Date.parse(row.$updatedAt) > Date.parse(since);
  }

  async get(table: string, id: string, select?: string[]): Promise<StoredRow | null> {
    assertId(id);
    const spec = table === MEMORIES_TABLE ? undefined : this.specs.get(table);
    if (!spec) return null;
    const row = this.read(spec, id);
    if (!row || !select?.length) return row;
    const keep = new Set(['$id', '$sequence', '$createdAt', '$updatedAt', ...select]);
    return Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k))) as StoredRow;
  }

  async create(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    assertId(id);
    const spec = this.spec(table);
    const clean = this.clean(spec, data);
    return this.owner.tx(() => {
      if (this.read(spec, id)) throw new RowConflict('exists', table, id);
      this.insert(spec, id, clean);
      return this.read(spec, id)!;
    });
  }

  async createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<void> {
    if (!rows.length) return;
    for (const r of rows) assertId(r.$id);
    if (rows.length > 100) throw new RowStoreError(400, 'general_argument_invalid', 'createMany takes at most 100 rows');
    const spec = this.spec(table);
    const cleaned = rows.map(({ $id, ...data }) => ({ id: $id, data: this.clean(spec, data) }));
    this.owner.tx(() => {
      const seen = new Set<string>();
      for (const r of cleaned) {
        if (seen.has(r.id) || this.read(spec, r.id)) throw new RowConflict('exists', table, rows[0]!.$id);
        seen.add(r.id);
      }
      for (const r of cleaned) this.insert(spec, r.id, r.data);
    });
  }

  async upsert(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    assertId(id);
    const spec = this.spec(table);
    const clean = this.clean(spec, data);
    return this.owner.tx(() => {
      const row = this.read(spec, id);
      if (row) this.apply(spec, row, clean);
      else this.insert(spec, id, clean);
      return this.read(spec, id)!;
    });
  }

  async update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): Promise<StoredRow> {
    assertId(id);
    const spec = this.spec(table);
    return this.owner.tx(() => {
      const row = this.read(spec, id);
      if (!row) throw new RowConflict('missing', table, id);
      const clean = this.clean(spec, data);
      if (SqliteRowStore.newer(row, ifUnmodifiedSince)) throw new RowConflict('modified', table, id);
      this.apply(spec, row, clean);
      return this.read(spec, id)!;
    });
  }

  async updateMany(table: string, ids: string[], data: Record<string, unknown>): Promise<number> {
    if (!ids.length) return 0;
    if (ids.length > 100) throw new RowStoreError(400, 'general_argument_invalid', 'updateMany takes at most 100 ids');
    for (const id of ids) assertId(id);
    const spec = this.spec(table);
    const clean = this.clean(spec, data);
    return this.owner.tx(() => {
      let n = 0;
      for (const id of new Set(ids)) {
        const row = this.read(spec, id);
        if (!row) continue;
        this.apply(spec, row, clean);
        n++;
      }
      return n;
    });
  }

  async remove(table: string, id: string, ifUnmodifiedSince?: string): Promise<boolean> {
    assertId(id);
    const spec = this.spec(table);
    return this.owner.tx(() => {
      const row = this.read(spec, id);
      if (!row) return false;
      if (SqliteRowStore.newer(row, ifUnmodifiedSince)) throw new RowConflict('modified', table, id);
      this.owner.run(`DELETE FROM ${ident(table)} WHERE "$sequence" = ?`, row.$sequence);
      return true;
    });
  }

  /** @internal a row from a store.json file, with the id, sequence and stamps it already has */
  adopt(table: string, row: StoredRow): void {
    const spec = this.spec(table);
    const date = (v: unknown): string => {
      const ms = Date.parse(String(v ?? ''));
      return Number.isFinite(ms) ? rowDate(ms) : this.owner.now();
    };
    const cols: string[] = [];
    const args: Value[] = [];
    for (const c of spec.columns) {
      const v = row[c.key];
      if (v === undefined || v === null) continue;
      cols.push(c.key);
      args.push(c.type === 'boolean' ? (v === true ? 1 : 0) : c.type === 'datetime' ? date(v) : c.type === 'integer' || c.type === 'float' ? Number(v) : String(v));
    }
    this.owner.run(
      `INSERT INTO ${ident(table)} ("$sequence", "$id", "$createdAt", "$updatedAt"${cols.map((c) => `, ${ident(c)}`).join('')}) VALUES (?, ?, ?, ?${', ?'.repeat(cols.length)})`,
      Number(row.$sequence), String(row.$id), date(row.$createdAt), date(row.$updatedAt), ...args,
    );
  }

  /** A filter or cursor value in the form the column stores */
  private static norm(type: ColumnType, v: unknown): Value {
    if (v === null || v === undefined) return null;
    if (type === 'datetime') {
      const ms = Date.parse(String(v));
      return Number.isFinite(ms) ? rowDate(ms) : String(v);
    }
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') return v;
    return String(v);
  }

  private where(spec: TableSpec, filters: Filter[] = []): { sql: string[]; args: Value[] } {
    const sql: string[] = [];
    const args: Value[] = [];
    for (const f of filters) {
      const type = this.checkColumn(spec, f.col);
      const col = ident(f.col);
      const vals = (f.values ?? []).map((x) => SqliteRowStore.norm(type, x));
      const first = vals[0] ?? null;
      const compare = (op: string, whenNull: string) => {
        if (first === null) sql.push(whenNull);
        else {
          sql.push(`${col} ${op} ?`);
          args.push(first);
        }
      };
      switch (f.op) {
        case 'equal': {
          const real = vals.filter((x) => x !== null);
          if (!real.length) sql.push('0');
          else {
            sql.push(`${col} IN (${real.map(() => '?').join(', ')})`);
            args.push(...real);
          }
          break;
        }
        case 'notEqual':
          for (const x of vals) {
            if (x === null) sql.push(`${col} IS NOT NULL`);
            else {
              sql.push(`(${col} IS NULL OR ${col} <> ?)`);
              args.push(x);
            }
          }
          break;
        case 'lessThan':
          compare('<', '0');
          break;
        case 'lessThanEqual':
          compare('<=', '0');
          break;
        case 'greaterThan':
          compare('>', `${col} IS NOT NULL`);
          break;
        case 'greaterThanEqual':
          compare('>=', `${col} IS NOT NULL`);
          break;
        case 'isNull':
          sql.push(`${col} IS NULL`);
          break;
        case 'isNotNull':
          sql.push(`${col} IS NOT NULL`);
          break;
      }
    }
    return { sql, args };
  }

  /** NULL sorts first ascending and last descending; ties are broken by `$sequence` in the first direction */
  private order(spec: TableSpec, order: Array<[string, 'asc' | 'desc']> = []): Array<[string, 'asc' | 'desc']> {
    for (const [col] of order) this.checkColumn(spec, col);
    return [...order.filter(([col]) => col !== '$sequence'), ['$sequence', order.find(([col]) => col === '$sequence')?.[1] ?? order[0]?.[1] ?? 'asc']];
  }

  /** "comes after the cursor row" for a multi-column order */
  private after(spec: TableSpec, order: Array<[string, 'asc' | 'desc']>, cursor: StoredRow): { sql: string; args: Value[] } {
    const args: Value[] = [];
    const alternatives: string[] = [];
    for (let i = 0; i < order.length; i++) {
      const parts: string[] = [];
      for (let j = 0; j < i; j++) {
        const col = order[j]![0];
        parts.push(`${ident(col)} IS ?`);
        args.push(SqliteRowStore.norm(this.checkColumn(spec, col), cursor[col]));
      }
      const [col, dir] = order[i]!;
      const v = SqliteRowStore.norm(this.checkColumn(spec, col), cursor[col]);
      if (dir === 'asc') {
        if (v === null) parts.push(`${ident(col)} IS NOT NULL`);
        else {
          parts.push(`${ident(col)} > ?`);
          args.push(v);
        }
      } else if (v === null) parts.push('0');
      else {
        parts.push(`(${ident(col)} < ? OR ${ident(col)} IS NULL)`);
        args.push(v);
      }
      alternatives.push(`(${parts.join(' AND ')})`);
    }
    return { sql: `(${alternatives.join(' OR ')})`, args };
  }

  async list(table: string, q: RowQuery): Promise<StoredRow[]> {
    const spec = this.spec(table);
    const { sql, args } = this.where(spec, q.where);
    const order = this.order(spec, q.order);
    if (q.cursorAfter !== undefined) {
      const cursor = this.read(spec, String(q.cursorAfter));
      if (!cursor) throw new RowStoreError(400, 'general_cursor_not_found', 'Cursor not found.');
      const after = this.after(spec, order, cursor);
      sql.push(after.sql);
      args.push(...after.args);
    }
    let columns = '*';
    if (q.select?.length) {
      for (const col of q.select) this.checkColumn(spec, col);
      columns = [...new Set(['$id', '$sequence', '$createdAt', '$updatedAt', ...q.select])].map(ident).join(', ');
    }
    const limit = Math.max(0, Math.trunc(q.limit ?? 25));
    const rows = this.owner.all(
      `SELECT ${columns} FROM ${ident(table)}${sql.length ? ` WHERE ${sql.join(' AND ')}` : ''} ORDER BY ${order.map(([col, dir]) => `${ident(col)} ${dir === 'asc' ? 'ASC' : 'DESC'}`).join(', ')} LIMIT ?`,
      ...args, limit,
    );
    return rows.map((r) => this.out(spec, r));
  }

  async count(table: string, where: Filter[]): Promise<number> {
    const spec = this.spec(table);
    const { sql, args } = this.where(spec, where);
    const row = this.owner.get(`SELECT count(*) AS n FROM (SELECT 1 FROM ${ident(table)}${sql.length ? ` WHERE ${sql.join(' AND ')}` : ''} LIMIT 5000)`, ...args);
    return Number(row?.n ?? 0);
  }

  async scan(table: string, q: Omit<RowQuery, 'cursorAfter' | 'order'>, onPage: (rows: StoredRow[]) => Promise<void> | void): Promise<void> {
    const spec = this.spec(table);
    const limit = Math.max(1, Math.min(q.limit || 100, 100));
    const { sql, args } = this.where(spec, q.where);
    let columns = '*';
    if (q.select?.length) {
      for (const col of q.select) this.checkColumn(spec, col);
      columns = [...new Set(['$id', '$sequence', '$createdAt', '$updatedAt', ...q.select])].map(ident).join(', ');
    }
    let last = 0;
    for (;;) {
      const rows = this.owner
        .all(`SELECT ${columns} FROM ${ident(table)} WHERE ${[...sql, '"$sequence" > ?'].join(' AND ')} ORDER BY "$sequence" ASC LIMIT ?`, ...args, last, limit)
        .map((r) => this.out(spec, r));
      if (rows.length) await onPage(rows);
      if (rows.length < limit) return;
      last = rows[rows.length - 1]!.$sequence;
    }
  }
}

// ------------------------------------------------------------------ the store

/** Contents of the `store.json` file that versions up to 0.1 kept everything in */
export interface LegacyStore {
  secrets?: SecretRow[];
  clients?: OAuthClient[];
  codes?: OAuthCode[];
  tokens?: OAuthToken[];
  audit?: AuditEntry[];
  skillDefs?: SkillDef[];
  vault?: VaultRow[];
  knowledge?: KnowledgeRow[];
  memories?: MemoryRow[];
  tables?: Record<string, StoredRow[]>;
  schema?: Record<string, TableSpec>;
  memoryHeads?: Record<string, { versionId: string | null; contentHash: string | null }>;
}

export class SqliteStore implements Store {
  private db!: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private last = 0;
  private depth = 0;
  private readonly rowStore = new SqliteRowStore(this);
  readonly rows: RowStore = this.rowStore;

  /** `file`: the database path, or `:memory:` for a store that lives as long as the object */
  constructor(private readonly file: string) {}

  async init(): Promise<void> {
    if (this.db) return;
    if (this.file !== ':memory:') {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Owner only: memory text is stored readable. SQLite gives its -wal and -shm files the same mode
      if (!fs.existsSync(this.file)) fs.closeSync(fs.openSync(this.file, 'a', 0o600));
    }
    this.db = new sqlite.DatabaseSync(this.file);
    this.db.exec('PRAGMA busy_timeout = 5000');
    // WAL with full sync: a commit that returned is on disk, and readers never block the writer
    if (this.file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = FULL');
    this.tx(() => {
      this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS meta_tables (name TEXT PRIMARY KEY, spec TEXT NOT NULL)');
      for (const shape of SHAPES as unknown as Array<Shape<Record<string, unknown>>>) {
        const cols = Object.entries(shape.cols).map(([name, [kind]]) => `${ident(name)} ${kind === 'int' || kind === 'bool' ? 'INTEGER' : 'TEXT'}${shape.table === MEMORIES_TABLE && name === 'id' ? ' COLLATE NOCASE' : ''}`);
        if (shape.table === MEMORIES_TABLE) cols.push('"versionId" TEXT', '"contentHash" TEXT', '"hasHead" INTEGER NOT NULL DEFAULT 0', '"stamp" TEXT');
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${ident(shape.table)} (${cols.join(', ')}, PRIMARY KEY (${shape.key.map(ident).join(', ')}))`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS oauth_tokens__family ON oauth_tokens ("family")');
      this.db.exec('CREATE INDEX IF NOT EXISTS oauth_tokens__client ON oauth_tokens ("clientId")');
    });
    this.rowStore.load();
    // The clock continues after the newest stamp already written, so stamps stay ordered across restarts
    const stamps = [this.get('SELECT max("stamp") AS m FROM memories')?.m];
    for (const r of this.all('SELECT name FROM meta_tables WHERE name <> ?', MEMORIES_TABLE)) {
      stamps.push(this.get(`SELECT max("$updatedAt") AS m FROM ${ident(String(r.name))}`)?.m);
    }
    for (const s of stamps) this.last = Math.max(this.last, Date.parse(String(s ?? '')) || 0);
  }

  /** Closes the database file; the object cannot be used afterwards */
  close(): void {
    this.statements.clear();
    this.db?.close();
  }

  // ---- @internal helpers shared with the row store ----

  private statement(sql: string): StatementSync {
    let st = this.statements.get(sql);
    if (!st) {
      if (this.statements.size > 400) this.statements.clear();
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }

  /** @internal */
  run(sql: string, ...args: Value[]): number {
    return Number(this.statement(sql).run(...args).changes);
  }

  /** @internal */
  get(sql: string, ...args: Value[]): Record<string, unknown> | undefined {
    return this.statement(sql).get(...args) as Record<string, unknown> | undefined;
  }

  /** @internal */
  all(sql: string, ...args: Value[]): Array<Record<string, unknown>> {
    return this.statement(sql).all(...args) as Array<Record<string, unknown>>;
  }

  /** @internal all or nothing; a nested call joins the transaction that is open */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth--;
    }
  }

  /** @internal monotonic millisecond clock: two writes in the same millisecond get different stamps */
  now(): string {
    const t = Math.max(Date.now(), this.last + 1);
    this.last = t;
    return rowDate(t);
  }

  private names<T>(shape: Shape<T>): string[] {
    return Object.keys(shape.cols);
  }

  private fromRow<T>(shape: Shape<T>, row: Record<string, unknown>): T {
    const out: Record<string, unknown> = {};
    for (const [name, col] of Object.entries(shape.cols) as Array<[string, Col]>) out[name] = decode(col, row[name]);
    return out as T;
  }

  private values<T>(shape: Shape<T>, obj: T): Value[] {
    return (Object.entries(shape.cols) as Array<[string, Col]>).map(([name, [kind]]) => encode(kind, (obj as Record<string, unknown>)[name]));
  }

  private put<T>(shape: Shape<T>, obj: T): void {
    const names = this.names(shape);
    const rest = names.filter((n) => !shape.key.includes(n as keyof T & string));
    this.run(
      `INSERT INTO ${ident(shape.table)} (${names.map(ident).join(', ')}) VALUES (${names.map(() => '?').join(', ')}) ON CONFLICT(${shape.key.map(ident).join(', ')}) DO UPDATE SET ${rest.map((n) => `${ident(n)} = excluded.${ident(n)}`).join(', ')}`,
      ...this.values(shape, obj),
    );
  }

  private list<T>(shape: Shape<T>, where = '', ...args: Value[]): T[] {
    return this.all(`SELECT * FROM ${ident(shape.table)}${where ? ` WHERE ${where}` : ''} ORDER BY rowid`, ...args).map((r) => this.fromRow(shape, r));
  }

  private one<T>(shape: Shape<T>, ...key: Value[]): T | null {
    const row = this.get(`SELECT * FROM ${ident(shape.table)} WHERE ${shape.key.map((k) => `${ident(k)} = ?`).join(' AND ')}`, ...key);
    return row ? this.fromRow(shape, row) : null;
  }

  private drop<T>(shape: Shape<T>, ...key: Value[]): number {
    return this.run(`DELETE FROM ${ident(shape.table)} WHERE ${shape.key.map((k) => `${ident(k)} = ?`).join(' AND ')}`, ...key);
  }

  // ---- import of the JSON store of 0.1 ----

  /** When and from which file this database took over a `store.json`, or null */
  imported(): { at: string; file: string } | null {
    const raw = this.get('SELECT value FROM meta WHERE key = ?', 'imported-json')?.value;
    return raw ? (JSON.parse(String(raw)) as { at: string; file: string }) : null;
  }

  /** True while nothing has been written to the fixed tables yet */
  empty(): boolean {
    return (SHAPES as unknown as Array<Shape<unknown>>).every((s) => !this.get(`SELECT 1 AS x FROM ${ident(s.table)} LIMIT 1`));
  }

  /**
   * Takes over everything a `store.json` holds, in one transaction: either all of it arrives or the
   * database stays as it was. Rows keep their ids, order, sequence numbers and stamps.
   */
  importLegacy(data: LegacyStore, file: string): Record<string, number> {
    const counts: Record<string, number> = {};
    const each = <T>(name: string, shape: Shape<T>, rows: T[] | undefined) => {
      for (const row of rows ?? []) this.put(shape, row);
      counts[name] = rows?.length ?? 0;
    };
    this.tx(() => {
      for (const row of data.memories ?? []) {
        this.put(MEMORY, row);
        const head = data.memoryHeads?.[row.id];
        this.run('UPDATE memories SET "stamp" = ?, "hasHead" = ?, "versionId" = ?, "contentHash" = ? WHERE "id" = ?', this.now(), head ? 1 : 0, head?.versionId ?? null, head?.contentHash ?? null, row.id);
      }
      counts.memories = data.memories?.length ?? 0;
      each('knowledge', KNOWLEDGE, data.knowledge);
      each('vault', VAULT, data.vault);
      each('skillDefs', SKILL_DEF, data.skillDefs);
      each('secrets', SECRET, data.secrets);
      each('clients', CLIENT, data.clients);
      each('codes', CODE, data.codes);
      each('tokens', TOKEN, data.tokens);
      // the file keeps the newest audit entry first; the table keeps insertion order
      each('audit', AUDIT, [...(data.audit ?? [])].reverse().map((e, i) => ({ ...e, id: e.id ?? `imported-${i}` }) as Required<AuditEntry>));
      const specs = Object.values(data.schema ?? {});
      const heads = specs.find((t) => t.id === MEMORIES_TABLE)?.columns.filter((c) => c.key === 'versionId' || c.key === 'contentHash') ?? [];
      const report = this.rowStore.ensure(specs.filter((t) => t.id !== MEMORIES_TABLE), heads.length ? [{ table: MEMORIES_TABLE, columns: heads }] : []);
      if (!report.ok) throw new Error(`tables could not be created (${report.error ?? 'schema drift'})`);
      for (const spec of specs) {
        if (spec.id === MEMORIES_TABLE) continue;
        const rows = data.tables?.[spec.id] ?? [];
        for (const row of rows) this.rowStore.adopt(spec.id, row);
        counts[`tables.${spec.id}`] = rows.length;
      }
      this.run('INSERT INTO meta (key, value) VALUES (?, ?)', 'imported-json', JSON.stringify({ at: new Date().toISOString(), file: path.basename(file), counts }));
    });
    return counts;
  }

  // ---- persistent memory ----

  private memoryFromRow(row: Record<string, unknown>, withStamp: boolean): MemoryRow {
    const out = this.fromRow(MEMORY, row) as MemoryRow;
    if (row.hasHead === 1) {
      out.versionId = (row.versionId as string | null) ?? null;
      out.contentHash = (row.contentHash as string | null) ?? null;
    }
    if (withStamp) out.stamp = String(row.stamp ?? '');
    return out;
  }

  /** A write that does not carry the head pointer keeps the one the row has */
  private writeMemory(row: MemoryRow): void {
    const { versionId, contentHash } = row;
    this.put(MEMORY, { ...row, source: String(row.source ?? '').slice(0, SOURCE_MAX) });
    const sets = ['"stamp" = ?'];
    const args: Value[] = [this.now()];
    if (versionId !== undefined || contentHash !== undefined) {
      sets.push('"hasHead" = 1');
      if (versionId !== undefined) {
        sets.push('"versionId" = ?');
        args.push(versionId);
      }
      if (contentHash !== undefined) {
        sets.push('"contentHash" = ?');
        args.push(contentHash);
      }
    }
    this.run(`UPDATE memories SET ${sets.join(', ')} WHERE "id" = ?`, ...args, row.id);
  }

  private memoryRow(id: string): Record<string, unknown> | undefined {
    return this.get('SELECT * FROM memories WHERE "id" = ?', id);
  }

  async listMemories(): Promise<MemoryRow[]> {
    return this.all('SELECT * FROM memories ORDER BY rowid').map((r) => this.memoryFromRow(r, false));
  }
  async getMemory(id: string): Promise<MemoryRow | null> {
    const row = this.memoryRow(id);
    return row ? this.memoryFromRow(row, true) : null;
  }
  async putMemory(row: MemoryRow): Promise<void> {
    this.tx(() => this.writeMemory(row));
  }
  async deleteMemory(id: string): Promise<void> {
    this.drop(MEMORY, id);
  }
  async createMemory(row: MemoryRow): Promise<void> {
    this.tx(() => {
      if (this.memoryRow(row.id)) throw new RowConflict('exists', MEMORIES_TABLE, row.id);
      this.writeMemory(row);
    });
  }
  async updateMemoryIf(row: MemoryRow, stamp: string): Promise<void> {
    this.tx(() => {
      const cur = this.memoryRow(row.id);
      if (!cur) throw new RowConflict('missing', MEMORIES_TABLE, row.id);
      if (Date.parse(String(cur.stamp)) > Date.parse(stamp)) throw new RowConflict('modified', MEMORIES_TABLE, row.id);
      this.writeMemory(row);
    });
  }
  async deleteMemoryIf(id: string, stamp: string): Promise<boolean> {
    return this.tx(() => {
      const cur = this.memoryRow(id);
      if (!cur) return false;
      if (Date.parse(String(cur.stamp)) > Date.parse(stamp)) throw new RowConflict('modified', MEMORIES_TABLE, id);
      this.drop(MEMORY, id);
      return true;
    });
  }

  // ---- knowledge documents ----

  async listKnowledge(): Promise<KnowledgeRow[]> {
    return this.list(KNOWLEDGE);
  }
  async getKnowledge(slug: string): Promise<KnowledgeRow | null> {
    return this.one(KNOWLEDGE, slug);
  }
  async putKnowledge(row: KnowledgeRow): Promise<void> {
    this.put(KNOWLEDGE, { ...row, source: String(row.source ?? '').slice(0, SOURCE_MAX) });
  }
  async deleteKnowledge(slug: string): Promise<void> {
    this.drop(KNOWLEDGE, slug);
  }

  // ---- vault ----

  async listVaultRows(): Promise<VaultRow[]> {
    return this.list(VAULT);
  }
  async getVaultRow(id: string): Promise<VaultRow | null> {
    return this.one(VAULT, id);
  }
  async putVaultRow(row: VaultRow): Promise<void> {
    this.put(VAULT, row);
  }
  async deleteVaultRow(id: string): Promise<void> {
    this.drop(VAULT, id);
  }
  async markVaultRevealed(id: string, at: string): Promise<void> {
    this.run('UPDATE vault SET "lastRevealedAt" = ? WHERE "id" = ?', at, id);
  }

  // ---- skill definitions and their secrets ----

  async listSkillDefs(): Promise<SkillDef[]> {
    return this.list(SKILL_DEF);
  }
  async getSkillDef(name: string): Promise<SkillDef | null> {
    return this.one(SKILL_DEF, name);
  }
  async putSkillDef(def: SkillDef): Promise<void> {
    this.put(SKILL_DEF, def);
  }
  async deleteSkillDef(name: string): Promise<void> {
    this.drop(SKILL_DEF, name);
  }

  async listSecrets(skill?: string): Promise<SecretRow[]> {
    return skill ? this.list(SECRET, '"skill" = ?', skill) : this.list(SECRET);
  }
  async getSecret(skill: string, key: string): Promise<SecretRow | null> {
    return this.one(SECRET, skill, key);
  }
  async putSecret(skill: string, key: string, value: string): Promise<void> {
    if (value.length > SECRET_VALUE_MAX) throw new Error(`secrets.value exceeds ${SECRET_VALUE_MAX} characters (${skill}/${key})`);
    this.put(SECRET, { skill, key, value, updatedAt: new Date().toISOString() });
  }
  async deleteSecret(skill: string, key: string): Promise<void> {
    this.drop(SECRET, skill, key);
  }

  // ---- OAuth ----

  async getClient(clientId: string): Promise<OAuthClient | null> {
    return this.one(CLIENT, clientId);
  }
  async putClient(client: OAuthClient): Promise<void> {
    this.put(CLIENT, client);
  }
  async listClients(): Promise<OAuthClient[]> {
    return this.list(CLIENT);
  }
  async deleteClient(clientId: string): Promise<void> {
    this.drop(CLIENT, clientId);
  }

  async putCode(code: OAuthCode): Promise<void> {
    this.put(CODE, code);
  }
  async takeCode(codeHash: string): Promise<OAuthCode | null> {
    return this.tx(() => {
      const code = this.one(CODE, codeHash);
      if (code) this.drop(CODE, codeHash);
      return code;
    });
  }

  async putToken(token: OAuthToken): Promise<void> {
    this.put(TOKEN, token);
  }
  async getToken(tokenHash: string): Promise<OAuthToken | null> {
    return this.one(TOKEN, tokenHash);
  }
  async touchToken(tokenHash: string): Promise<void> {
    this.run('UPDATE oauth_tokens SET "lastUsedAt" = ? WHERE "tokenHash" = ?', new Date().toISOString(), tokenHash);
  }
  async consumeToken(tokenHash: string): Promise<OAuthToken | null> {
    // One statement decides: of two concurrent calls only one changes the row
    const changed = this.run('UPDATE oauth_tokens SET "revokedAt" = ? WHERE "tokenHash" = ? AND "revokedAt" IS NULL', new Date().toISOString(), tokenHash);
    return changed ? this.one(TOKEN, tokenHash) : null;
  }
  async revokeToken(tokenHash: string): Promise<void> {
    this.run('UPDATE oauth_tokens SET "revokedAt" = ? WHERE "tokenHash" = ? AND "revokedAt" IS NULL', new Date().toISOString(), tokenHash);
  }
  async revokeFamily(family: string): Promise<void> {
    this.run('UPDATE oauth_tokens SET "revokedAt" = ? WHERE "family" = ? AND "revokedAt" IS NULL', new Date().toISOString(), family);
  }
  async revokeClientTokens(clientId: string): Promise<void> {
    this.run('UPDATE oauth_tokens SET "revokedAt" = ? WHERE "clientId" = ? AND "revokedAt" IS NULL', new Date().toISOString(), clientId);
  }
  async setTokenScope(tokenHash: string, scope: string): Promise<void> {
    this.run('UPDATE oauth_tokens SET "scope" = ? WHERE "tokenHash" = ?', scope, tokenHash);
  }
  async listTokens(): Promise<OAuthToken[]> {
    return this.list(TOKEN);
  }
  async purgeExpired(): Promise<number> {
    const now = Date.now();
    return this.tx(() => {
      let removed = 0;
      for (const [table, key] of [['oauth_tokens', 'tokenHash'], ['oauth_codes', 'codeHash']] as const) {
        for (const r of this.all(`SELECT ${ident(key)} AS k, "expiresAt" AS e FROM ${table}`)) {
          // Dates are compared as instants: a restored row may carry another ISO form
          if (!(Date.parse(String(r.e)) > now)) removed += this.run(`DELETE FROM ${table} WHERE ${ident(key)} = ?`, String(r.k));
        }
      }
      return removed;
    });
  }

  // ---- audit ----

  async addAudit(entry: AuditEntry): Promise<void> {
    this.tx(() => {
      this.put(AUDIT, { ...entry, id: entry.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } as Required<AuditEntry>);
      this.run('DELETE FROM audit WHERE rowid <= (SELECT rowid FROM audit ORDER BY rowid DESC LIMIT 1 OFFSET ?)', AUDIT_KEEP);
    });
  }
  async listAudit(limit: number): Promise<AuditEntry[]> {
    return this.all('SELECT * FROM audit ORDER BY rowid DESC LIMIT ?', Math.max(0, Math.trunc(limit))).map((r) => this.fromRow(AUDIT, r));
  }
}
