import { randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '../crypto.js';
import { packJson, unpackJson, type ColumnDrift, type Filter, type RowQuery, type RowStore, type SchemaReport, type StoredRow } from '../store/rows.js';
import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3, V3_TABLES, varcharSize, type ColumnSpec, type TableSpec } from '../store/schema.js';
import { schemaLine } from '../store/schema-ensure.js';
import type { Store } from '../store/types.js';
import { AliasRepo } from './aliases.js';
import { EdgeRepo } from './edges.js';
import { EpisodeLog } from './episodes.js';
import { BrainLock, JobBook, SCHEMA_JOB } from './jobs.js';
import { runIntegrity, type IntegrityReport } from './integrity.js';
import { MigrationConflict, Migrator } from './migrate-v3.js';
import { LEDGER_RETENTION_DAYS, Ledger } from './ledger.js';
import { AppendQueue } from './queue.js';
import { SummaryRepo } from './summaries.js';
import { VersionRepo } from './versions.js';

/**
 * In-process state of storage v3. Services check `active` on every call:
 *  - if not active (schema could not be set up, ARNEX_STORAGE_V3=off, "legacy" from the panel) the HEAD code path runs unchanged;
 *  - if active, frozen blobs (history, trash, theme/area, journal, brain events) are no longer written,
 *    and until the migration is applied readers merge the legacy blobs with the tables (`legacyMerge`).
 * Boot: backup (boot) → ensureSchema → activation → (migration dry run and gate, see migrate-v3).
 *
 * Boot window: if v3 was set up before (schema-v3 row exists, mode v3) memory/journal/panel writes
 * do not fall back to the legacy path until the boot backup and activation finish; they wait for activation
 * (`expectBoot`, at most `bootWaitMs`). If the time runs out the write goes through the legacy path and is
 * logged loudly; the migration's fingerprint check imports that data later.
 */

export type StorageMode = 'v3' | 'legacy';
export interface StorageSettings {
  mode: StorageMode;
  /** Stops the migration from being applied automatically */
  hold: boolean;
}

const SETTINGS = { skill: 'storage', key: 'settings' } as const;

/** Row store wrapper: clamps varchar values to the size in the schema (or a smaller real size) */
class ClampedRows implements RowStore {
  constructor(
    private readonly inner: RowStore,
    private readonly fit: (table: string, column: string, value: string) => string,
  ) {}
  private clean(table: string, data: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) out[k] = typeof v === 'string' && !k.startsWith('$') ? this.fit(table, k, v) : v;
    return out;
  }
  ensureSchema(tables: TableSpec[], extra?: Array<{ table: string; columns: ColumnSpec[] }>): Promise<SchemaReport> {
    return this.inner.ensureSchema(tables, extra);
  }
  get(table: string, id: string, select?: string[]): Promise<StoredRow | null> {
    return this.inner.get(table, id, select);
  }
  create(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    return this.inner.create(table, id, this.clean(table, data));
  }
  createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<void> {
    return this.inner.createMany(table, rows.map((r) => ({ ...this.clean(table, r), $id: r.$id })));
  }
  upsert(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    return this.inner.upsert(table, id, this.clean(table, data));
  }
  update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): Promise<StoredRow> {
    return this.inner.update(table, id, this.clean(table, data), ifUnmodifiedSince);
  }
  updateMany(table: string, ids: string[], data: Record<string, unknown>): Promise<number> {
    return this.inner.updateMany(table, ids, this.clean(table, data));
  }
  remove(table: string, id: string, ifUnmodifiedSince?: string): Promise<boolean> {
    return this.inner.remove(table, id, ifUnmodifiedSince);
  }
  list(table: string, q: RowQuery): Promise<StoredRow[]> {
    return this.inner.list(table, q);
  }
  count(table: string, where: Filter[]): Promise<number> {
    return this.inner.count(table, where);
  }
  scan(table: string, q: Omit<RowQuery, 'cursorAfter' | 'order'>, onPage: (rows: StoredRow[]) => Promise<void> | void): Promise<void> {
    return this.inner.scan(table, q, onPage);
  }
}

export interface StorageOptions {
  writerId?: string;
  /** Log lines (default console.log) */
  log?: (line: string) => void;
  /** Do not write boot lines (the test self-activates) */
  quiet?: boolean;
  /** How long writes wait for activation in the boot window at most (default 60 s) */
  bootWaitMs?: number;
  /** Retry delays when schema setup times out (Appwrite is still setting up the columns) */
  schemaRetryMs?: number[];
}

/** How long writes wait for activation in the boot window */
export const BOOT_WAIT_MS = 60_000;
/** If schema setup times out, retry in the same process (1, 2, 4, 8, 15, 15 min) */
export const SCHEMA_RETRY_MS = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000];

export class StorageV3 {
  readonly writerId: string;
  /** Id of this boot (migration gate: "clean dry run on a previous boot") */
  readonly bootId = randomBytes(6).toString('hex');
  readonly rows: RowStore;
  readonly queue: AppendQueue;
  readonly episodes: EpisodeLog;
  readonly ledger: Ledger;
  readonly versions: VersionRepo;
  readonly aliases: AliasRepo;
  readonly edges: EdgeRepo;
  readonly summaries: SummaryRepo;
  readonly lock: BrainLock;
  readonly jobs: JobBook;
  active = false;
  /** Until the migration is applied readers merge the legacy blobs with the tables */
  legacyMerge = true;
  schema: SchemaReport | null = null;
  settings: StorageSettings = { mode: 'v3', hold: false };
  /** Those waiting for activation (the test self-activates) */
  awaitActivation = false;
  private activation: Promise<boolean> | null = null;
  /** Boot window: resolves when boot() finishes activation (true: v3 is active) */
  private bootGate: { promise: Promise<boolean>; resolve: (ok: boolean) => void; installed: Promise<boolean> } | null = null;
  private bootWaitWarned = false;
  private schemaRetries = 0;
  private schemaRetryTimer: NodeJS.Timeout | null = null;
  private readonly onActivate: Array<() => Promise<void>> = [];
  readonly log: (line: string) => void;

  constructor(
    readonly store: Store,
    readonly opts: StorageOptions = {},
  ) {
    this.writerId = opts.writerId ?? randomBytes(6).toString('hex');
    this.log = opts.quiet ? () => undefined : opts.log ?? ((line) => console.log(line));
    this.rows = new ClampedRows(store.rows, (t, c, v) => this.fit(t, c, v));
    this.queue = new AppendQueue({ log: (line) => (opts.quiet ? undefined : console.error(line)) });
    this.episodes = new EpisodeLog(this.rows, this.writerId, this.queue, (c, v) => this.fit(V3.episodes, c, v));
    this.ledger = new Ledger(this.rows, this.writerId, this.queue);
    this.versions = new VersionRepo(this.rows);
    this.aliases = new AliasRepo(this.rows);
    this.edges = new EdgeRepo(this.rows);
    this.summaries = new SummaryRepo(this.rows, this.edges);
    this.lock = new BrainLock(this.rows, this.writerId, this.log);
    this.jobs = new JobBook(this.rows, opts.quiet ? () => undefined : (l) => console.warn(l));
  }

  /** Clamps the varchar value to the schema size (to the smaller real size in the drift report) */
  fit(table: string, column: string, value: string): string {
    const spec = varcharSize(table, column);
    if (spec === null) return value;
    const size = Math.min(spec, this.schema?.sizes[table]?.[column] ?? spec);
    const chars = [...value];
    return chars.length <= size ? value : chars.slice(0, size).join('');
  }

  /** Work to run on activation (e.g. the journal writing its old pending items to the blob) */
  whenActive(fn: () => Promise<void>): void {
    this.onActivate.push(fn);
  }

  async loadSettings(): Promise<StorageSettings> {
    const row = await this.store.getSecret(SETTINGS.skill, SETTINGS.key).catch(() => null);
    try {
      const saved = row ? (JSON.parse(decrypt(row.value)) as Partial<StorageSettings>) : {};
      this.settings = { mode: saved.mode === 'legacy' ? 'legacy' : 'v3', hold: saved.hold === true };
    } catch {
      this.settings = { mode: 'v3', hold: false };
    }
    return this.settings;
  }

  async saveSettings(patch: Partial<StorageSettings>): Promise<StorageSettings> {
    this.settings = { ...this.settings, ...patch };
    await this.store.putSecret(SETTINGS.skill, SETTINGS.key, encrypt(JSON.stringify(this.settings)));
    return this.settings;
  }

  /**
   * Boot (index.ts): called as soon as storage is connected. If v3 was set up before (mode v3 and
   * the schema-v3 row exists) `ready()` waits until boot() finishes activation: writes do not
   * silently fall to the legacy path while the boot backup is running (if the migration was applied that data would be orphaned).
   */
  expectBoot(): void {
    if (this.bootGate) return;
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((r) => { resolve = r; });
    const installed = (async () => {
      const settings = await this.loadSettings();
      if (settings.mode === 'legacy') return false;
      return !!(await this.rows.get(V3.jobs, SCHEMA_JOB, ['state']).catch(() => null));
    })().catch(() => false);
    this.bootGate = { promise, resolve, installed };
  }

  /** The boot window ends: pending writes continue with v3 (ok) or the legacy path */
  private settleBoot(ok: boolean): void {
    const gate = this.bootGate;
    if (!gate) return;
    this.bootGate = null;
    gate.resolve(ok);
  }

  /** Whether it is active (in test mode activates; in the boot window waits until boot finishes) */
  async ready(): Promise<boolean> {
    if (this.active) return true;
    if (this.awaitActivation && this.activation) return this.activation;
    const gate = this.bootGate;
    if (gate && (await gate.installed)) {
      const ms = this.opts.bootWaitMs ?? BOOT_WAIT_MS;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), ms); timer.unref?.(); });
      const r = await Promise.race([gate.promise, timeout]);
      clearTimeout(timer);
      if (r !== 'timeout') return r;
      if (!this.bootWaitWarned) {
        this.bootWaitWarned = true;
        this.log(`[storage] !!! v3 boot did not finish within ${Math.round(ms / 1000)} s (boot backup/schema still running): writes are meanwhile done on the legacy path; the migration's fingerprint check imports them later`);
      }
      return this.active;
    }
    return false;
  }

  activate(): Promise<boolean> {
    this.activation ??= this.doActivate().catch((err: Error) => {
      this.active = false;
      this.log(`[storage] !!! v3 could not be activated (${err?.message ?? String(err)}): the legacy path continues`);
      this.activation = null;
      return false;
    });
    return this.activation;
  }

  private async doActivate(): Promise<boolean> {
    const settings = await this.loadSettings();
    if (settings.mode === 'legacy') {
      this.log('[storage] v3 was turned off from the panel (mode: legacy): the legacy path continues');
      this.activation = null;
      return false;
    }
    const schema = await this.rows.ensureSchema(V3_TABLES, [{ table: MEMORIES_TABLE, columns: MEMORIES_V3_COLUMNS }]);
    this.schema = schema;
    this.log(schemaLine(schema));
    if (!schema.ok) {
      this.activation = null;
      return false;
    }
    await this.rows.upsert(V3.jobs, SCHEMA_JOB, { kind: 'schema', dedupKey: SCHEMA_JOB, state: 'done', payload: packJson({ specVersion: 3, report: schema, at: new Date().toISOString() }), updatedAt: new Date().toISOString() });
    // On re-activation (panel: legacy → v3) the chain continues; the writer start is written once
    if (!this.episodes.started) await this.episodes.start({ version: 3, pid: process.pid });
    await this.edges.load();
    await this.jobs.load();
    const migration = await this.rows.get(V3.jobs, 'migrate-v3', ['state', 'payload']).catch(() => null);
    this.legacyMerge = unpackJson<{ state?: string }>(migration?.payload, {}).state !== 'applied';
    for (const fn of this.onActivate) await fn();
    this.active = true;
    this.log(`[storage] v3 active · writer ${this.writerId}`);
    return true;
  }

  /**
   * Boot (index.ts): called after the boot backup finishes. Schema is set up, v3 activates; writes
   * waiting in the boot window continue at once (without waiting for the migration). `backupOk`: whether this boot's backup
   * succeeded (for the migration gate). If schema setup timed out (on first setup Appwrite sets up ~120
   * columns in the background) it is retried in the same process a few minutes later, resuming where it stopped.
   */
  async boot(opts: { backupOk: boolean }): Promise<boolean> {
    this.bootBackupOk = opts.backupOk;
    let ok = false;
    try {
      ok = await this.activate();
    } finally {
      this.settleBoot(ok);
    }
    if (!ok) {
      this.scheduleSchemaRetry(opts);
      return false;
    }
    if (!(await this.lock.acquire().catch(() => false))) {
      const st = await this.lock.status();
      this.log(`[memory-ai] brain lock is held by another process (owner ${st.owner ?? '-'}, until ${st.leaseUntil ?? '-'}): this process does not run brain jobs`);
    }
    // Migration: resumes if interrupted; otherwise dry run and gate (clean on a previous boot / 12 hours, backup, hold)
    await this.migrator().boot().catch((err: Error) => this.log(`[storage] !!! migration v3 failed (${err.message}): legacy blobs keep being read`));
    return true;
  }

  /** If the schema is still being set up (timeout, 504) retries in the same process; setup resumes where it stopped */
  private scheduleSchemaRetry(opts: { backupOk: boolean }): void {
    const delays = this.opts.schemaRetryMs ?? SCHEMA_RETRY_MS;
    if (!this.schema || this.schema.ok || !/^504 /.test(this.schema.error ?? '') || this.schemaRetryTimer) return;
    const delay = delays[this.schemaRetries];
    if (delay === undefined) {
      this.log('[storage] !!! schema v3 still not ready: retries are over; resumes where it stopped on the next boot (the legacy path continues)');
      return;
    }
    this.schemaRetries++;
    this.log(`[storage] schema v3 setup will be retried in ${Math.round(delay / 60_000) || 1} min, resuming where it stopped (attempt ${this.schemaRetries}/${delays.length})`);
    this.schemaRetryTimer = setTimeout(() => {
      this.schemaRetryTimer = null;
      void this.boot(opts).catch((err: Error) => this.log(`[storage] !!! v3 boot failed: ${err.message}`));
    }, delay);
    this.schemaRetryTimer.unref?.();
  }

  private migratorInstance: Migrator | null = null;
  migrator(): Migrator {
    return (this.migratorInstance ??= new Migrator(this));
  }

  /**
   * Daily (after the backup): if the migration is pending the dry run is refreshed and the gate rechecked (the 12-hour
   * rule); if applied the integrity job runs.
   */
  async daily(): Promise<void> {
    if (!this.active) return;
    const m = this.migrator();
    const { row, payload } = await m.payload();
    if (payload?.state === 'applied' && row) {
      // If data was written on the legacy path it is imported first (apply also runs the integrity check)
      if (!(await m.checkLegacy(row, payload)).changed) await runIntegrity(this);
    } else if (payload?.state === 'stale') await m.reimport(payload.staleWhy ?? 'returned from the legacy path');
    else if (payload?.state !== 'applying') await m.maybeApply(await m.dryRun());
    const pruned = await this.ledger.prune().catch((err: Error) => { this.log(`[storage] ledger retention failed: ${err.message}`); return 0; });
    if (pruned) this.log(`[storage] ledger retention: ${pruned} rows older than ${LEDGER_RETENTION_DAYS} days removed`);
  }

  /** Panel: runs the integrity job now */
  integrity(): Promise<IntegrityReport> {
    return runIntegrity(this);
  }

  /**
   * Panel mode switch. legacy: the HEAD write paths come back, blobs can be written again; the migration
   * is marked "stale". Rejected while the migration is applying (409): an interrupted migration would not
   * see what the legacy path wrote. v3: re-activates; what was written on the legacy path is imported without waiting for the gate (content
   * ids add only the new ones); an interrupted apply resumes.
   */
  async setMode(mode: StorageMode): Promise<StorageSettings> {
    if (mode === 'legacy') {
      const m = this.migrator();
      const { row, payload } = await m.payload();
      if (payload?.state === 'applying') throw new MigrationConflict('Migration is being applied right now; cannot return to the legacy path before it finishes (in an emergency set ARNEX_STORAGE_V3=off on the server).');
      // First the migration goes stale (CAS): if it fails the mode does not change; if the settings cannot be written stale is harmless (v3 re-imports)
      if (row && payload?.state === 'applied') await m.markStale(row, payload, 'returned to the legacy path from the panel');
      await this.saveSettings({ mode });
      this.deactivate();
      this.legacyMerge = true;
      this.log('[storage] v3 was turned off from the panel (mode: legacy): the legacy write paths are back; the tables are kept');
      return this.settings;
    }
    await this.saveSettings({ mode });
    if (!(await this.activate())) return this.settings;
    await this.migrator().resync({ force: true });
    return this.settings;
  }

  /** Whether this boot's backup succeeded (the migration applies automatically only on a boot with a backup) */
  bootBackupOk = false;

  /** From the panel "legacy": the HEAD write paths come back (the tables are not deleted) */
  deactivate(): void {
    this.active = false;
    this.activation = null;
  }

  /** On shutdown tries to write the pending items within the budget */
  async shutdown(budgetMs = 4000): Promise<void> {
    await Promise.allSettled([this.queue.flush(budgetMs), this.lock.release()]);
  }

  /** Schema-report blocking drifts */
  blockingDrift(): ColumnDrift[] {
    return this.schema?.drift.filter((d) => d.blocking) ?? [];
  }
}

// ---------------------------------------------------------------- process registry

const registry = new WeakMap<Store, StorageV3>();

export function attachStorage(store: Store, storage: StorageV3): StorageV3 {
  registry.set(store, storage);
  return storage;
}

/**
 * State of v3 attached to the store. When `ARNEX_STORAGE_V3_TEST=on` (tests only) it is set up and
 * activated automatically for every store: so the whole existing test suite can also run with v3 on.
 */
export function storageOf(store: Store): StorageV3 | null {
  let s = registry.get(store) ?? null;
  if (!s && process.env.ARNEX_STORAGE_V3_TEST === 'on') {
    s = attachStorage(store, new StorageV3(store, { quiet: true }));
    s.awaitActivation = true;
    void s.activate();
  }
  return s;
}

/**
 * The active v3 state or null (the HEAD path). `explicit`: the given state; `null` explicitly means the legacy path (rollback
 * compatibility check, migration test). Without it, the one attached to the store.
 */
export async function activeStorage(store: Store, explicit?: StorageV3 | null): Promise<StorageV3 | null> {
  if (explicit === null) return null;
  const s = explicit ?? storageOf(store);
  if (!s) return null;
  return (await s.ready()) ? s : null;
}

/** Concurrent version: only if already active */
export function activeNow(store: Store, explicit?: StorageV3 | null): StorageV3 | null {
  if (explicit === null) return null;
  const s = explicit ?? storageOf(store);
  return s?.active ? s : null;
}
