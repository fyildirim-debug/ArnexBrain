import type { ColumnDrift, SchemaReport } from './rows.js';
import { type ColumnSpec, type ColumnType, type TableSpec } from './schema.js';

/**
 * Schema setup (idempotent, additive only): creates the missing tables, columns and indexes; never
 * changes or deletes anything. The server at startup (`ensureSchema`) and `scripts/setup-appwrite.ts`
 * call the same function. `call` is an Appwrite REST call (MemTables.schemaCall in the file store).
 *
 * Drift: a different type on an existing column is blocking (v3 stays off); a varchar smaller than
 * expected is a warning and writes are truncated to the real size (`sizes`). A larger one is fine.
 *
 * On first setup Appwrite creates ~120 columns one by one in the background; this can take minutes.
 * The wait defaults to 5 minutes (polling backs off from 1 s to 5 s). If the time runs out the report
 * comes back with `504`: the setup is not broken, Appwrite carries on; the next call (a retry in the
 * same process or the next startup) skips what exists and resumes waiting where it left off.
 */

export type SchemaCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;

export interface EnsureOptions {
  /** wait step (tests: 0) */
  pollMs?: number;
  /** longest wait until the column/index is ready (default 5 min) */
  timeoutMs?: number;
  /** upper bound of the polling interval (default 5 s; the interval starts at pollMs and doubles) */
  maxPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** type name in the Appwrite response → schema type */
const TYPE_OF: Record<string, ColumnType> = { varchar: 'varchar', string: 'varchar', text: 'text', mediumtext: 'mediumtext', longtext: 'mediumtext', integer: 'integer', double: 'float', float: 'float', boolean: 'boolean', datetime: 'datetime' };

interface RemoteColumn { key: string; type: string; status?: string; size?: number }
interface RemoteIndex { key: string; status?: string }

export class SchemaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function ensureSchemaVia(call: SchemaCall, databaseId: string, specs: TableSpec[], extra: Array<{ table: string; columns: ColumnSpec[] }> = [], opts: EnsureOptions = {}): Promise<SchemaReport> {
  const started = Date.now();
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 1000;
  const maxPollMs = Math.max(pollMs, opts.maxPollMs ?? 5000);
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const report: SchemaReport = { ok: true, ms: 0, tables: { created: 0, existing: 0 }, columns: { created: 0, existing: 0 }, indexes: { created: 0, existing: 0 }, memories: 0, drift: [], sizes: {} };
  const base = `/tablesdb/${encodeURIComponent(databaseId)}/tables`;
  const fail = (status: number, message: string): never => {
    throw new SchemaError(status, message);
  };
  const must = async (method: string, path: string, body?: unknown, allow409 = false) => {
    const r = await call(method, path, body);
    if (r.status < 300 || (allow409 && r.status === 409)) return r;
    return fail(r.status, String(r.json?.message ?? r.json?.type ?? `HTTP ${r.status}`));
  };
  const getTable = async (id: string): Promise<{ columns: RemoteColumn[]; indexes: RemoteIndex[] } | null> => {
    const r = await call('GET', `${base}/${encodeURIComponent(id)}`);
    if (r.status === 404) return null;
    if (r.status >= 300) return fail(r.status, String(r.json?.message ?? `HTTP ${r.status}`));
    return { columns: (r.json.columns as RemoteColumn[] | undefined) ?? [], indexes: (r.json.indexes as RemoteIndex[] | undefined) ?? [] };
  };
  const drift = (d: ColumnDrift) => {
    report.drift.push(d);
    if (d.blocking) report.ok = false;
  };

  try {
    const plan: Array<{ table: string; columns: ColumnSpec[]; indexes: TableSpec['indexes']; create: boolean }> = [
      ...specs.map((s) => ({ table: s.id, columns: s.columns, indexes: s.indexes, create: true })),
      ...extra.map((e) => ({ table: e.table, columns: e.columns, indexes: [], create: false })),
    ];
    const pending = new Map<string, { columns: Set<string>; indexes: Set<string> }>();
    for (const p of plan) {
      let remote = await getTable(p.table);
      if (!remote) {
        if (!p.create) {
          drift({ table: p.table, column: '*', kind: 'missing-table', expected: 'table', actual: 'missing', blocking: true });
          continue;
        }
        const spec = specs.find((s) => s.id === p.table)!;
        await must('POST', base, { tableId: spec.id, name: spec.name, rowSecurity: false }, true);
        report.tables.created++;
        remote = (await getTable(p.table)) ?? { columns: [], indexes: [] };
      } else if (p.create) report.tables.existing++;
      const wait = { columns: new Set<string>(), indexes: new Set<string>() };
      for (const c of p.columns) {
        const have = remote.columns.find((x) => x.key === c.key);
        if (have) {
          if (p.create) report.columns.existing++;
          const type = TYPE_OF[have.type] ?? have.type;
          if (type !== c.type) drift({ table: p.table, column: c.key, kind: 'type', expected: c.type, actual: have.type, blocking: true });
          else if (c.type === 'varchar' && typeof have.size === 'number' && have.size < (c.size ?? 0)) {
            drift({ table: p.table, column: c.key, kind: 'size', expected: String(c.size), actual: String(have.size), blocking: false });
            (report.sizes[p.table] ??= {})[c.key] = have.size;
          }
          if (have.status === 'failed') drift({ table: p.table, column: c.key, kind: 'failed', expected: 'available', actual: 'failed', blocking: true });
          else if (have.status && have.status !== 'available') wait.columns.add(c.key);
          continue;
        }
        const body: Record<string, unknown> = { key: c.key, required: false };
        if (c.type === 'varchar') body.size = c.size;
        const r = await must('POST', `${base}/${encodeURIComponent(p.table)}/columns/${c.type}`, body, true);
        if (r.status === 409) report.columns.existing++;
        else if (p.create) report.columns.created++;
        else report.memories++;
        wait.columns.add(c.key);
      }
      pending.set(p.table, wait);
    }

    // Wait until the columns are ready (Appwrite creates columns in the background)
    const settle = async (kind: 'columns' | 'indexes') => {
      const deadline = Date.now() + timeoutMs;
      let wait = pollMs;
      for (;;) {
        let open = 0;
        for (const [table, wait] of pending) {
          const set = wait[kind];
          if (!set.size) continue;
          const remote = await getTable(table);
          for (const key of [...set]) {
            const status = (kind === 'columns' ? remote?.columns : remote?.indexes)?.find((x) => x.key === key)?.status ?? 'available';
            if (status === 'available') set.delete(key);
            else if (status === 'failed') {
              set.delete(key);
              drift({ table, column: key, kind: 'failed', expected: 'available', actual: 'failed', blocking: true });
            }
          }
          open += set.size;
        }
        if (!open) return;
        if (Date.now() >= deadline) fail(504, `${kind} not ready within ${Math.round(timeoutMs / 1000)} s (${open} pending; Appwrite is still creating them)`);
        await sleep(wait);
        wait = Math.min(maxPollMs, wait * 2);
      }
    };
    await settle('columns');
    if (!report.ok) return { ...report, ms: Date.now() - started };

    for (const spec of specs) {
      const remote = await getTable(spec.id);
      const wait = pending.get(spec.id) ?? { columns: new Set<string>(), indexes: new Set<string>() };
      for (const idx of spec.indexes) {
        const have = remote?.indexes.find((x) => x.key === idx.key);
        if (have) {
          report.indexes.existing++;
          if (have.status && have.status !== 'available' && have.status !== 'failed') wait.indexes.add(idx.key);
          continue;
        }
        const r = await must('POST', `${base}/${encodeURIComponent(spec.id)}/indexes`, { key: idx.key, type: 'key', columns: idx.columns, ...(idx.lengths ? { lengths: idx.lengths } : {}) }, true);
        if (r.status === 409) report.indexes.existing++;
        else report.indexes.created++;
        wait.indexes.add(idx.key);
      }
      pending.set(spec.id, wait);
    }
    await settle('indexes');
  } catch (err) {
    report.ok = false;
    report.error = err instanceof SchemaError ? `${err.status} ${err.message}` : (err as Error)?.message ?? String(err);
  }
  report.ms = Date.now() - started;
  return report;
}

/** Startup log line */
export function schemaLine(r: SchemaReport): string {
  const sec = (r.ms / 1000).toFixed(1);
  // A timeout is not an error: Appwrite keeps creating the columns in the background and the next attempt resumes waiting
  if (!r.ok && /^504 /.test(r.error ?? '')) return `[storage] schema v3 not ready yet (${r.error!.slice(4)}; ${sec} s): v3 is off for now and the old path stays active; setup will resume where it left off`;
  if (!r.ok) {
    const why = r.error ?? r.drift.filter((d) => d.blocking).map((d) => `${d.table}.${d.column}: ${d.kind} (${d.expected} ≠ ${d.actual})`).join(', ');
    return `[storage] !!! schema v3 setup failed (${why}): v3 is off and the old path stays active. Add tables/columns/indexes.write to the API key or run pnpm setup:appwrite`;
  }
  return `[storage] schema v3 ready (${sec} s): tables +${r.tables.created}/=${r.tables.existing} · columns +${r.columns.created}/=${r.columns.existing} · indexes +${r.indexes.created}/=${r.indexes.existing} · memories +${r.memories} · drift ${r.drift.length}`;
}
