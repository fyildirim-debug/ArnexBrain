import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decrypt, encrypt, randomId } from '../crypto.js';
import { redactSecrets } from '../redact.js';
import type { Store } from '../store/types.js';
import { MemoryError, TEXT_LIMIT, type MemoryEntry } from './service.js';

/**
 * Review queue: destructive brain proposals that a model from a different family did not approve
 * (delete, merge, an update that changes the text/category/project, an overwrite of an existing or
 * archived entry, a reflection that changes an existing insight). A proposal waits here without
 * changing any entry; the owner applies or discards it from the panel.
 *
 * Every proposal is its own encrypted row (`memory-ai-review/<id>`): a single blob with the entry
 * snapshots of 100 proposals does not fit into the 16 KB column. The newest 100 proposals are kept;
 * those older than 30 days are dropped on read (dropped ones are written to the log and to the brain
 * history through `onDrop`). Texts are stored with secret values redacted and fields truncated; keys
 * are never truncated or changed.
 *
 * The fingerprints of the proposals the owner discarded are remembered separately
 * (`memory-ai-review-discard/<fingerprint>`, at least 60 days, at most 1000): when the same proposal
 * comes again the approver is not called and it does not enter the queue.
 */
const SKILL = 'memory-ai-review';
const DISCARD_SKILL = 'memory-ai-review-discard';
export const REVIEW_LIMIT = 100;
export const REVIEW_TTL_MS = 30 * 86_400_000;
/** The fingerprint of a discarded proposal is remembered for at least this long */
export const DISCARD_TTL_MS = 60 * 86_400_000;
/** Limit of remembered discarded proposals (the oldest are dropped) */
export const DISCARD_LIMIT = 1000;
/** Proposal id: 32 hex characters (random) */
export const REVIEW_ID = /^[0-9a-f]{32}$/;
const FINGERPRINT = /^[0-9a-f]{32}$/;
/** Headroom below the column limit (16,384) */
const VALUE_BUDGET = 15_000;
/** Longest allowed key field: a longer one is not truncated and pointed at another entry, the proposal is not queued */
export const REVIEW_KEY_MAX = 200;
/** Most source keys a merge/link may have (after duplicates are removed) */
const SOURCE_KEYS_MAX = 4;

/** Action stored in a proposal: known fields only, strings truncated (except keys) */
export interface ReviewAction {
  action: string;
  targetKey?: string;
  sourceKeys?: string[];
  replacementKey?: string;
  key?: string;
  text?: string;
  category?: string;
  project?: string | null;
  tags?: string[];
  relation?: string;
  reason?: string;
  confidence?: number;
}

/**
 * The entry at the time of the proposal. On apply the id, key, revision, update time and content hash
 * (text, category, project, tags, pin) must be the same: an owner edit that does not bump the revision
 * (e.g. a category/project/tag change with the same text) also invalidates the proposal.
 */
export interface ReviewRecord { id: string; key: string; revision: number; updatedAt: string; hash: string; text: string; category: string; project: string | null }

/** The approver's verdict or (when no model was called) the reason */
export interface ReviewVerdict { model: string | null; family: string | null; approve: boolean; lossless: boolean; confidence: number; reason: string }

export interface ReviewItem {
  id: string;
  at: string;
  /** Job type: organize, process, reflect … */
  mode: string;
  action: ReviewAction;
  proposer: { model: string; family: string };
  verdict: ReviewVerdict | null;
  reason: string;
  involved: ReviewRecord[];
  /** The same proposal (same action, same entry states) is not queued twice; once discarded it does not come back */
  fingerprint: string;
}

/** Proposal to be queued */
export interface ReviewInput { mode: string; action: unknown; proposer: string; proposerFamily: string; verdict: ReviewVerdict | null; reason: string; involved: MemoryEntry[] }

const clean = (v: unknown, max: number): string => redactSecrets(String(v ?? ''), { anonymous: false }).text.trim().replace(/\s+/g, ' ').slice(0, max);
const cleanOpt = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? clean(v, max) : undefined);

/** A key is stored as it is: if it is too long or redaction changes it, the proposal is refused (a truncated key would point at another entry) */
function keyOpt(v: unknown, field: string): string | undefined {
  if (typeof v !== 'string') return undefined;
  const key = v.trim();
  if (key.length > REVIEW_KEY_MAX) throw new MemoryError(`${field} is longer than ${REVIEW_KEY_MAX} characters; the proposal was not queued`);
  if (clean(key, REVIEW_KEY_MAX) !== key) throw new MemoryError(`${field} changes when stored (whitespace or a secret value); the proposal was not queued`);
  return key;
}

/**
 * Reduces an action from the model to a storable form (no unknown fields, strings truncated).
 * Keys are not truncated: a key that exceeds 200 characters or changes under redaction, or more than
 * 4 source keys after duplicates are removed, throws (the stored proposal must not differ from the
 * proposed one).
 */
export function sanitizeAction(raw: unknown): ReviewAction {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  let sourceKeys: string[] | undefined;
  if (Array.isArray(a.sourceKeys)) {
    sourceKeys = [...new Set(a.sourceKeys.filter((k): k is string => typeof k === 'string').map((k) => keyOpt(k, 'sourceKeys')!))];
    if (sourceKeys.length > SOURCE_KEYS_MAX) throw new MemoryError(`sourceKeys can hold at most ${SOURCE_KEYS_MAX} different keys; the proposal was not queued`);
  }
  const out: ReviewAction = {
    action: clean(a.action, 20),
    targetKey: keyOpt(a.targetKey, 'targetKey'),
    sourceKeys,
    replacementKey: keyOpt(a.replacementKey, 'replacementKey'),
    key: keyOpt(a.key, 'key'),
    // The text length is checked before approval (TEXT_LIMIT); truncating here does not change the content
    text: cleanOpt(a.text, TEXT_LIMIT),
    category: cleanOpt(a.category, 40),
    project: typeof a.project === 'string' ? clean(a.project, 80) : a.project === null ? null : undefined,
    tags: Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === 'string').slice(0, 20).map((t) => clean(t, 60)) : undefined,
    relation: cleanOpt(a.relation, 20),
    reason: cleanOpt(a.reason, 300),
    confidence: a.confidence !== undefined && a.confidence !== null && Number.isFinite(Number(a.confidence)) ? Number(a.confidence) : undefined,
  };
  for (const k of Object.keys(out) as Array<keyof ReviewAction>) if (out[k] === undefined) delete out[k];
  return out;
}

/** Content hash of an entry: text, category, project, tags and pin (it also catches changes that do not bump the revision) */
export function recordHash(e: Pick<MemoryEntry, 'text' | 'category' | 'project' | 'tags' | 'pinned'>): string {
  return createHash('sha256').update(JSON.stringify([e.text, e.category, e.project ?? null, Array.isArray(e.tags) ? e.tags : [], e.pinned === true])).digest('hex').slice(0, 32);
}

/** Is the entry still in the same state: id, key, revision, update time and content hash */
export function sameRecord(a: MemoryEntry, b: MemoryEntry): boolean {
  return a.id === b.id && a.key === b.key && a.revision === b.revision && Date.parse(a.updatedAt) === Date.parse(b.updatedAt) && recordHash(a) === recordHash(b);
}

/** Is the current entry the same as the snapshot taken with the proposal (an old-format snapshot without a hash cannot be verified: false) */
export function matchesSnapshot(current: MemoryEntry, snap: ReviewRecord): boolean {
  return typeof snap.hash === 'string' && typeof snap.updatedAt === 'string' && current.id === snap.id && current.key === snap.key && current.revision === snap.revision &&
    Date.parse(current.updatedAt) === Date.parse(snap.updatedAt) && recordHash(current) === snap.hash;
}

const snapshot = (e: MemoryEntry): ReviewRecord => ({ id: e.id, key: e.key, revision: e.revision, updatedAt: e.updatedAt, hash: recordHash(e), text: clean(e.text, TEXT_LIMIT), category: e.category, project: e.project });

/** Fingerprint of a proposal: the action (without reason and confidence) and the id, revision and content hash of the involved entries */
export function reviewFingerprint(action: ReviewAction, involved: ReviewRecord[]): string {
  return createHash('sha256').update(JSON.stringify({ a: action.action, t: action.targetKey, s: action.sourceKeys, r: action.replacementKey, k: action.key, x: action.text, c: action.category, p: action.project, i: involved.map((e) => `${e.id}:${e.revision}:${e.hash}`) })).digest('hex').slice(0, 32);
}

const encode = (item: ReviewItem) => encrypt('gzip:' + gzipSync(JSON.stringify(item)).toString('base64'));
const decode = (raw: string): ReviewItem | null => {
  try {
    const plain = decrypt(raw);
    const item = JSON.parse(plain.startsWith('gzip:') ? gunzipSync(Buffer.from(plain.slice(5), 'base64')).toString() : plain) as ReviewItem;
    return item && typeof item.id === 'string' && REVIEW_ID.test(item.id) && typeof item.at === 'string' && item.action && Array.isArray(item.involved) ? item : null;
  } catch {
    return null;
  }
};

export class ReviewQueue {
  /** In-process lock: read-modify-write steps run one after another */
  private chain: Promise<unknown> = Promise.resolve();
  /** Proposals dropped because of the limit or their age (MemoryAiControl writes them to the log and the brain history) */
  onDrop?: (items: ReviewItem[], why: string) => void;
  constructor(private readonly store: Store) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private dropped(items: ReviewItem[], why: string): void {
    if (!items.length) return;
    try {
      this.onDrop?.(items, why);
    } catch {
      /* a notification does not stop the queue */
    }
  }

  /** All readable proposals, newest first (a broken row is skipped, not deleted) */
  private async read(): Promise<ReviewItem[]> {
    const out: ReviewItem[] = [];
    for (const row of await this.store.listSecrets(SKILL)) {
      const item = decode(row.value);
      if (item && item.id === row.key) out.push(item);
    }
    return out.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  }

  /** Deletes those older than 30 days; returns the rest (called inside the lock) */
  private async fresh(): Promise<ReviewItem[]> {
    const cutoff = Date.now() - REVIEW_TTL_MS;
    const all = await this.read();
    const keep: ReviewItem[] = [];
    const expired: ReviewItem[] = [];
    for (const item of all) {
      if (!(Date.parse(item.at) >= cutoff)) {
        await this.store.deleteSecret(SKILL, item.id).catch(() => undefined);
        expired.push(item);
      } else keep.push(item);
    }
    this.dropped(expired, 'older than 30 days');
    return keep;
  }

  list(): Promise<ReviewItem[]> {
    return this.serial(() => this.fresh());
  }

  async count(): Promise<number> {
    return (await this.list()).length;
  }

  async get(id: string): Promise<ReviewItem | null> {
    if (!REVIEW_ID.test(id)) return null;
    return (await this.list()).find((i) => i.id === id) ?? null;
  }

  /** The action to store, the entry snapshots and the fingerprint; throws for a proposal that cannot be stored */
  prepare(input: { action: unknown; involved: MemoryEntry[] }): { action: ReviewAction; involved: ReviewRecord[]; fingerprint: string } {
    const action = sanitizeAction(input.action);
    const involved = input.involved.slice(0, 5).map(snapshot);
    return { action, involved, fingerprint: reviewFingerprint(action, involved) };
  }

  /** Is the fingerprint among the proposals the owner discarded (not expired) */
  private async discarded(fingerprint: string): Promise<boolean> {
    const row = await this.store.getSecret(DISCARD_SKILL, fingerprint);
    if (!row) return false;
    try {
      return Date.parse(decrypt(row.value)) >= Date.now() - DISCARD_TTL_MS;
    } catch {
      return false;
    }
  }

  /**
   * Is the same proposal already known: waiting in the queue (with its id) or discarded by the owner
   * before. Asked before the approval call; when it is known no model is called and no new proposal is
   * opened. Throws for a proposal that cannot be stored (see sanitizeAction).
   */
  async known(input: { action: unknown; involved: MemoryEntry[] }): Promise<{ state: 'pending'; id: string } | { state: 'discarded' } | null> {
    const { fingerprint } = this.prepare(input);
    return this.serial(async () => {
      const same = (await this.fresh()).find((i) => i.fingerprint === fingerprint);
      if (same) return { state: 'pending' as const, id: same.id };
      return (await this.discarded(fingerprint)) ? { state: 'discarded' as const } : null;
    });
  }

  /**
   * Queues a proposal. If the same proposal is already waiting no new one is opened (the waiting one
   * is returned); if the owner discarded it, it throws. When the limit is exceeded the oldest proposals
   * are dropped: the entries were never changed, only the proposal is lost (this is reported).
   */
  async add(input: ReviewInput): Promise<ReviewItem> {
    const { action, involved, fingerprint } = this.prepare(input);
    return this.serial(async () => {
      const items = await this.fresh();
      const same = items.find((i) => i.fingerprint === fingerprint);
      if (same) return same;
      if (await this.discarded(fingerprint)) throw new MemoryError('The same proposal was discarded before; it is not queued again', 409);
      const verdict = input.verdict ? { ...input.verdict, reason: clean(input.verdict.reason, 300), model: input.verdict.model ? clean(input.verdict.model, 150) : null } : null;
      const item: ReviewItem = {
        id: randomId(16), at: new Date().toISOString(), mode: clean(input.mode, 40), action,
        proposer: { model: clean(input.proposer, 150), family: clean(input.proposerFamily, 40) },
        verdict, reason: clean(input.reason, 400), involved, fingerprint,
      };
      const value = encode(item);
      if (value.length > VALUE_BUDGET) throw new Error('The review proposal exceeds the storage limit');
      await this.store.putSecret(SKILL, item.id, value);
      const overflow = items.slice(REVIEW_LIMIT - 1);
      for (const old of overflow) await this.store.deleteSecret(SKILL, old.id).catch(() => undefined);
      this.dropped(overflow, `limit of the newest ${REVIEW_LIMIT} proposals`);
      return item;
    });
  }

  /**
   * Handles a proposal inside the lock: when `fn` returns successfully the proposal is deleted, when it
   * throws the proposal stays in the queue. The same proposal cannot be applied twice at the same time.
   * If the row cannot be deleted after `fn` succeeded, the operation still succeeds: `warning` is
   * returned (the proposal may stay in the list; applying it again gives 409 because the entry changed).
   */
  take<T>(id: string, fn: (item: ReviewItem) => Promise<T>): Promise<{ item: ReviewItem; value: T; warning?: string } | null> {
    return this.serial(async () => {
      const item = (await this.fresh()).find((i) => i.id === id);
      if (!item) return null;
      const value = await fn(item);
      const warning = await this.store.deleteSecret(SKILL, id).then(() => undefined, (err: Error) => `The proposal could not be removed from the queue (${redactSecrets(err?.message ?? String(err)).text.slice(0, 200)}); if it stays in the list, remove it with "Discard".`);
      return { item, value, ...(warning ? { warning } : {}) };
    });
  }

  /** A proposal the owner discards leaves the queue and its fingerprint is remembered: the same proposal does not come back */
  async discard(id: string): Promise<{ item: ReviewItem; warning?: string } | null> {
    const done = await this.take(id, async () => true);
    if (!done) return null;
    const warning = await this.remember(done.item.fingerprint).then(() => done.warning, (err: Error) => [done.warning, `The discarded proposal could not be remembered (${redactSecrets(err?.message ?? String(err)).text.slice(0, 200)}); the same proposal may come again.`].filter(Boolean).join(' '));
    return { item: done.item, ...(warning ? { warning } : {}) };
  }

  /** Writes the discarded fingerprint; expired ones and the oldest beyond the limit are deleted */
  private remember(fingerprint: string): Promise<void> {
    if (!FINGERPRINT.test(fingerprint)) return Promise.resolve();
    return this.serial(async () => {
      await this.store.putSecret(DISCARD_SKILL, fingerprint, encrypt(new Date().toISOString()));
      const cutoff = Date.now() - DISCARD_TTL_MS;
      const dated = (await this.store.listSecrets(DISCARD_SKILL)).map((r) => {
        let at = NaN;
        try {
          at = Date.parse(decrypt(r.value));
        } catch {
          /* an unreadable row counts as expired */
        }
        return { key: r.key, at };
      });
      const live = dated.filter((d) => d.at >= cutoff).sort((a, b) => b.at - a.at);
      for (const d of [...dated.filter((x) => !(x.at >= cutoff)), ...live.slice(DISCARD_LIMIT)]) await this.store.deleteSecret(DISCARD_SKILL, d.key).catch(() => undefined);
    });
  }

  /**
   * Proposals that carry the text of a permanently deleted fact are dropped (see "Delete permanently"
   * in the panel): when the id or the key matches among the involved entries, or the key matches one
   * of the key fields of the action.
   */
  forget(ref: { id: string; key?: string | null }): Promise<number> {
    return this.serial(async () => {
      let n = 0;
      const key = ref.key ?? null;
      for (const item of await this.read()) {
        const a = item.action;
        const byKey = key !== null && (item.involved.some((e) => e.key === key) || [a.targetKey, a.replacementKey, a.key, ...(a.sourceKeys ?? [])].includes(key));
        if (!item.involved.some((e) => e.id === ref.id) && !byKey) continue;
        await this.store.deleteSecret(SKILL, item.id);
        n++;
      }
      return n;
    });
  }
}
