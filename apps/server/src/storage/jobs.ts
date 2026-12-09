import { randomBytes } from 'node:crypto';
import { hexId, sha256hex } from '../crypto.js';
import { redactSecrets } from '../redact.js';
import { RowConflict, W, assertId, packJson, unpackJson, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';

/**
 * Jobs: the brain lock, per-item retries and dead jobs.
 *
 * BrainLock (`lock-brain`): only one process runs brain jobs at a time (two containers in an overlapping deploy).
 * The lease is 90 s, renewed every 30 s; every change is a conditional write on the row's stamp (CAS). The payload
 * carries the brain's health state: a 429 backoff survives a restart. If the last successful
 * renewal is older than the lease (90 s) (e.g. the process was suspended) the lock is counted as lost:
 * another process may already have taken it; no brain job runs until the lock is acquired again.
 *
 * JobBook: an item with a content error (entry, theme, bridge …) waits 2 h · 2^(n-1) (at most 24 h);
 * after 5 failed attempts it becomes `dead` (owner decision c) and is visible in the panel; "retry"
 * returns it to `queued`. When the item changes (revision or member digest) the counter starts over. No row is
 * written for an item that succeeds the first time.
 */

export const LOCK_ID = 'lock-brain';
/** The schema report and the last integrity result live in this job row */
export const SCHEMA_JOB = 'schema-v3';
export const LEASE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;
export const JOB_MAX_ATTEMPTS = 5;

const iso = (ms: number) => new Date(ms).toISOString();
const nonce = () => randomBytes(8).toString('hex');

export class BrainLock {
  /** The lock was held by this process at the last successful acquire/renewal */
  private holding = false;
  /** When the last successful acquire/renewal started (the lease end is computed from this) */
  private beatAt = 0;
  /** The last lock row read/written (its $updatedAt for CAS) */
  private row: StoredRow | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Payload left by the previous owner of the lock (the brain's health state) */
  payload: unknown = null;
  /** Payload to write on renewal */
  payloadProvider: (() => unknown) | null = null;
  private acquiring: Promise<boolean> | null = null;

  constructor(
    private readonly rows: RowStore,
    readonly owner: string,
    private readonly log: (line: string) => void = (l) => console.log(l),
  ) {}

  /** Acquires the lock (if empty, expired, or already this process's); false if it cannot be acquired */
  acquire(): Promise<boolean> {
    this.acquiring ??= this.doAcquire().finally(() => { this.acquiring = null; });
    return this.acquiring;
  }

  /**
   * Is the lock in this process: the last successful renewal must be within the lease time. If renewal
   * has failed for a long time (network) the lease may have ended long ago and another process taken it: the lock is counted as lost.
   */
  get held(): boolean {
    if (!this.holding) return false;
    const age = Date.now() - this.beatAt;
    if (age < LEASE_MS) return true;
    this.holding = false;
    this.stop();
    this.log(`[memory-ai] brain lock counted as lost (last successful renewal ${Math.round(age / 1000)} s ago, lease ${LEASE_MS / 1000} s): no brain job runs until the lock is acquired again`);
    return false;
  }

  /** Immediately true if held (and the lease is fresh); otherwise tries to acquire */
  async ensure(): Promise<boolean> {
    return this.held || this.acquire();
  }

  private async doAcquire(): Promise<boolean> {
    const now = Date.now();
    const cur = await this.rows.get(V3.jobs, LOCK_ID);
    const previous = cur ? unpackJson<unknown>(cur.payload, null) : null;
    const data = { kind: 'lock', dedupKey: LOCK_ID, state: 'leased', leaseOwner: this.owner, leaseUntil: iso(now + LEASE_MS), nonce: nonce(), payload: packJson(this.payloadProvider?.() ?? previous), updatedAt: iso(now) };
    try {
      if (!cur) this.row = await this.rows.create(V3.jobs, LOCK_ID, { ...data, attempts: 0, maxAttempts: 0, priority: 0, createdAt: iso(now) });
      else if (cur.state !== 'leased' || cur.leaseOwner === this.owner || !(Date.parse(String(cur.leaseUntil)) > now)) this.row = await this.rows.update(V3.jobs, LOCK_ID, data, String(cur.$updatedAt));
      else {
        this.holding = false;
        this.stop();
        this.row = cur;
        return false;
      }
    } catch (err) {
      if (err instanceof RowConflict) {
        this.holding = false;
        this.stop();
        return false;
      }
      throw err;
    }
    const wasHeld = this.holding;
    this.holding = true;
    this.beatAt = now;
    this.payload = previous;
    this.startHeartbeat();
    if (!wasHeld) this.log(`[memory-ai] brain lock acquired (owner ${this.owner}${cur && cur.leaseOwner !== this.owner ? `, previous ${String(cur.leaseOwner ?? '-')}` : ''})`);
    return true;
  }

  private startHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.heartbeat().catch((err: Error) => this.log(`[memory-ai] brain lock could not be renewed: ${err.message}`)); }, HEARTBEAT_MS);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Extends the lease; if another process took it (409) this process releases the lock. If the lease has already ended
   * (last successful renewal older than 90 s) it is not extended: the lock must be re-acquired with `ensure()`.
   */
  async heartbeat(): Promise<boolean> {
    if (!this.held || !this.row) return false;
    const now = Date.now();
    try {
      this.row = await this.rows.update(V3.jobs, LOCK_ID, { leaseUntil: iso(now + LEASE_MS), nonce: nonce(), payload: packJson(this.payloadProvider?.() ?? this.payload), updatedAt: iso(now) }, String(this.row.$updatedAt));
      this.beatAt = now;
      return true;
    } catch (err) {
      if (!(err instanceof RowConflict)) throw err;
      this.holding = false;
      this.stop();
      this.log('[memory-ai] brain lock moved to another process; this process does not run brain jobs');
      return false;
    }
  }

  /** Writes the payload immediately (e.g. backoff started) */
  async save(): Promise<void> {
    await this.heartbeat().catch(() => false);
  }

  /** Releases the lock on shutdown (the next process takes it without waiting) */
  async release(): Promise<void> {
    this.stop();
    if (!this.holding || !this.row) return;
    this.holding = false;
    await this.rows.update(V3.jobs, LOCK_ID, { state: 'released', leaseUntil: iso(Date.now()), nonce: nonce(), payload: packJson(this.payloadProvider?.() ?? this.payload), updatedAt: iso(Date.now()) }, String(this.row.$updatedAt)).catch(() => undefined);
  }

  async status(): Promise<{ owner: string | null; leaseUntil: string | null; held: boolean }> {
    const row = await this.rows.get(V3.jobs, LOCK_ID).catch(() => null);
    return { owner: (row?.leaseOwner as string | null) ?? null, leaseUntil: row?.leaseUntil ? iso(Date.parse(String(row.leaseUntil))) : null, held: this.held };
  }
}

export interface JobState {
  state: 'queued' | 'failed' | 'dead' | 'done';
  attempts: number;
  nextRunAt: number;
  version?: string;
}

/** Old skip id (`kind:key`) → kind and dedup key */
export function jobKey(id: string): { kind: string; dedupKey: string; rowId: string } {
  const i = id.indexOf(':');
  const kind = (i > 0 ? id.slice(0, i) : 'job').slice(0, 24);
  const dedupKey = id.length > 200 ? `sha256:${sha256hex(id)}` : id;
  return { kind, dedupKey, rowId: hexId('jb', kind, dedupKey) };
}

export class JobBook {
  private mirror = new Map<string, JobState>();

  constructor(
    private readonly rows: RowStore,
    private readonly log: (line: string) => void = (l) => console.warn(l),
  ) {}

  /** On activation: failed and dead jobs are loaded into the in-memory mirror */
  async load(): Promise<number> {
    this.mirror.clear();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.rows.list(V3.jobs, { where: [W.eq('state', 'failed', 'dead')], limit: 100, cursorAfter: cursor, select: ['dedupKey', 'state', 'attempts', 'nextRunAt', 'payload'] });
      for (const r of page) this.mirror.set(String(r.dedupKey), { state: r.state as JobState['state'], attempts: Number(r.attempts ?? 0), nextRunAt: Date.parse(String(r.nextRunAt ?? '')) || 0, version: unpackJson<{ version?: string }>(r.payload, {}).version });
      if (page.length < 100) break;
      cursor = page[page.length - 1]!.$id;
    }
    return this.mirror.size;
  }

  /** Is the item waiting: dead, or failed with the wait not yet over (a different version starts over) */
  blocked(id: string, version?: string): boolean {
    const m = this.mirror.get(jobKey(id).dedupKey);
    if (!m) return false;
    if (m.version && version && m.version !== version) return false;
    if (m.state === 'dead') return true;
    return m.state === 'failed' && m.nextRunAt > Date.now();
  }

  /** Content error: the attempt count increases, backoff doubles, dead at the limit (mirror at once, row in the background) */
  failed(id: string, reason: string, version?: string): Promise<JobState> {
    const { kind, dedupKey, rowId } = jobKey(id);
    const prev = this.mirror.get(dedupKey);
    const attempts = (prev && (!prev.version || !version || prev.version === version) && prev.state !== 'done' ? prev.attempts : 0) + 1;
    const state: JobState = { state: attempts >= JOB_MAX_ATTEMPTS ? 'dead' : 'failed', attempts, nextRunAt: Date.now() + Math.min(24 * 3_600_000, 2 * 3_600_000 * 2 ** (attempts - 1)), ...(version ? { version } : {}) };
    this.mirror.set(dedupKey, state);
    // The error text may carry a model reply or an input fragment: secrets are not written
    const why = redactSecrets(reason).text;
    if (state.state === 'dead') this.log(`[memory-ai] job dead (${JOB_MAX_ATTEMPTS} attempts): ${dedupKey} — ${why.replace(/\s+/g, ' ').slice(0, 160)}`);
    const now = new Date().toISOString();
    return this.rows
      .upsert(V3.jobs, rowId, { kind, dedupKey, state: state.state, attempts, maxAttempts: JOB_MAX_ATTEMPTS, nextRunAt: iso(state.nextRunAt), lastError: why.slice(0, 1000), payload: packJson({ version: version ?? null }), updatedAt: now, ...(prev ? {} : { createdAt: now, priority: 0 }), nonce: nonce() })
      .then(() => state)
      .catch((err: Error) => {
        this.log(`[memory-ai] job state could not be written (${dedupKey}): ${err.message}`);
        return state;
      });
  }

  /** Success: only the row of an item that failed earlier becomes `done` (no write the first time) */
  async succeeded(id: string): Promise<void> {
    const { dedupKey, rowId } = jobKey(id);
    const prev = this.mirror.get(dedupKey);
    if (!prev || prev.state === 'dead') return;
    this.mirror.delete(dedupKey);
    await this.rows.update(V3.jobs, rowId, { state: 'done', doneAt: new Date().toISOString(), updatedAt: new Date().toISOString(), nonce: nonce() }).catch(() => undefined);
  }

  /** Repair job (a derived record could not be written): the integrity job reconciles in bulk */
  async enqueue(kind: string, key: string, reason: string): Promise<void> {
    const dedupKey = `${kind}:${key}`.slice(0, 200);
    const now = new Date().toISOString();
    await this.rows.upsert(V3.jobs, hexId('jb', kind, dedupKey), { kind, dedupKey, state: 'queued', attempts: 0, maxAttempts: 1, nextRunAt: now, lastError: redactSecrets(reason).text.slice(0, 1000), updatedAt: now, nonce: nonce() }).catch(() => undefined);
  }

  async dead(limit = 200): Promise<Array<{ id: string; kind: string; key: string; attempts: number; lastError: string; updatedAt: string }>> {
    const rows = await this.rows.list(V3.jobs, { where: [W.eq('state', 'dead')], order: [['updatedAt', 'desc']], limit });
    return rows.map((r) => ({ id: r.$id, kind: String(r.kind), key: String(r.dedupKey), attempts: Number(r.attempts ?? 0), lastError: String(r.lastError ?? ''), updatedAt: new Date(Date.parse(String(r.updatedAt ?? r.$updatedAt))).toISOString() }));
  }

  deadCount(): number {
    let n = 0;
    for (const m of this.mirror.values()) if (m.state === 'dead') n++;
    return n;
  }

  /** Panel "retry": returns a dead job to the queue. Invalid id 400 (RowStoreError) */
  async retry(rowId: string): Promise<boolean> {
    assertId(rowId);
    const row = await this.rows.get(V3.jobs, rowId);
    if (!row || row.state !== 'dead') return false;
    await this.rows.update(V3.jobs, rowId, { state: 'queued', attempts: 0, nextRunAt: new Date().toISOString(), updatedAt: new Date().toISOString(), nonce: nonce() }, String(row.$updatedAt));
    this.mirror.delete(String(row.dedupKey));
    return true;
  }
}
