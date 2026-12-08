import { bodyMac } from '../crypto.js';
import { redactSecrets } from '../redact.js';
import { W, assertId, unpackJson, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { Episode } from './episodes.js';
import type { StorageV3 } from './v3.js';

/**
 * The `memory_process` queue (owner decision d): incoming text is first written as evidence (kind `ingest`,
 * state `new`). If the model processes it, it becomes `done`; on a provider problem or an invalid reply (fallback)
 * it stays `new` and the brain job reprocesses entries waiting for more than 10 minutes. No entry is ever deleted.
 *
 * A single bad entry cannot clog the queue:
 *  - every entry has its own wait (`stateAt`: not retried before this time), the queue
 *    moves on to the other entries;
 *  - a content error (invalid reply, 4xx other than 408/429 and the credential/endpoint errors 401/403/404,
 *    an error thrown during processing) increases the attempts: waits 30 min · 2^(n-1) (at most 12 h), `dead` after 5 attempts;
 *  - a body that cannot be opened or is longer than 12,000 characters can never be processed: `dead` at once;
 *  - a provider problem (network error, 429, 5xx, credential/endpoint error) does not increase the attempts (not the entry's fault)
 *    but the entry waits 30 min;
 *  - a model timeout (`slow`) increases the attempts while the tier is healthy (last routine call succeeded)
 *    (at least 30 min, then waits 1–4 h, `dead` after 5 attempts): while other jobs continue with the same model, an entry that
 *    always times out is most likely too long. If the model is slow for everyone (timeouts continuing on the
 *    tier) the caller treats it as a provider problem and the entry is not burned. Previously every timeout counted as a provider
 *    problem: an entry that always timed out could be retried every 30 minutes for 7 days;
 *  - absolute age limit: an entry that cannot be processed within 7 days becomes `dead`.
 * The same entry is never processed twice at once: the processor (memory_process request or brain) first leases the entry
 * (`claimIngest`): `stateAt` is moved to the lease end, the row is written conditionally with the `$updatedAt` that was read, and
 * it is also marked in-process. While the lease lasts the entry does not come up; if the processor crashes it comes up when the lease ends.
 * Dead entries are visible in the panel: "retry" opens a new evidence row with the same body (the old row
 * becomes `rejected`, the evidence chain is kept), "discard" makes the entry `rejected`.
 */

export const INGEST_MAX_ATTEMPTS = 5;
export const INGEST_MIN_AGE_MS = 10 * 60_000;
export const INGEST_MAX_AGE_MS = 7 * 86_400_000;
/** memory_process text limit (same as ai.process) */
export const INGEST_MAX_CHARS = 12_000;
/** How long an entry waits after a provider problem (the queue moves on to the other entries) */
export const INGEST_PROVIDER_WAIT_MS = 30 * 60_000;
/**
 * Processing lease: much longer than the longest processing (routine call ~110 s + at most 4 approvals × 60 s).
 * If the processor crashes the entry re-enters the queue when this time ends.
 */
export const INGEST_LEASE_MS = 30 * 60_000;
/** Entries being processed in this process (the in-process half of the lease) */
const busy = new Set<string>();

/** Wait after a content error: 30 min · 2^(n-1), at most 12 hours */
export const ingestBackoff = (attempts: number): number => Math.min(12 * 3_600_000, 30 * 60_000 * 2 ** Math.max(0, attempts - 1));

export type IngestFailure = 'content' | 'provider' | 'slow' | 'permanent';

/**
 * Class of the model note. 4xx (except 408/429) comes from the entry itself (e.g. context too long):
 * content error. 401/403/404 are key/endpoint configuration (the same for every entry): counted as
 * a provider problem, otherwise a wrong key would kill the whole queue (the age limit still applies).
 */
export function ingestFailure(note: string): Exclude<IngestFailure, 'permanent'> {
  const http = /HTTP (\d{3})/.exec(note);
  if (http) {
    const status = Number(http[1]);
    if (status >= 400 && status < 500 && ![401, 403, 404, 408, 429].includes(status)) return 'content';
    return 'provider';
  }
  // Only the model client's own timeout (json-client: "No model response within N s (timeout)");
  // the generic "aborted"/"timeout" errors of the storage/network layer are not the entry's fault
  if (/(?:(?:No model response|did not arrive) within \d+ ?s(?:ec)?) \(timeout\)/.test(note)) return 'slow';
  return /timeout|timed out|aborted|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|unavailable|not available/i.test(note) ? 'provider' : 'content';
}

/** Limit on client keys kept on a pending entry (at most 10 are shown to the model when processing) */
export const CLIENT_KEYS_MAX = 20;

/**
 * If the same body is still pending within the last 24 hours, that evidence is reused. Secret masking can make the text
 * longer: if the masked body exceeds 12,000 characters it is not queued (null; the text is still processed
 * immediately), otherwise an entry that can never be processed would stay in the queue. An already processed (`done`) entry is not recognized by this
 * check: the process cache (memory/process-cache.ts) recognizes it. `meta`: immutable, non-secret
 * extra metadata (e.g. the keys written with facts[] in the same call and their evidence).
 *
 * Client keys (`meta.clientKeys`): when a pending entry is reprocessed they are shown to the model as
 * "already written". When a pending entry is reused and the new call's keys are not in the old one, they are
 * merged. Because metadata is part of the evidence chain it cannot be changed in place: first a new entry is
 * opened with the same body and the merged keys (keeping the attempt count, arrival time and, if any, the wait/lease end),
 * then the old row becomes `rejected` with a conditional write (same as the panel's "retry" flow; the evidence
 * chain is kept, the text never drops out of the queue). If the old row changed after it was read (another
 * process leased or processed it) the new row is rolled back and the old entry is used. An entry being processed
 * in this process is not touched; if another process is processing it at that moment the text may be processed twice (the second time after the lease
 * ends, mostly answered from the process cache).
 */
export async function enqueueIngest(s: StorageV3, text: string, actor: string, meta: Record<string, unknown> = {}): Promise<{ id: string; reused: boolean } | null> {
  const body = redactSecrets(text).text;
  if (body.trim().length > INGEST_MAX_CHARS) return null;
  const hash = bodyMac(body);
  const [dup] = await s.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new'), W.eq('bodyHash', hash), W.gte('occurredAt', new Date(Date.now() - 86_400_000).toISOString())], { limit: 1, select: ['bodyHash', 'meta', 'attempts', 'occurredAt', 'stateAt'] });
  if (dup) {
    const keys = (v: unknown): string[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
    const prev = unpackJson<Record<string, unknown>>(dup.meta, {});
    const had = keys(prev.clientKeys);
    const merged = [...new Set([...had, ...keys(meta.clientKeys)])].slice(0, CLIENT_KEYS_MAX);
    // If there is no new key, or the entry is being processed in this process right now, it is used as is
    if (merged.length === had.length || busy.has(dup.$id)) return { id: dup.$id, reused: true };
    // The old row stays in the chain (with its own metadata); the new row references it with `supersedes`
    const ref = await s.episodes.appendNow({
      kind: 'ingest', source: 'mcp', actor, body, state: 'new', attempts: Number(dup.attempts ?? 0), occurredAt: String(dup.occurredAt ?? '') || undefined,
      meta: { ...prev, ...meta, clientKeys: merged, supersedes: dup.$id, tool: 'memory_process' },
    });
    try {
      await s.rows.update(V3.episodes, dup.$id, { state: 'rejected', lastError: `Merged into a new entry with the same body (${ref.id}); new client keys added`, stateAt: new Date().toISOString() }, String(dup.$updatedAt));
    } catch {
      await s.episodes.setState(ref.id, { state: 'rejected', lastError: `The old entry (${dup.$id}) changed in the meantime; it was used instead` }).catch(() => undefined);
      return { id: dup.$id, reused: true };
    }
    // The old entry's wait (post-error wait or lease) carries over to the new one: its place in the queue is not moved up
    const wait = Date.parse(String(dup.stateAt ?? ''));
    if (wait > Date.now()) await s.episodes.setState(ref.id, { stateAt: new Date(wait).toISOString() }).catch(() => undefined);
    return { id: ref.id, reused: true };
  }
  const ref = await s.episodes.appendNow({ kind: 'ingest', source: 'mcp', actor, body, meta: { ...meta, tool: 'memory_process' }, state: 'new' });
  return { id: ref.id, reused: false };
}

/** Oldest pending entry whose turn has come: arrived at least `minAgeMs` ago and its own wait is over */
export async function nextIngest(s: StorageV3, minAgeMs = INGEST_MIN_AGE_MS): Promise<StoredRow | null> {
  const now = Date.now();
  const [row] = await s.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new'), W.lt('occurredAt', new Date(now - minAgeMs).toISOString()), W.lte('stateAt', new Date(now).toISOString())], { limit: 1 });
  return row ?? null;
}

/**
 * Leases the entry for processing. Only an entry that is pending (`new`), whose turn has come (`stateAt` passed) and that is not
 * being processed in this process is leased: `stateAt` is moved to the lease end, the row is written conditionally with the read
 * `$updatedAt` (if another process touched it meanwhile the lease cannot be taken). If it cannot be leased (or on a read/write error)
 * false: the entry is not processed. When the work is done `releaseIngest`; the result (done, wait, dead) replaces the lease.
 */
export async function claimIngest(s: StorageV3, id: string, now = Date.now()): Promise<boolean> {
  if (busy.has(id)) return false;
  busy.add(id);
  try {
    const row = await s.rows.get(V3.episodes, id);
    if (!row || row.kind !== 'ingest' || row.state !== 'new' || Date.parse(String(row.stateAt ?? '')) > now) throw new Error('cannot be leased');
    await s.rows.update(V3.episodes, id, { stateAt: new Date(now + INGEST_LEASE_MS).toISOString() }, String(row.$updatedAt));
    return true;
  } catch {
    busy.delete(id);
    return false;
  }
}

/** Releases the in-process lease (the lease on the row is replaced by setState/failIngest which write the result) */
export function releaseIngest(id: string): void {
  busy.delete(id);
}

/** Entries pending for 7 days without being processed become dead (at most 20 at a time) */
export async function expireIngest(s: StorageV3): Promise<number> {
  const old = await s.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new'), W.lt('occurredAt', new Date(Date.now() - INGEST_MAX_AGE_MS).toISOString())], { limit: 20, select: ['attempts', 'lastError'] });
  for (const r of old) await s.episodes.setState(r.$id, { state: 'dead', lastError: `Not processed within 7 days${r.lastError ? ` (last error: ${String(r.lastError).slice(0, 200)})` : ''}` });
  if (old.length) s.log(`[memory-ai] ${old.length} pending process entries were not processed within 7 days: dead (can be retried in the panel)`);
  return old.length;
}

export async function countIngest(s: StorageV3): Promise<{ pending: number; dead: number }> {
  const [pending, dead] = await Promise.all([s.rows.count('episodes', [W.eq('kind', 'ingest'), W.eq('state', 'new')]), s.rows.count('episodes', [W.eq('kind', 'ingest'), W.eq('state', 'dead')])]);
  return { pending, dead };
}

/**
 * Failed processing: a content error increases the attempts and sets a doubling wait (dead at 5); a permanent
 * error (unopenable/long body) is dead at once; a provider problem does not increase the attempts, the entry waits 30 min.
 * An entry beyond the age limit (7 days) is dead in every case.
 */
export async function failIngest(s: StorageV3, item: Pick<Episode, 'id' | 'attempts' | 'occurredAt'>, reason: string, kind: IngestFailure = 'content'): Promise<'retry' | 'wait' | 'dead'> {
  const now = Date.now();
  const attempts = kind === 'provider' ? item.attempts : item.attempts + 1;
  const tooOld = now - Date.parse(item.occurredAt) >= INGEST_MAX_AGE_MS;
  const dead = kind === 'permanent' || tooOld || attempts >= INGEST_MAX_ATTEMPTS;
  if (dead) {
    await s.episodes.setState(item.id, { state: 'dead', attempts, lastError: tooOld && kind === 'provider' ? `Not processed within 7 days (last error: ${reason})` : reason });
    return 'dead';
  }
  const wait = kind === 'provider' ? INGEST_PROVIDER_WAIT_MS : kind === 'slow' ? Math.max(INGEST_PROVIDER_WAIT_MS, ingestBackoff(attempts)) : ingestBackoff(attempts);
  await s.episodes.setState(item.id, { attempts, lastError: reason, stateAt: new Date(now + wait).toISOString() });
  return kind === 'provider' ? 'wait' : 'retry';
}

export interface DeadIngest {
  id: string;
  actor: string;
  occurredAt: string;
  attempts: number;
  lastError: string;
  size: number;
  updatedAt: string;
}

/** Panel: dead process entries (newest first; without body) */
export async function deadIngest(s: StorageV3, limit = 100): Promise<DeadIngest[]> {
  const rows = await s.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'dead')], { order: 'desc', limit, select: ['actor', 'occurredAt', 'attempts', 'lastError', 'size', 'stateAt'] });
  const iso = (v: unknown) => new Date(Date.parse(String(v ?? '')) || 0).toISOString();
  return rows.map((r) => ({ id: r.$id, actor: String(r.actor ?? ''), occurredAt: iso(r.occurredAt), attempts: Number(r.attempts ?? 0), lastError: String(r.lastError ?? ''), size: Number(r.size ?? 0), updatedAt: iso(r.stateAt ?? r.$updatedAt) }));
}

/** Null if not dead or not a process entry; invalid id 400 (assertId) */
async function deadRow(s: StorageV3, id: string): Promise<StoredRow | null> {
  const row = await s.rows.get('episodes', assertId(id));
  return row && row.kind === 'ingest' && row.state === 'dead' && !row.parentId ? row : null;
}

/**
 * Panel "retry": the same body is queued as a new process evidence row (new 7-day
 * window, zero attempts); the old row becomes `rejected` and points to the new evidence. The evidence chain is kept.
 */
export async function retryIngest(s: StorageV3, id: string, by: string): Promise<{ id: string } | null> {
  const row = await deadRow(s, id);
  if (!row) return null;
  const item = await s.episodes.open(row).catch(() => null);
  if (!item || item.body.trim().length > INGEST_MAX_CHARS) throw Object.assign(new Error('The entry body cannot be opened or is too long; it cannot be retried, only discarded.'), { status: 409 });
  const ref = await s.episodes.appendNow({ kind: 'ingest', source: 'panel', actor: item.actor || by, body: item.body, meta: { tool: 'memory_process', retryOf: item.id, by }, state: 'new' });
  await s.episodes.setState(item.id, { state: 'rejected', lastError: `requeued from the panel → ${ref.id}` });
  return { id: ref.id };
}

/** Panel "discard": the entry is not processed (`rejected`); the evidence row is not deleted */
export async function discardIngest(s: StorageV3, id: string, by: string): Promise<boolean> {
  const row = await deadRow(s, id);
  if (!row) return false;
  await s.episodes.setState(row.$id, { state: 'rejected', lastError: `discarded from the panel (${by})` });
  return true;
}
