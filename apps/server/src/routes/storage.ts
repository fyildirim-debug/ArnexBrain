import { Hono } from 'hono';
import { requireUser, type PanelUser } from '../auth/session.js';
import { auditPreview } from '../redact.js';
import { RowStoreError, unpackJson } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { Store } from '../store/types.js';
import { SCHEMA_JOB } from '../storage/jobs.js';
import { storageOf, type StorageMode } from '../storage/v3.js';
import type { IntegrityReport } from '../storage/integrity.js';
import { MigrationConflict, type MigrationPayload } from '../storage/migrate-v3.js';
import { deadIngest, discardIngest, retryIngest } from '../storage/ingest.js';

type Env = { Variables: { user: PanelUser } };

/**
 * Storage v3 administration (needs a panel session; changes go to the audit log):
 *  - status, migration dry run and apply (the report hash must match; blockers are acknowledged explicitly),
 *  - holding the migration, mode switch (v3 / legacy), integrity job, dead jobs and retry,
 *  - dead `memory_process` entries: retry (new evidence) or discard.
 * While a migration is being applied, a dry run and a return to the legacy path return 409. The real outcome of the
 * migration (applied / blocked / failed) is also written to the audit log. Emergency switch: ARNEX_STORAGE_V3=off
 * (environment variable; these endpoints then only show the status).
 */
export function storageRoutes(deps: { store: Store }): Hono<Env> {
  const app = new Hono<Env>();
  app.use('/api/admin/storage', requireUser);
  app.use('/api/admin/storage/*', requireUser);
  const off = () => (process.env.ARNEX_STORAGE_V3 ?? '').trim().toLowerCase() === 'off';
  const audit = (c: { get: (k: 'user') => PanelUser }, tool: string, args: unknown, result: string, ok = true, ms = 0) =>
    deps.store.addAudit({ ts: new Date().toISOString(), skill: 'storage', tool, clientId: 'panel', userId: c.get('user').email, ok, ms, ...auditPreview('storage', tool, args, result, 300) }).catch(() => undefined);
  const need = () => {
    const s = storageOf(deps.store);
    if (!s) throw new StorageRouteError(off() ? 'Storage v3 is turned off by ARNEX_STORAGE_V3=off.' : 'Storage v3 is not installed on this server.', 409);
    return s;
  };

  app.onError((err, c) => {
    if (err instanceof StorageRouteError) return c.json({ error: 'storage', message: err.message }, err.status);
    if (err instanceof MigrationConflict) return c.json({ error: 'storage', message: err.message }, 409);
    // Invalid id (e.g. /jobs/..%2Fx/retry): 400, not 500
    if (err instanceof RowStoreError && err.status === 400 && err.type === 'general_argument_invalid') return c.json({ error: 'storage', message: 'Invalid id.' }, 400);
    if (err instanceof Error && (err as { status?: unknown }).status === 409) return c.json({ error: 'storage', message: err.message }, 409);
    if (err instanceof Error && /migration|not active/i.test(err.message)) return c.json({ error: 'storage', message: err.message }, 409);
    throw err;
  });

  app.get('/api/admin/storage', async (c) => {
    const s = storageOf(deps.store);
    if (!s) return c.json({ env: off() ? 'off' : 'on', installed: false });
    const [{ payload }, schema, lock, dead, ingestDead] = await Promise.all([
      s.active ? s.migrator().payload() : Promise.resolve({ payload: null as MigrationPayload | null }),
      s.active ? s.rows.get(V3.jobs, SCHEMA_JOB).catch(() => null) : Promise.resolve(null),
      s.active ? s.lock.status().catch(() => null) : Promise.resolve(null),
      s.active ? s.jobs.dead(100).catch(() => []) : Promise.resolve([]),
      s.active ? deadIngest(s, 100).catch(() => []) : Promise.resolve([]),
    ]);
    const schemaPayload = unpackJson<{ report?: unknown; integrity?: IntegrityReport; at?: string }>(schema?.payload, {});
    return c.json({
      env: off() ? 'off' : 'on', installed: true, active: s.active, mode: s.settings.mode, hold: s.settings.hold, writerId: s.writerId, legacyMerge: s.legacyMerge,
      schema: s.schema ? { ok: s.schema.ok, drift: s.schema.drift, error: s.schema.error ?? null, tables: s.schema.tables, columns: s.schema.columns, indexes: s.schema.indexes } : null,
      migration: payload, integrity: schemaPayload.integrity ?? null, lock, jobsDead: dead, ingestDead,
    });
  });

  /**
   * Dry run: 409 while a migration is being applied. If the migration was already applied the state is not
   * overwritten (the report is written to a separate row, `persisted: check`); otherwise the migration row is written with CAS.
   */
  app.post('/api/admin/storage/dry-run', async (c) => {
    const s = need();
    if (!s.active) throw new StorageRouteError('Storage v3 is not active.', 409);
    const started = Date.now();
    const report = await s.migrator().dryRun();
    void audit(c, 'dry-run', { persisted: report.persisted }, `dry run: ${report.state}, ${report.issueCounts.blocking} blocking, report ${report.reportHash.slice(0, 12)}${report.persisted === 'check' ? ' (migration already applied; state unchanged)' : ''}`, true, Date.now() - started);
    return c.json(report);
  });

  /** Apply now: must match the hash of the latest report; blocking codes are passed explicitly with `acknowledge` */
  app.post('/api/admin/storage/migrate', async (c) => {
    const s = need();
    const body = (await c.req.json().catch(() => ({}))) as { reportHash?: unknown; acknowledge?: unknown };
    const { payload } = await s.migrator().payload();
    if (!payload?.reportHash || body.reportHash !== payload.reportHash) throw new StorageRouteError('The report changed or does not match; refresh the dry run first.', 409);
    if (payload.state === 'applied' || payload.state === 'applying') throw new StorageRouteError(`The migration is ${payload.state === 'applied' ? 'already applied' : 'already being applied'}.`, 409);
    const acknowledge = Array.isArray(body.acknowledge) ? body.acknowledge.filter((x): x is string => typeof x === 'string').slice(0, 20) : [];
    const blocking = [...new Set((payload.issues ?? []).filter((i) => i.level === 'blocking').map((i) => i.code))];
    const missing = blocking.filter((code) => !acknowledge.includes(code));
    if (missing.length) throw new StorageRouteError(`Blocking issues not acknowledged: ${missing.join(', ')}`, 409);
    if (blocking.includes('schema-not-ready')) throw new StorageRouteError('The schema is not ready; the migration cannot be applied.', 409);
    void audit(c, 'migrate', { reportHash: payload.reportHash, acknowledge }, 'migration started');
    // May take long: runs in the background, the status is followed with GET; the real outcome also goes to the audit log
    const started = Date.now();
    const user = c.get('user');
    const later = { get: (_k: 'user') => user };
    void s.migrator().apply({ acknowledge }).then(
      (done) => audit(later, 'migrate', { reportHash: payload.reportHash, acknowledge }, done.state === 'applied' ? `migration applied (verification: missing ${done.verify?.missing ?? 0}, mismatched ${done.verify?.mismatched ?? 0})` : `migration not applied: state ${done.state} (verification: missing ${done.verify?.missing ?? '-'}, mismatched ${done.verify?.mismatched ?? '-'})`, done.state === 'applied', Date.now() - started),
      (err: Error) => {
        s.log(`[storage] !!! v3 migration failed (${err.message})`);
        return audit(later, 'migrate', { reportHash: payload.reportHash, acknowledge }, `migration failed: ${err.message}`, false, Date.now() - started);
      },
    );
    return c.json({ started: true });
  });

  app.post('/api/admin/storage/hold', async (c) => {
    const s = need();
    const body = (await c.req.json().catch(() => ({}))) as { hold?: unknown };
    if (typeof body.hold !== 'boolean') throw new StorageRouteError('hold: true or false', 400);
    const settings = await s.saveSettings({ hold: body.hold });
    void audit(c, 'hold', { hold: body.hold }, body.hold ? 'migration on hold' : 'migration hold released');
    return c.json(settings);
  });

  app.post('/api/admin/storage/mode', async (c) => {
    const s = need();
    const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown };
    if (body.mode !== 'v3' && body.mode !== 'legacy') throw new StorageRouteError('mode: v3 or legacy', 400);
    const settings = await s.setMode(body.mode as StorageMode);
    void audit(c, 'mode', { mode: body.mode }, `mode: ${settings.mode}`);
    return c.json({ ...settings, active: s.active });
  });

  app.post('/api/admin/storage/integrity', async (c) => {
    const s = need();
    if (!s.active) throw new StorageRouteError('Storage v3 is not active.', 409);
    const r = await s.integrity();
    void audit(c, 'integrity', {}, `integrity: head mismatch ${r.headMismatch} (fixed ${r.headFixed}), broken chain ${r.chainBroken}, edge diff ${r.edgeDiff}, alias diff ${r.aliasDiff}, orphan versions ${r.orphanVersions}, bad body ${r.bodyBad}`, true, r.ms);
    return c.json(r);
  });

  app.get('/api/admin/storage/jobs/dead', async (c) => {
    const s = need();
    return c.json({ jobs: s.active ? await s.jobs.dead(200) : [] });
  });

  app.post('/api/admin/storage/jobs/:id/retry', async (c) => {
    const s = need();
    const ok = await s.jobs.retry(c.req.param('id'));
    if (ok) void audit(c, 'retry', { id: c.req.param('id') }, 'job queued again');
    return c.json({ ok });
  });

  /** Dead memory_process entry: new evidence is opened with the same body (the old row becomes rejected) and queued */
  app.post('/api/admin/storage/ingest/:id/retry', async (c) => {
    const s = need();
    if (!s.active) throw new StorageRouteError('Storage v3 is not active.', 409);
    const r = await retryIngest(s, c.req.param('id'), c.get('user').email);
    if (r) void audit(c, 'ingest-retry', { id: c.req.param('id'), next: r.id }, 'processing entry queued again');
    return c.json({ ok: !!r, ...(r ? { id: r.id } : {}) });
  });

  /** Dead memory_process entry is discarded (rejected; the evidence row is not deleted) */
  app.post('/api/admin/storage/ingest/:id/discard', async (c) => {
    const s = need();
    if (!s.active) throw new StorageRouteError('Storage v3 is not active.', 409);
    const ok = await discardIngest(s, c.req.param('id'), c.get('user').email);
    if (ok) void audit(c, 'ingest-discard', { id: c.req.param('id') }, 'processing entry discarded');
    return c.json({ ok });
  });

  return app;
}

class StorageRouteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
  ) {
    super(message);
  }
}
