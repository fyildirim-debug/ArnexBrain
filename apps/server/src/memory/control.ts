import { requestModelJson, type ModelConfig } from './json-client.js';
import { hintVersion } from './hints.js';
import { COMPACT_GRACE_MS, COMPACT_MIN_SOURCE, COMPACT_TAG, isClosure, isCompacted, isPassive, withPassive } from './passive.js';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { decrypt, encrypt } from '../crypto.js';
import type { Store } from '../store/types.js';
import type { VaultService } from '../vault/service.js';
import { MemoryError, MemoryService as MemoryServiceClass, SOURCES, isArchived, type MemoryEntry, type MemoryService } from './service.js';
import { MemoryAiService, redactSecrets, summaryGrounding, type LinkCandidates, type StaleReviewResult } from './ai.js';
import type { KnowledgeService } from '../knowledge/service.js';
import { cosine, embedProfile, semanticEnabled, semanticStatus } from './vector.js';
import { exactDuplicateGroups, nearDuplicatePairs, normalizeForDup, pickSurvivor, type NearDuplicate } from './prune.js';
import { resourceGuard } from '../resource-guard.js';
import { JOURNAL_DATA_NOTE, OperationJournal, formatEvent } from './journal.js';
import { MAX_BRAIN_RATE, blindRate, fetchQuota, planPace, updateMeter, type CostMeter, type QuotaState } from './quota.js';
import { AiSettingsStore, type AiSettings } from './settings.js';
import { EvalStore, measure, type EvalRun } from './eval.js';
import { measurable, observe, parseZones } from './verify.js';
import { config } from '../config.js';
import { CHATGPT_AUTO, CHATGPT_ENDPOINT, codexChat, codexFetch, codexModels, codexRateLimits, type ChatGptModel } from '../chatgpt/chat.js';
import type { CodexAccount, Quota } from '../image/codex.js';
import { DEPRECATED, benchModels, usableModel, type BenchOptions, type BenchResult } from './model-bench.js';
import { differentFamily, modelFamily } from './model-family.js';
import { W, unpackJson, type StoredRow } from '../store/rows.js';
import type { StorageV3 } from '../storage/v3.js';
import { withWrite } from '../storage/context.js';
import { ProcessCache } from './process-cache.js';
import { INGEST_MAX_CHARS, claimIngest, countIngest, expireIngest, failIngest, ingestFailure, nextIngest, releaseIngest, type IngestFailure } from '../storage/ingest.js';
import { REVIEW_ID, ReviewQueue, type ReviewItem } from './review.js';

/** Settings row limit (the v3 value column is 16 KB): the encrypted value is kept below it */
const SECRET_BUDGET = 15_000;
/** Short, fixed id of a bridge pair key */
const bridgeId = (key: string) => createHash('sha1').update(key).digest('hex').slice(0, 16);

/** Provider problem (wait) or content problem (skip the item) */
const providerProblem = (p: string) => /HTTP \d{3}|timeout|timed out|aborted|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|unavailable/i.test(p);
/** Timeout: two in a row on a heavy job shrink the sample */
const timeoutProblem = (p: string) => /timeout|timed out|aborted/i.test(p);

/** Member digest (8 hex): when the cluster/area changes, the job ledger counter starts over */
const memberHash = (keys: string[]) => createHash('sha1').update([...keys].sort().join('\n')).digest('hex').slice(0, 8);

/** Time/model tier of a job kind: heavy jobs run on the strong model with a long time budget */
type Tier = 'routine' | 'heavy';
const TIER_OF: Record<string, Tier> = { changed: 'routine', periodic: 'routine', journal: 'routine', stale: 'routine', eval: 'routine', hints: 'routine', retire: 'routine', compact: 'routine', theme: 'heavy', area: 'heavy', verify: 'heavy', bridge: 'heavy', reflect: 'heavy', profile: 'heavy' };
/** After consecutive heavy-model timeouts, jobs run with the small sample for this long */
const COMPACT_MS = 24 * 3_600_000;
/** Sample size: theme entries, and entries taken from each of the two clusters of a bridge */
const SAMPLE = { theme: 14, bridge: 7 } as const;
const COMPACT_SAMPLE = { theme: 8, bridge: 4 } as const;

/** Attempt info of a pending ingest input and its failure handler (see ingestJob) */
type IngestMeta = { id: string; attempts: number; occurredAt: string };
type IngestFail = (note: string, kind: IngestFailure, item: IngestMeta) => Promise<Record<string, unknown> & { ingest?: unknown }>;

/** Even when its members change, the core profile is re-summarized at most this often (a stale one does not wait) */
const PROFILE_MIN_MS = 12 * 3_600_000;
/** Pruning runs once a day, without calling a model */
const PRUNE_EVERY_MS = 24 * 3_600_000;
/** Live verification interval (days): verified/conflicting entries, and entries that came out "uncertain" */
const VERIFY_DAYS = 14;
const VERIFY_UNSURE_DAYS = 90;
/**
 * Automatic model repair. When a tier hits this many consecutive provider errors (backoff waited 5, 10,
 * 20 min; the model has not answered for at least half an hour), or the provider rejects the model name
 * (400/404) and the model is gone from the model list, the models are benchmarked again and a working
 * model is written to the broken tier.
 */
export const REPAIR_FAILURES = 4;
/** Minimum time between two repairs: 12 hours if the model changed, 6 hours if not */
const REPAIR_COOLDOWN_MS = { changed: 12 * 3_600_000, unchanged: 6 * 3_600_000 } as const;
/** If the model changed because of errors, the models are benchmarked once more under the normal rules after this long */
const REPAIR_REVISIT_MS = 7 * 86_400_000;

export interface RepairRecord {
  at: string;
  ok: boolean;
  /** What triggered the repair (tier: description) */
  reason: string;
  from: { routine: string; heavy: string | null };
  to: { routine: string; heavy: string | null };
  changed: boolean;
  note: string;
  /** When the normal benchmark runs after a change made because of errors */
  revisitAt?: string | null;
}
/** The same near-duplicate pair is not requeued within this period (if the model did not merge them, they are different facts) */
const PRUNE_REQUEUE_DAYS = 30;

export interface PruneReport {
  at: string;
  /** Exact-duplicate merges: the surviving key and the archived keys */
  exact: Array<{ kept: string; archived: string[] }>;
  /** Near-duplicate pairs (found in this run) */
  near: NearDuplicate[];
  /** Number of entries put back into the organize queue */
  requeued: number;
  tiers: Record<string, number>;
  /** Queued pairs and their date (prevents repeats) */
  seen: Record<string, string>;
  note?: string;
}

type Pace = { rate: number; ratio: number | null; reason: string; source: 'api' | 'estimate' | 'fixed'; updatedAt: string; usdPerHour?: number; usdPerCall?: number | null; limiting?: string | null };
export interface AiEvent { id: string; at: string; operation: string; ok: boolean; model: string | null; ms: number; detail: unknown }
export class MemoryAiControl {
  readonly settings: AiSettingsStore;
  readonly ai: MemoryAiService;
  readonly journal: OperationJournal;
  /** Destructive proposals that could not get approval from a different family (the owner applies or discards them in the panel) */
  readonly reviews: ReviewQueue;
  private running = false;
  private queue: Promise<unknown> = Promise.resolve();
  private knowledge?: KnowledgeService;
  /** Times of successful model calls in the last 24 hours (background + client requests) */
  private calls: number[] = [];
  /**
   * Per tier: consecutive provider errors, backoff end (429 / 5xx / timeout) and consecutive
   * timeouts. A routine success does not reset the heavy backoff (or the other way round).
   */
  private health: Record<Tier, { failures: number; backoffUntil: number; timeouts: number; problem: string }> = {
    routine: { failures: 0, backoffUntil: 0, timeouts: 0, problem: '' },
    heavy: { failures: 0, backoffUntil: 0, timeouts: 0, problem: '' },
  };
  /** Until this time, heavy jobs run with the small sample (theme 8, bridge 4+4 entries) */
  private compactUntil = 0;
  /** After a journal batch with a content error, the journal job waits until this time */
  private journalWaitUntil = 0;
  constructor(private readonly store: Store, private readonly memory: MemoryService, private readonly vault: VaultService) {
    this.settings = new AiSettingsStore(store);
    this.journal = new OperationJournal(store, memory.storageOption);
    this.evals = new EvalStore(store);
    this.ai = new MemoryAiService(memory, vault, this.modelFetch, () => this.settings.get(), async (operation, result, ms) => {
      const r = result as { mode?: string; model?: string; cached?: boolean };
      // Only successful calls count: timeouts and errors do not slow the pace (backoff handles them);
      // a result served from the cache called no model (job kind process-cache, model recorded empty)
      if (r.model && r.mode === 'ai' && !r.cached) this.countCall();
      await this.record(operation, r.mode !== 'fallback', r.model ?? null, result, ms);
    });
    this.reviews = new ReviewQueue(store);
    this.ai.reviews = this.reviews;
    // A stale theme/area summary (a fixed value missing from the members' current text) stays out of the context
    this.memory.summaryCheck = (summary, sources) => summaryGrounding(summary, sources).ok;
    // When the same text arrives again within 7 days (memory_process, pending input, journal), no model is called
    this.ai.cache = new ProcessCache(store);
    // Like any other call, the approval call is skipped when the tier is not ready (backoff, quota pause)
    this.ai.approverReady = (tier) => this.ready(tier);
    // Approval calls also count toward the hourly/daily budget and the cost meter (the ledger row is written separately);
    // provider errors/timeouts go into the same tier health record
    this.ai.onApprovalOutcome = (ok, problem, tier) => {
      if (ok) this.countCall();
      this.noteOutcome(ok, problem, tier);
    };
    // Proposals dropped because of the limit (100) or their age (30 days) are not dropped silently
    this.reviews.onDrop = (items, why) => {
      console.log(`[memory-ai] review queue: ${items.length} proposals dropped (${why})`);
      void this.record('review', false, null, { job: 'review', decision: 'drop', message: `${items.length} proposals dropped from the review queue (${why}); no entry had been changed, only the proposals are gone.`, dropped: items.slice(0, 20).map((i) => ({ id: i.id, at: i.at, mode: i.mode, action: i.action.action, keys: [...new Set(i.involved.map((e) => e.key))] })) }).catch(() => undefined);
    };
  }

  // ---------------------------------------------------------------- ChatGPT provider

  /** Codex CLI session on the server (supplied by index.ts; the SAME session as the image skill); without it the ChatGPT provider cannot be selected */
  private codex: CodexAccount | null = null;
  private codexTransport: typeof fetch | null = null;
  /** ChatGPT usage windows (5 hours / week) reported by the last model call */
  private codexQuota: Quota | null = null;
  attachChatGpt(account: CodexAccount, opts: { effort?: string } = {}): void {
    this.codex = account;
    this.codexTransport = codexFetch(account.cli, { effort: () => opts.effort, onQuota: (q) => this.noteQuota(q) });
  }
  /**
   * The usage windows are shared with the image skill (same subscription): the value the brain measures
   * is written there (persistent), and until the brain has a measurement of its own the last value there
   * is read. Supplied by index.ts.
   */
  quotaStore: { read: () => Promise<Quota | null>; write: (quota: Quota) => Promise<void> } | null = null;
  private quotaLogged = '';
  private noteQuota(q: Quota): void {
    this.codexQuota = q;
    void this.quotaStore?.write(q).catch(() => undefined);
    // Logged when window usage changes noticeably (10-point steps), so it is visible what the brake looks at
    const line = [['5 hours', q.primary], ['week', q.secondary]].filter(([, w]) => w).map(([n, w]) => `${n as string} ${Math.round((w as { percent: number }).percent)}%`).join(', ');
    const step = [q.primary, q.secondary].map((w) => (w ? Math.floor(w.percent / 10) : '-')).join('/');
    if (step !== this.quotaLogged) { this.quotaLogged = step; console.log(`[chatgpt] usage windows: ${line}`); }
  }
  private quotaReadAt = 0;
  private quotaReading: Promise<void> | null = null;
  /**
   * Refreshes the usage windows: read from Codex at most every 10 minutes (`account/rateLimits/read`;
   * not a model call). If that fails, the last measurement in the image skill's persistent record is
   * used. The Codex process is not started while a backup is running.
   */
  private async loadQuota(force = false): Promise<void> {
    if (!this.codexQuota && this.quotaStore) this.codexQuota = await this.quotaStore.read().catch(() => null);
    if (!this.codex || this.cliHold?.()) return;
    if (!force && Date.now() - this.quotaReadAt < 10 * 60_000) return;
    this.quotaReading ??= (async () => {
      this.quotaReadAt = Date.now();
      const st = await this.codex!.status().catch(() => null);
      if (!st?.loggedIn) return;
      const q = await codexRateLimits(this.codex!.cli).catch(() => null);
      if (q) this.noteQuota(q);
    })().finally(() => { this.quotaReading = null; });
    await this.quotaReading;
  }

  private modelCache: { at: number; value: ChatGptModel[] } | null = null;
  /** The account's Codex model catalogue (cached for an hour; `fresh` re-reads it) */
  async chatGptModels(fresh = false): Promise<ChatGptModel[]> {
    if (!fresh && this.modelCache && Date.now() - this.modelCache.at < 3_600_000) return this.modelCache.value;
    const value = await codexModels(this.chatGptAccount().cli);
    this.modelCache = { at: Date.now(), value };
    return value;
  }
  /**
   * Whether a CLI call should be held right now (reason text); supplied by index.ts. The Codex CLI is
   * not started while a backup is being taken: it is a separate process and must not collide with the
   * backup's memory peak.
   */
  cliHold: (() => string | null) | null = null;
  chatGptAccount(): CodexAccount {
    if (!this.codex) throw new MemoryError('Codex CLI is not configured on this server.', 502);
    return this.codex;
  }

  /**
   * Model transport: a request to the pseudo ChatGPT address goes to the Codex CLI on the server, the rest go over HTTP.
   * Retries, JSON validation, time budget and the model ledger are the same for both providers.
   */
  private readonly modelFetch: typeof fetch = (input, init) => {
    if (String(input) !== CHATGPT_ENDPOINT) return fetch(input, init);
    if (!this.codexTransport) return Promise.resolve(new Response(JSON.stringify({ error: 'Codex CLI is not configured' }), { status: 503 }));
    const hold = this.cliHold?.();
    if (hold) return Promise.resolve(new Response(JSON.stringify({ error: `ChatGPT is on hold: ${hold}` }), { status: 503 }));
    return this.codexTransport(input, init);
  };

  /**
   * ChatGPT usage windows: an expired window does not count. `limit`: the percentage at which background
   * work stops (the share in settings). The brain, image generation and the owner's own Codex use spend the same windows.
   */
  private chatGptUsage(limit: number): { windows: Array<{ name: string; percent: number; resetsAt: string | null }>; over: string | null; at: string | null } {
    const q = this.codexQuota;
    const now = Date.now();
    const windows = !q ? [] : ([['5 hours', q.primary], ['week', q.secondary]] as const)
      // A value whose reset time has passed, or whose measurement is older than the window itself, is no longer valid
      .filter(([, w]) => w && !(w.resetsAt && Date.parse(w.resetsAt) <= now) && !(w.windowMin && Date.parse(q.at) + w.windowMin * 60_000 <= now))
      .map(([name, w]) => ({ name, percent: w!.percent, resetsAt: w!.resetsAt ?? null }));
    const full = windows.find((w) => w.percent >= limit);
    return { windows, over: full ? `${full.name} window ${Math.round(full.percent)}% full (share ${limit}%)` : null, at: q?.at ?? null };
  }

  /** On ChatGPT sign-out: if the provider is ChatGPT, it falls back to OpenCode Go */
  async leaveChatGpt(): Promise<boolean> {
    const s = await this.settings.get();
    if (s.provider !== 'chatgpt') return false;
    await this.save({ ...s, provider: 'opencode' });
    return true;
  }

  /** Panel: Codex CLI session (e-mail, plan) and the last known usage windows (no tokens) */
  async chatGptView(fresh = false) {
    if (!this.codex) return null;
    const status = await this.codex.status(fresh).catch(() => null);
    const s = await this.settings.get();
    // On a panel "refresh" the windows are read from Codex and awaited; on a normal poll the read runs in the background
    // (the panel asks every 15 seconds: its response must not wait for the Codex process)
    if (fresh) await this.loadQuota(true);
    else if (!this.codexQuota) await this.loadQuota();
    else void this.loadQuota().catch(() => undefined);
    return { status, usage: this.chatGptUsage(s.targetUsage) };
  }

  /** The tier is not in backoff and there is no quota pause */
  private ready(tier: Tier): boolean {
    const now = Date.now();
    return now >= this.quotaPause && now >= this.health[tier].backoffUntil;
  }

  /** Small sample if the heavy model timed out repeatedly */
  private sample(kind: 'theme' | 'bridge'): number {
    return Date.now() < this.compactUntil ? COMPACT_SAMPLE[kind] : SAMPLE[kind];
  }

  private countCall(): void {
    const now = Date.now();
    this.calls = this.calls.filter((t) => now - t < 86_400_000);
    this.calls.push(now);
    this.totalCalls++;
  }

  /** Hourly / daily budget; when full, the time until the next free slot (ms) */
  private budgetWait(s: AiSettings): number {
    const now = Date.now();
    this.calls = this.calls.filter((t) => now - t < 86_400_000);
    const hour = this.calls.filter((t) => now - t < 3_600_000);
    const lim = this.limits(s);
    if (hour.length >= lim.perHour) return hour[0]! + 3_600_000 - now;
    if (this.calls.length >= lim.perDay) return this.calls[0]! + 86_400_000 - now;
    return 0;
  }

  /** `kind`: when the class is known for certain (e.g. a 4xx on an ingest input is a content error), it replaces the classification of the note */
  private noteOutcome(ok: boolean, problem = '', tier: Tier = 'routine', kind?: 'provider' | 'content'): void {
    const h = this.health[tier];
    if (ok) {
      // Only this tier is reset; a successful job does not lift a quota pause
      h.failures = 0;
      h.timeouts = 0;
      h.backoffUntil = 0;
      h.problem = '';
      return;
    }
    h.problem = problem.slice(0, 300);
    // The model name was rejected (it may have been removed or renamed): the list is checked on the next tick
    if (/HTTP 40[04]\b/.test(problem)) this.modelCheckDue = true;
    // Content problem (invalid JSON, truncated response): only that item is skipped, the brain keeps going
    if (!(kind ? kind === 'provider' : providerProblem(problem))) return;
    h.failures++;
    if (timeoutProblem(problem)) {
      h.timeouts++;
      // The heavy model was too slow twice in a row: a smaller sample is sent for a day
      if (tier === 'heavy' && h.timeouts >= 2) this.compactUntil = Date.now() + COMPACT_MS;
    } else h.timeouts = 0;
    // Provider limit/error: 5 min, 10, 20 … at most 6 hours (independent of the interval in settings)
    h.backoffUntil = Math.max(h.backoffUntil, Date.now() + Math.min(6 * 3_600_000, 5 * 60_000 * 2 ** Math.min(h.failures - 1, 8)));
    // v3: the backoff is written to the lock payload right away (so it survives a restart)
    if (this.lockBound) void this.memory.storageNow()?.lock.save();
  }

  /**
   * An item with a content error (entry, theme, bridge) is skipped; the head of the queue does not block. On the
   * legacy path: 2 hours (in memory). With storage v3, the job ledger: 2 h · 2^(n-1) (at most 24 h), dead after
   * 5 attempts (visible in the panel, can be retried); when `version` (revision / member digest) changes, the
   * counter starts over.
   */
  private skipped = new Map<string, number>();
  private skipping(id: string, version?: string): boolean {
    const s = this.memory.storageNow();
    if (s) return s.jobs.blocked(id, version);
    const until = this.skipped.get(id);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.skipped.delete(id);
    return false;
  }
  private skip(id: string, version?: string, reason = 'Model response unusable'): void {
    const s = this.memory.storageNow();
    if (s) {
      void s.jobs.failed(id, reason, version);
      return;
    }
    this.skipped.set(id, Date.now() + 2 * 3_600_000);
    if (this.skipped.size > 500) for (const [k, v] of this.skipped) if (v <= Date.now()) this.skipped.delete(k);
  }
  /** A previously failed item succeeded: the job row becomes `done` (v3) */
  private succeed(id: string): void {
    void this.memory.storageNow()?.jobs.succeeded(id).catch(() => undefined);
  }

  // ---------------------------------------------------------------- brain lock (v3)

  private lockBound = false;
  /** Lock payload: the brain's health state (a 429 backoff survives a restart) */
  private healthState() {
    return { health: this.health, compactUntil: this.compactUntil, journalWaitUntil: this.journalWaitUntil, quotaPause: this.quotaPause };
  }
  private restoreHealth(raw: unknown): void {
    const p = raw as Partial<ReturnType<MemoryAiControl['healthState']>> | null;
    if (!p || typeof p !== 'object') return;
    const now = Date.now();
    for (const tier of ['routine', 'heavy'] as const) {
      const h = p.health?.[tier];
      if (h && Number(h.backoffUntil) > now) this.health[tier] = { failures: Number(h.failures) || 0, backoffUntil: Number(h.backoffUntil), timeouts: Number(h.timeouts) || 0, problem: String(h.problem ?? '') };
    }
    if (Number(p.compactUntil) > now) this.compactUntil = Number(p.compactUntil);
    if (Number(p.journalWaitUntil) > now) this.journalWaitUntil = Number(p.journalWaitUntil);
    if (Number(p.quotaPause) > now) this.quotaPause = Number(p.quotaPause);
  }
  /** Storage v3: brain work only in the process that holds the lock; always true when v3 is off */
  private async brainLock(): Promise<boolean> {
    const s = await this.memory.storage();
    if (!s) return true;
    const held = await s.lock.ensure().catch(() => false);
    if (held && !this.lockBound) {
      this.lockBound = true;
      this.restoreHealth(s.lock.payload);
      s.lock.payloadProvider = () => this.healthState();
      // The hourly/daily budget must not reset on restart: the successful calls of the last 24 hours come from the ledger
      if (!this.calls.length) this.calls = await s.ledger.recentOk().catch(() => []);
    }
    return held;
  }
  /** A manually triggered job does not run while another process holds the lock */
  async assertBrainLock(): Promise<void> {
    if (!(await this.brainLock())) throw new MemoryError('The brain is running in another process; try again shortly.', 409);
  }

  /** Job kinds rotate: even if the stream of new entries never ends, themes, cleanup and bridges get their turn */
  private turn = 0;
  private static readonly ROTATION = ['changed', 'theme', 'changed', 'theme', 'area', 'verify', 'stale', 'hints', 'retire', 'bridge', 'eval', 'reflect', 'hints', 'retire', 'compact', 'profile'] as const;
  private settingsCache: AiSettings | null = null;

  /** Adaptive pace: the hourly rate adjusts itself as long as the quota can be read */
  private quota: QuotaState | null = null;
  private quotaCheckedAt = 0;
  private pace: Pace | null = null;
  /** Model calls made during this process (for cost measurement; also kept in the persistent row) */
  private totalCalls = 0;
  private quotaPause = 0;
  private meter: CostMeter = { anchor: null, usdPerCall: null, samples: 0 };

  private async loadPace(): Promise<Pace> {
    if (this.pace) return this.pace;
    const row = await this.store.getSecret('memory-ai', 'pace').catch(() => null);
    let saved: { pace?: Pace; meter?: CostMeter; totalCalls?: number } = {};
    try { saved = row ? JSON.parse(decrypt(row.value)) : {}; } catch { saved = {}; }
    if (saved.meter) this.meter = saved.meter;
    this.totalCalls = Math.max(this.totalCalls, saved.totalCalls ?? 0);
    this.pace = saved.pace ?? { rate: 20, ratio: null, reason: 'Initial pace', source: 'fixed', updatedAt: new Date().toISOString() };
    return this.pace;
  }

  /**
   * Reads the OpenCode Go quota and derives the hourly rate from the remaining budget (every 10 minutes,
   * not a model call). Monthly remainder ÷ hours left in the month is the tightest limit.
   * In automatic mode the fixed limits are never used: if the quota cannot be read, a cautious
   * estimated pace is chosen from the plan limits and the 429 backoff protects.
   */
  async refreshPace(force = false): Promise<void> {
    const s = await this.settings.get();
    const pace = await this.loadPace();
    if (s.provider === 'chatgpt') {
      // The subscription has no readable quota endpoint: the pace is fixed by the hourly/daily limit in settings; usage
      // windows are tracked from call output (tick), and when the subscription limit is hit (429) the tier backs off
      this.quota = null;
      this.quotaPause = 0;
      this.pace = { ...pace, rate: s.maxCallsPerHour, ratio: null, source: 'fixed', updatedAt: new Date().toISOString(), reason: `ChatGPT subscription: at most ${s.maxCallsPerHour} calls per hour, ${s.maxCallsPerDay} per day (limit in settings); waits once a usage window is ${s.targetUsage}% full` };
      this.logPace();
      return;
    }
    if (!s.adaptive) { this.pace = { ...pace, source: 'fixed', reason: 'Automatic pacing is off; the fixed limits in settings apply' }; return; }
    if (!force && Date.now() - this.quotaCheckedAt < 10 * 60_000) return;
    this.quotaCheckedAt = Date.now();
    const cred = await this.ai.quotaCredential();
    const read = cred ? await fetchQuota(cred.baseUrl, cred.apiKey) : { quota: null, error: 'no model key' };
    this.quota = read.quota;
    const quota = read.quota;
    if (!quota) {
      const rate = blindRate(s.targetUsage);
      this.pace = { rate, ratio: null, source: 'estimate', updatedAt: new Date().toISOString(), reason: `OpenCode Go quota could not be read (${read.error}); cautious estimated pace from the plan limits: ${rate} calls per hour. Waits if the provider reports a limit.` };
      this.logPace();
      return;
    }
    this.meter = updateMeter(this.meter, quota, this.totalCalls);
    // Cost per call comes from the ledger first (real tokens × list price); without a ledger or with too few samples,
    // the account-wide percentage measurement (rough, it also charges client usage to the brain: it came out 3–8 times too high)
    const fromLedger = await this.ledgerCost().catch(() => null);
    const usdPerCall = fromLedger ?? this.meter.usdPerCall;
    const plan = planPace(quota, s.targetUsage, usdPerCall, Date.now(), 2, MAX_BRAIN_RATE, fromLedger ? 'ledger' : undefined);
    // A quota pause stops both tiers; it is lifted on the next read (e.g. if the share was raised)
    this.quotaPause = plan.pauseUntil ? Math.max(this.quotaPause, plan.pauseUntil) : 0;
    const rate = plan.pauseUntil ? pace.rate : plan.rate;
    this.pace = { rate, ratio: Math.round((rate / 20) * 100) / 100, source: 'api', updatedAt: new Date().toISOString(), reason: plan.reason, usdPerHour: plan.usdPerHour, usdPerCall, limiting: plan.limiting };
    this.logPace();
    await this.store.putSecret('memory-ai', 'pace', encrypt(JSON.stringify({ pace: this.pace, meter: this.meter, totalCalls: this.totalCalls }))).catch(() => undefined);
  }

  /**
   * Real cost per call, from the model ledger: pool cost of the last 24 hours ÷ successful calls.
   * The ledger uses list prices; the billed amount can be slightly higher, so a 25% safety margin
   * is added (measured: ledger ~$0.00055, quota deltas ~$0.0006). Not used with fewer than 30
   * successful calls. In a window that reached the target share, the pause looks at the account's real
   * percentage; the share is not exceeded even if the cost is underestimated.
   */
  private async ledgerCost(): Promise<number | null> {
    const s = await this.memory.storage();
    if (!s) return null;
    const r = await s.ledger.recentCost(86_400_000);
    return r.ok >= 30 && r.poolUsd > 0 ? (r.poolUsd / r.ok) * 1.25 : null;
  }

  /** Writes to the server log when the pace changes (source, a rate difference above 10%, or once an hour) */
  private logged: { source: string; rate: number; at: number } | null = null;
  private logPace(): void {
    const p = this.pace;
    if (!p) return;
    const l = this.logged;
    if (l && l.source === p.source && Math.abs(p.rate - l.rate) < l.rate * 0.1 && Date.now() - l.at < 3_600_000) return;
    this.logged = { source: p.source, rate: p.rate, at: Date.now() };
    console.log(`[memory-ai] pace (${p.source}): ${p.rate} calls per hour — ${p.reason}`);
  }

  /** Current hourly rate and the time between two calls; in automatic mode the fixed limits are not used */
  private limits(s: AiSettings): { perHour: number; perDay: number; intervalMs: number; jobsPerTick: number; paced: boolean } {
    // ChatGPT: the hourly limit in settings is spread evenly (no dollar budget and no quota endpoint)
    if (s.provider === 'chatgpt') return { perHour: s.maxCallsPerHour, perDay: s.maxCallsPerDay, intervalMs: Math.max(15_000, 3_600_000 / s.maxCallsPerHour), jobsPerTick: 1, paced: true };
    if (s.adaptive) {
      const perHour = this.pace && this.pace.source !== 'fixed' ? this.pace.rate : blindRate(s.targetUsage);
      return { perHour, perDay: Infinity, intervalMs: Math.max(15_000, 3_600_000 / perHour), jobsPerTick: Math.min(4, Math.max(1, Math.ceil(perHour / 60))), paced: true };
    }
    return { perHour: s.maxCallsPerHour, perDay: s.maxCallsPerDay, intervalMs: s.intervalMinutes * 60_000, jobsPerTick: 1, paced: false };
  }

  /** Effective review days (the brain and the panel use the same value): days in settings ÷ capacity, at least 1 */
  private effectiveReviewDays(s: AiSettings): number {
    return Math.max(1, Math.round(s.reviewDays / this.capacity()));
  }

  /**
   * Refresh interval (days) of an unchanged theme/area summary: the review days in settings, not divided
   * by capacity. A summary whose membership changed (overlap < 80%) or that is not grounded in the members'
   * current text is refreshed without waiting. This interval used to be divided by capacity too (1 day with a
   * wide budget): 1,200 themes were re-summarized 1-3 times a day, and each summary left a new summary row and
   * one edge per member (~1,250 edges per hour; nearly all of the growth in the edge table).
   */
  private summaryDays(reviewDays: number): number {
    return Math.max(reviewDays, this.settingsCache?.reviewDays ?? reviewDays);
  }

  /** When the budget allows more than 20 calls per hour, extra work (bridges, more frequent re-review) opens up; 1 = normal */
  private capacity(): number {
    return this.pace?.source === 'api' && this.pace.ratio ? Math.max(1, Math.min(8, this.pace.ratio)) : 1;
  }
  /** Eval set and past eval runs */
  readonly evals: EvalStore;
  private lastEvalAt = 0;
  /** Knowledge documents are set up after memory; supplied later for linking and cleanup */
  attachKnowledge(knowledge: KnowledgeService): void {
    this.knowledge = knowledge;
    this.ai.knowledge = knowledge;
  }

  /**
   * The Vault items and knowledge documents closest to the focus entry (at most 3 of each).
   * Only public metadata is read from the Vault. Without a semantic model it falls back to word overlap.
   */
  async linkCandidates(seed: MemoryEntry): Promise<LinkCandidates> {
    const empty: LinkCandidates = { vault: [], docs: [] };
    const s = await this.settings.get();
    if (!s.autoLink) return empty;
    const have = new Set(seed.tags);
    const vaultItems = (await this.vault.list().catch(() => [])).filter((v) => !v.broken && !have.has(`vault:${v.id}`)).slice(0, 300);
    const docs = ((await this.knowledge?.all().catch(() => [])) ?? []).filter((d) => d.enabled && !have.has(`doc:${d.slug}`)).slice(0, 200);
    if (!vaultItems.length && !docs.length) return empty;
    const seedText = `${seed.text} ${seed.project ?? ''}`;
    const words = (t: string) => new Set(t.toLocaleLowerCase('tr-TR').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
    const seedWords = words(seedText);
    const lexical = (t: string) => { const w = words(t); let c = 0; for (const x of w) if (seedWords.has(x)) c++; return c / Math.max(1, Math.min(w.size, seedWords.size)); };
    const sameProject = (p: string | null) => !!p && !!seed.project && p.toLowerCase() === seed.project.toLowerCase();
    let semantic = true;
    let base: ArrayLike<number> = [];
    try {
      base = await this.memory.semantic.embed('query', seedText);
    } catch {
      semantic = false;
    }
    const score = async (id: string, version: string, text: string, project: string | null): Promise<number> => {
      if (!semantic) return lexical(text) + (sameProject(project) ? 0.3 : 0);
      return cosine(base, await this.memory.semantic.embed('passage', text, id, version)) + (sameProject(project) ? 0.05 : 0);
    };
    // The threshold depends on the model (with e5, unrelated short texts can reach ~0.90; with bge-m3 ~0.45);
    // the candidate list is kept narrow, the model makes the final call with a confidence score
    const min = semantic ? embedProfile().thresholds.link : 0.34;
    const rank = async <T>(items: T[], f: (x: T) => [string, string, string, string | null]) => {
      const scored: Array<{ x: T; score: number }> = [];
      for (const x of items) { const [id, version, text, project] = f(x); scored.push({ x, score: await score(id, version, text, project) }); }
      return scored.sort((a, b) => b.score - a.score);
    };
    const v = await rank(vaultItems, (it) => [`vault:${it.id}`, it.updatedAt, `${it.title} ${it.type} ${it.project ?? ''} ${it.category ?? ''} ${it.tags.filter((t) => !t.includes(':')).join(' ')}`, it.project]);
    const d = await rank(docs, (doc) => [`doc:${doc.slug}`, String(doc.version), `${doc.title} ${doc.description} ${doc.project ?? ''} ${doc.tags.filter((t) => !t.includes(':')).join(' ')}`, doc.project]);
    return {
      vault: v.filter((r) => r.score >= min).slice(0, 3).map(({ x }) => ({ id: x.id, title: x.title, type: x.type, project: x.project, category: x.category })),
      docs: d.filter((r) => r.score >= min).slice(0, 3).map(({ x }) => ({ slug: x.slug, title: x.title, kind: x.kind, description: x.description, project: x.project })),
    };
  }

  /** Has the model review the oldest entry that has not been used for a long time (at most one entry per tick) */
  async reviewStale(): Promise<StaleReviewResult | null> {
    const s = await this.settings.get();
    if (!s.enabled || !s.staleDelete || !s.allowDelete) return null;
    // A candidate that recently hit a model error is skipped; the next one is reviewed
    const candidate = (await this.memory.staleCandidates(s.staleDays, 5)).find((c) => !this.skipping(`stale:${c.entry.key}`, String(c.entry.revision)));
    if (!candidate) return null;
    const all = await this.memory.all();
    let neighbours: MemoryEntry[];
    try {
      neighbours = (await this.memory.semantic.neighbours(candidate.entry, all, 3)).map((n) => n.entry);
    } catch {
      neighbours = (await this.memory.contextFor(candidate.entry.text, 2400)).filter((e) => e.key !== candidate.entry.key).slice(0, 3);
    }
    const started = Date.now();
    const result = await this.ai.reviewStale(candidate, neighbours);
    if (result.model && result.decision !== 'skip') this.countCall();
    await this.record('stale', result.decision !== 'skip', result.model, result, Date.now() - started);
    return result;
  }

  /** Legacy blob (`memory-ai/history`): the latest 100 events, 40,000 characters */
  private async legacyHistory(): Promise<AiEvent[]> {
    const row = await this.store.getSecret('memory-ai', 'history');
    if (!row) return [];
    const raw = decrypt(row.value);
    return JSON.parse(raw.startsWith('gzip:') ? gunzipSync(Buffer.from(raw.slice(5), 'base64')).toString() : raw);
  }

  private historyCache: { at: number; value: AiEvent[] } | null = null;

  /**
   * Brain events, newest first (at most 100). With storage v3 they are `ai-event` evidence rows (kept
   * without limit); until the migration is applied they are merged with the events in the legacy blob. 10 s cache.
   */
  async history(): Promise<AiEvent[]> {
    const s = await this.memory.storage();
    if (!s) return this.legacyHistory();
    if (this.historyCache && Date.now() - this.historyCache.at < 10_000) return this.historyCache.value;
    const value = await this.historySince(0, 100);
    this.historyCache = { at: Date.now(), value };
    return value;
  }

  /** Brain events after `since` (ms), newest first */
  private async historySince(since: number, limit: number): Promise<AiEvent[]> {
    const s = await this.memory.storage();
    if (!s) return (await this.legacyHistory()).filter((h) => Date.parse(h.at) > since).slice(0, limit);
    const out: AiEvent[] = [];
    for (const row of await s.episodes.list([W.eq('kind', 'ai-event'), ...(since ? [W.gt('occurredAt', new Date(since).toISOString())] : [])], { order: 'desc', limit })) {
      try {
        out.push(JSON.parse((await s.episodes.open(row)).body) as AiEvent);
      } catch {
        /* an unreadable event is skipped */
      }
    }
    if (s.legacyMerge) {
      const seen = new Set(out.map((e) => e.id));
      for (const e of await this.legacyHistory().catch(() => [] as AiEvent[])) if (!seen.has(e.id) && Date.parse(e.at) > since) out.push(e);
    }
    return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }

  async record(operation: string, ok: boolean, model: string | null, detail: unknown, ms = 0) {
    const s = await this.memory.storage();
    if (s) {
      // v3: each event is its own evidence row (no 100 events / 16 KB limit); a failed write does not stop the brain
      const event: AiEvent = { id: randomUUID(), at: new Date().toISOString(), operation, ok, model, ms,
        detail: JSON.parse(JSON.stringify(detail ?? null, (_k, v) => typeof v === 'string' ? redactSecrets(v).text : v)) };
      this.historyCache = null;
      await s.episodes.append({ kind: 'ai-event', source: 'brain', actor: `brain:${operation}`, body: JSON.stringify(event), meta: { operation, ok, model, ms }, state: 'na', occurredAt: event.at }).catch(() => undefined);
      return;
    }
    const job = this.queue.then(async () => {
      const rows = await this.legacyHistory();
      rows.unshift({ id: randomUUID(), at: new Date().toISOString(), operation, ok, model, ms,
        detail: JSON.parse(JSON.stringify(detail, (_k, v) => typeof v === 'string' ? redactSecrets(v).text : v)) });
      // Bound storage; newest events remain visible across deploys.
      while ((JSON.stringify(rows).length > 40000 || rows.length > 100) && rows.length > 1) rows.pop();
      const encode = () => encrypt('gzip:' + gzipSync(JSON.stringify(rows)).toString('base64'));
      let value = encode();
      while (value.length > 16000 && rows.length > 1) { rows.pop(); value = encode(); }
      if (value.length > 16000) { rows[0]!.detail = { message: 'Operation recorded; the details exceeded the storage limit.' }; value = encode(); }
      await this.store.putSecret('memory-ai', 'history', value);
    });
    this.queue = job.catch(() => undefined);
    return job;
  }
  private async lastRun() {
    const row = await this.store.getSecret('memory-ai', 'last-run');
    return row ? Number(decrypt(row.value)) : 0;
  }
  private async markRun() { await this.store.putSecret('memory-ai', 'last-run', encrypt(String(Date.now()))); }
  async scanState(): Promise<{cursor: string; cycles: number; reviewed: number; completedHash?: string}> {
    const row = await this.store.getSecret('memory-ai', 'scan');
    return row ? JSON.parse(decrypt(row.value)) : {cursor: '', cycles: 0, reviewed: 0};
  }
  async scanBatch() {
    const state = await this.scanState();
    const all = [...await this.memory.all()].sort((a,b) => a.key.localeCompare(b.key));
    const remaining = all.filter(e => e.key.localeCompare(state.cursor) > 0);
    const seeds = (remaining.length ? remaining : all).slice(0, 1);
    const selected = new Map<string, MemoryEntry>(seeds.map(e => [e.key, e]));
    for (const seed of seeds) {
      const related = await this.memory.contextFor(seed.text + ' ' + (seed.project ?? '') + ' ' + seed.tags.join(' '), 8000);
      for (const e of related.filter(e => e.key !== seed.key).slice(0, 2)) selected.set(e.key, e);
      // Retrieval can return only the seed when the local index is sparse.
      // Keep same-project and explicitly linked records available to the model
      // so an empty semantic hit does not become an empty organization pass.
      const sameProject = seed.project
        ? all.filter(e => e.key !== seed.key && e.project === seed.project).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))
        : [];
      const linked = all.filter(e => seed.tags.some(tag => tag === `related:${e.key}` || tag === `merged-into:${e.key}`));
      for (const e of [...sameProject, ...linked].slice(0, 2)) selected.set(e.key, e);
      // Semantically closest entries: the strongest candidates for linking/merging
      const semantic = await this.memory.semantic.neighbours(seed, all, 2).catch(() => []);
      for (const { entry, score } of semantic) if (score >= embedProfile().thresholds.neighbour) selected.set(entry.key, entry);
    }
    const entries: MemoryEntry[] = []; let size = 0;
    for (const entry of selected.values()) { const length = JSON.stringify(entry).length; if (size + length <= 3200) {entries.push(entry); size += length;} }
    const finished = seeds.length > 0 && seeds.at(-1)?.key === all.at(-1)?.key;
    return {entries, seeds, next: {cursor: finished ? '' : seeds.at(-1)?.key ?? '', cycles: state.cycles + Number(finished), reviewed: state.reviewed + seeds.length}};
  }
  /** Explicitly requested rollout: enable the background brain once, preserve later choices. */
  async activateBackgroundOnce() {
    const done = !!(await this.store.getSecret('memory-ai', 'brain-v2'));
    if (done) return;
    await this.settings.save({...await this.settings.get(), enabled: true, automatic: true});
    await this.store.putSecret('memory-ai', 'last-run', encrypt('0'));
    await this.store.putSecret('memory-ai', 'brain-v2', encrypt('enabled'));
    await this.record('settings', true, null, {message: 'Second-brain background scan enabled.'});
  }
  /**
   * One-time switch for a brain that runs continuously as memory grows (thousands of entries):
   * the old default 60-minute interval drops to a budget-limited interval of a few minutes.
   * A value the user chose later is kept.
   */
  async activateContinuousOnce() {
    if (await this.store.getSecret('memory-ai', 'brain-v3')) return;
    const s = await this.settings.get();
    if (s.intervalMinutes === 60) await this.settings.save({ ...s, intervalMinutes: 3 });
    await this.store.putSecret('memory-ai', 'brain-v3', encrypt('enabled'));
    await this.record('settings', true, null, { message: 'Continuous organizing enabled: at most ' + s.maxCallsPerHour + ' model calls per hour and ' + s.maxCallsPerDay + ' per day; no model is called for unchanged entries.' });
  }

  /**
   * Runs once: set the pace automatically from the OpenCode Go quota and keep the
   * background always on. If it is turned off in the panel later, it is not touched again.
   */
  async activateAdaptiveOnce() {
    if (await this.store.getSecret('memory-ai', 'brain-v4')) return;
    const s = await this.settings.get();
    // Without a model key (fresh install) the background is not turned on; only automatic pacing is selected
    const ready = !!(await this.ai.quotaCredential().catch(() => null));
    if (!s.adaptive || (ready && !s.automatic)) await this.settings.save({ ...s, adaptive: true, automatic: s.automatic || ready });
    await this.store.putSecret('memory-ai', 'brain-v4', encrypt('enabled'));
    await this.record('settings', true, null, { message: 'The pace is set automatically: the hourly rate is computed from the remaining OpenCode Go monthly budget, and the background stays on. The fixed interval and call limits are not used in automatic mode.' });
  }

  /**
   * Runs once (`brain-v7`): the background share drops from the old default 80% to 40%,
   * and the fixed hourly limit from 20 to 15. OpenCode Go is built for coding agents; if memory work used
   * most of the pool, the account would be at risk. A value the owner set by hand (different from the default) is kept.
   */
  async activateBudgetOnce() {
    if (await this.store.getSecret('memory-ai', 'brain-v7')) return;
    const s = await this.settings.get();
    const next = { ...s, targetUsage: s.targetUsage === 80 ? 40 : s.targetUsage, maxCallsPerHour: s.maxCallsPerHour === 20 ? 15 : s.maxCallsPerHour };
    if (next.targetUsage !== s.targetUsage || next.maxCallsPerHour !== s.maxCallsPerHour) await this.settings.save(next);
    await this.store.putSecret('memory-ai', 'brain-v7', encrypt('enabled'));
    // Recompute the pace with the new share right away
    this.quotaCheckedAt = 0;
    await this.record('settings', true, null, { message: `Budget plan: background share ${next.targetUsage}%, at most ${next.adaptive ? MAX_BRAIN_RATE : next.maxCallsPerHour} calls per hour (the brain waits once the account's total usage reaches the share).` });
  }

  async view() {
    const settings = await this.settings.get();
    const keys = (await this.vault.list({ type: 'api_key' })).map(k => ({ id: k.id, title: k.title }));
    const history = await this.history();
    const last = await this.lastRun();
    const all = await this.memory.all(true);
    // Same effective review days as the brain: with a wide budget (capacity), a fraction of the days in settings
    await this.refreshPace().catch(() => undefined);
    const reviewDays = this.effectiveReviewDays(settings);
    const queue = await this.memory.reviewQueue(reviewDays).catch(() => ({ next: null, pending: 0, due: 0 }));
    const clusters = await this.memory.clusters().catch(() => []);
    // Theme/area summaries are refreshed on the interval not divided by capacity (see summaryDays)
    const cutoff = Date.now() - Math.max(reviewDays, settings.reviewDays) * 86_400_000;
    const journalStats = await this.journal.stats().catch(() => ({ pending: 0, oldestAt: null, dropped: 0, dead: 0 }));
    const themeStats = { themes: clusters.filter((c) => c.theme).length, themesPending: clusters.filter(({ cluster, theme, overlap }) => cluster.members.length >= 3 && (!theme || overlap < 0.8 || Date.parse(theme.updatedAt) < cutoff)).length };
    const now = Date.now();
    const recent = this.calls.filter((t) => now - t < 86_400_000);
    const lim = this.limits(settings);
    const iso = (t: number) => (t > now ? new Date(t).toISOString() : null);
    const { routine, heavy } = this.health;
    // One line in the panel: the latest ongoing wait (quota or a tier); details under `backoff`
    const latest = Math.max(this.quotaPause, routine.backoffUntil, heavy.backoffUntil);
    // Next job: the tier that is ready first
    const resume = Math.max(this.quotaPause, Math.min(routine.backoffUntil, heavy.backoffUntil));
    const wait = Math.max(resume - now, this.budgetWait(settings), last ? last + lim.intervalMs - now : 0, 0);
    const problems = [routine.problem && (heavy.problem ? `routine jobs: ${routine.problem}` : routine.problem), heavy.problem && `heavy jobs: ${heavy.problem}`].filter(Boolean).join(' · ');
    const v3 = await this.storageView().catch(() => ({}));
    return { settings, keys, history, deleted: (await this.memory.deleted()).slice(0, 100), running: this.running, scan: await this.scanState(), activeCount: (await this.memory.all()).length, archivedCount: all.filter(e => e.tags.some(t => t.startsWith('merged-into:'))).length, ...v3,
      brain: { pending: queue.pending, due: queue.due, callsLastHour: recent.filter((t) => now - t < 3_600_000).length, callsLastDay: recent.length, backoffUntil: iso(latest), lastProblem: problems || null,
        backoff: { routine: iso(routine.backoffUntil), heavy: iso(heavy.backoffUntil), quota: iso(this.quotaPause), compactUntil: iso(this.compactUntil) },
        vectors: this.memory.semantic.size, semantic: semanticStatus(), resources: resourceGuard.check(), reviewsPending: await this.reviews.count().catch(() => 0), approval: this.approvalView(settings), ...themeStats, journalPending: journalStats.pending, journalDead: journalStats.dead,
        pace: this.pace ? { ...this.pace, perHour: lim.perHour, intervalSec: Math.round(lim.intervalMs / 1000), reviewDays, bridgeEveryDays: Math.round((7 / this.capacity()) * 10) / 10 } : null,
        quota: this.quota ? this.quota.windows.map((w) => ({ name: w.name, percent: w.percent, resetsAt: w.resetsAt, blocked: w.blocked })) : null,
        ...(await this.intelligence().catch(() => ({}))),
        bench: { running: this.benchRunning, result: await this.benchResult() },
        repair: await this.repairResult(),
        chatgpt: await this.chatGptView(),
        profile: await this.profileView().catch(() => null),
        prune: await this.pruneReport().then((r) => (r ? { at: r.at, exact: r.exact, near: r.near, requeued: r.requeued, tiers: r.tiers, note: r.note ?? null } : null)).catch(() => null) },
      nextRun: settings.automatic && settings.enabled ? new Date(now + wait).toISOString() : null };
  }
  /** Panel: core profile (a stale one stays out of the instructions; the brain re-summarizes it) */
  private async profileView(): Promise<{ summary: string; members: number; updatedAt: string; model: string | null; fresh: boolean } | null> {
    const p = await this.memory.profile();
    if (!p) return null;
    return { summary: p.summary, members: p.members.length, updatedAt: p.updatedAt, model: p.model, fresh: !!(await this.memory.freshProfile()) };
  }

  /**
   * Panel: whether cross-family approval is possible. Unless the routine and the (effective) heavy model are
   * definitely from different families, destructive proposals stay unapproved and land in the review queue.
   */
  private approvalView(s: AiSettings): { routine: { model: string; family: string }; heavy: { model: string; family: string }; cross: boolean } {
    if (s.provider === 'chatgpt') {
      // On ChatGPT both tiers are OpenAI models: no cross-family approval, destructive proposals go to the queue
      const routine = s.chatgptModel || CHATGPT_AUTO, heavyGpt = s.chatgptHeavyModel || routine;
      return { routine: { model: routine, family: 'openai' }, heavy: { model: heavyGpt, family: 'openai' }, cross: false };
    }
    const chosen = s.heavyModel?.trim();
    const heavy = chosen && !DEPRECATED.has(chosen) ? chosen : s.model;
    return { routine: { model: s.model, family: modelFamily(s.model) }, heavy: { model: heavy, family: modelFamily(heavy) }, cross: differentFamily(s.model, heavy) };
  }

  private storageCache: { at: number; value: Record<string, unknown> } | null = null;

  /** Panel: storage v3 status, model ledger summary and the pending ingest queue (60 s cache) */
  private async storageView(): Promise<Record<string, unknown>> {
    const s = await this.memory.storage();
    if (!s) return { storage: { mode: 'legacy', active: false } };
    if (this.storageCache && Date.now() - this.storageCache.at < 60_000) return this.storageCache.value;
    const [ledger, ingest, lock, dead, migration, schema] = await Promise.all([
      s.ledger.summary().catch(() => null), countIngest(s).catch(() => null), s.lock.status().catch(() => null), s.jobs.dead(50).catch(() => []),
      s.migrator().payload().then((p) => p.payload).catch(() => null), s.rows.get('jobs', 'schema-v3').catch(() => null),
    ]);
    const integrity = unpackJson<{ integrity?: Record<string, unknown> }>(schema?.payload, {}).integrity ?? null;
    const value = {
      storage: { mode: s.settings.mode, active: true, hold: s.settings.hold, writerId: s.writerId, legacyMerge: s.legacyMerge, lock,
        migration: migration ? { state: migration.state, firstCleanAt: migration.firstCleanAt ?? null, appliedAt: migration.appliedAt ?? null, issueCounts: migration.issueCounts ?? null, reportHash: migration.reportHash ?? null } : null,
        integrity },
      ledger, ingest, jobsDead: dead,
    };
    this.storageCache = { at: Date.now(), value };
    return value;
  }

  /** Panel: eval, areas, verification, reflection and insight status */
  private intelCache: { at: number; value: Awaited<ReturnType<MemoryAiControl['computeIntelligence']>> } | null = null;
  async intelligence() {
    if (this.intelCache && Date.now() - this.intelCache.at < 30_000) return this.intelCache.value;
    const value = await this.computeIntelligence();
    this.intelCache = { at: Date.now(), value };
    return value;
  }

  private async computeIntelligence() {
    const cases = await this.evals.cases();
    const runs = await this.evals.runs();
    const areas = await this.memory.areas().catch(() => []);
    const log = await this.verifyLog();
    const all = await this.memory.all(true);
    const count = (p: string) => all.filter((e) => e.tags.some((t) => t.startsWith(p))).length;
    const digests = await this.digests();
    return {
      eval: { cases: cases.length, auto: cases.filter((c) => c.source === 'auto').length, panel: cases.filter((c) => c.source === 'panel').map((c) => ({ id: c.id, question: c.question, keys: c.keys })), last: runs.at(-1) ?? null, trend: runs.slice(-14).map((r) => ({ at: r.at, recall5: r.recall5, inContext: r.inContext, mrr: r.mrr })) },
      areas: { count: areas.length, summarized: areas.filter((a) => a.stored).length },
      verify: { verified: count('verified:'), disputed: count('disputed:'), unverified: count('unverified:'), recent: log.slice(0, 10) },
      history: { superseded: all.filter((e) => e.tags.some((t) => t.startsWith('superseded-by:'))).length, typed: all.filter((e) => e.tags.some((t) => t.startsWith('rel:'))).length },
      reflection: { latest: digests[0] ?? null, insights: all.filter((e) => e.category === 'insight' && !isArchived(e)).map((e) => ({ key: e.key, text: e.text, updatedAt: e.updatedAt })) },
      passive: (() => {
        const list = all.filter((e) => !isArchived(e) && isPassive(e));
        return { total: list.length, compacted: list.filter(isCompacted).length, waiting: list.filter((e) => !isCompacted(e) && e.text.length > COMPACT_MIN_SOURCE).length };
      })(),
      hints: await this.memory.hints.load().then(() => {
        const live = all.filter((e) => !isArchived(e) && e.category !== 'insight');
        return { ready: this.memory.hints.count(live), total: live.length };
      }),
    };
  }

  async save(raw: unknown) {
    const id = (raw as AiSettings)?.vaultId;
    if (id) { const item = await this.vault.get(id); if (item.type !== 'api_key' || !item.fields.key) throw new MemoryError('Pick a Vault item that holds an API key.'); }
    const before = await this.settings.get();
    if ((raw as AiSettings)?.provider === 'chatgpt' && before.provider !== 'chatgpt') {
      // Switching to ChatGPT without being signed in would make every brain call fail
      const st = await this.chatGptAccount().status(true);
      if (!st.installed) throw new MemoryError(st.detail, 409);
      if (!st.loggedIn) throw new MemoryError('Sign in with your ChatGPT account first (Images page in the panel; the same session is used).', 409);
      if (st.method !== 'chatgpt') throw new MemoryError('The Codex CLI is signed in with another method, not a ChatGPT account; sign in again with ChatGPT from the Images page.', 409);
    }
    const settings = await this.settings.save(raw);
    if (settings.provider !== before.provider) {
      // The new provider does not inherit the old one's backoff or quota pause
      for (const tier of ['routine', 'heavy'] as const) this.health[tier] = { failures: 0, backoffUntil: 0, timeouts: 0, problem: '' };
      this.quotaPause = 0;
      this.quotaCheckedAt = 0;
      console.log(`[memory-ai] model provider: ${before.provider} → ${settings.provider}`);
      await this.refreshPace(true).catch(() => undefined);
    }
    await this.markRun();
    await this.record('settings', true, settings.model, { ...settings });
    return settings;
  }
  /**
   * Applies a proposal from the review queue with the owner's approval. If one of the entries changed or
   * validation fails, 409 and the proposal stays in the queue; on success it leaves the queue.
   */
  async applyReview(id: string): Promise<{ item: ReviewItem; result: Record<string, unknown>; partial: boolean; message: string; warning?: string }> {
    if (!REVIEW_ID.test(id)) throw new MemoryError('Invalid review proposal id', 400);
    const started = Date.now();
    const done = await this.reviews.take(id, (item) => this.ai.applyReviewed(item));
    if (!done) throw new MemoryError('Review proposal not found', 404);
    this.intelCache = null;
    // A partially applied merge does not count as success: which entries changed is stated explicitly
    const partial = done.value.partial === true;
    const changed = [...new Set(((done.value.changes ?? []) as Array<{ after: MemoryEntry }>).map((c) => c.after.key))];
    const untouched = [...new Set(done.item.involved.map((e) => e.key))].filter((k) => !changed.includes(k));
    const message = partial
      ? `Proposal partially applied: only ${changed.join(', ') || 'no entry'} changed${untouched.length ? `; ${untouched.join(', ')} unchanged` : ''} (${String(done.value.reason ?? 'the write did not complete')}). The previous states are in the version history; check the entries.`
      : 'Proposal applied with owner approval.';
    // Source tags stay the same as on the brain's own paths (e.g. the merge version is "merge"); the owner approval is written to the history and the evidence
    await this.record('review', !partial, null, { job: 'review', decision: partial ? 'partial' : 'apply', by: 'owner (panel approval)', review: id, mode: done.item.mode, proposer: done.item.proposer, note: message, ...(done.warning ? { warning: done.warning } : {}), actions: [done.value] }, Date.now() - started).catch(() => undefined);
    if (partial) console.warn(`[memory-ai] review proposal partially applied (${id}): changed ${changed.join(', ') || '-'}`);
    return { item: done.item, result: done.value, partial, message, ...(done.warning ? { warning: done.warning } : {}) };
  }

  /**
   * Discards the proposal: the entries were never changed, only the proposal leaves the queue. Its fingerprint
   * is remembered: if the brain makes the same proposal again, the approver is not called and the proposal does
   * not come back to the queue.
   */
  async discardReview(id: string): Promise<{ item: ReviewItem; warning?: string }> {
    if (!REVIEW_ID.test(id)) throw new MemoryError('Invalid review proposal id', 400);
    const done = await this.reviews.discard(id);
    if (!done) throw new MemoryError('Review proposal not found', 404);
    const keys = [...new Set(done.item.involved.map((e) => e.key))];
    await this.record('review', true, null, { job: 'review', decision: 'discard', by: 'owner (panel)', review: id, mode: done.item.mode, message: `Proposal discarded (${done.item.action.action}: ${keys.join(', ')}); no entry was changed, and the same proposal will not be made again.`, ...(done.warning ? { warning: done.warning } : {}) }).catch(() => undefined);
    return { item: done.item, ...(done.warning ? { warning: done.warning } : {}) };
  }

  async restore(id: string) {
    const entry = await this.memory.restoreDeleted(id);
    await this.record('restore', true, null, {message: 'Deleted entry restored', key: entry.key});
    return {entry};
  }
  async credential() {
    const s = await this.settings.get();
    const key = s.vaultId ? await this.vault.get(s.vaultId) : (await this.vault.list({ type: 'api_key' })).find(k => k.title.toLowerCase() === 'opencode go');
    if (!key?.fields.key) throw new MemoryError('Pick an API key from the Vault.');
    return { s, key: key.fields.key };
  }
  async models() {
    if ((await this.settings.get()).provider === 'chatgpt') return (await this.chatGptModels()).map((m) => m.id);
    const { s, key } = await this.credential();
    const r = await fetch(s.baseUrl + '/models', { headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new MemoryError(`Could not fetch the model list (HTTP ${r.status}). You can enter the model name by hand.`);
    const body = await r.json() as { data?: { id: string }[] };
    return (body.data ?? []).map(m => m.id).filter(x => typeof x === 'string').sort();
  }
  // ---------------------------------------------------------------- model benchmark

  private benchRunning = false;

  async benchResult(): Promise<BenchResult | null> {
    const row = await this.store.getSecret('memory-ai', 'model-bench').catch(() => null);
    try { return row ? JSON.parse(decrypt(row.value)) : null; } catch { return null; }
  }

  /**
   * Tries the OpenCode Go models on a benchmark that resembles the brain's tasks; with `apply`, writes the best
   * routine and heavy model to the settings. Takes a long time (minutes); the caller does not have to wait.
   */
  async runModelBench(apply: boolean, opts: BenchOptions = {}): Promise<BenchResult> {
    if (this.benchRunning) throw new MemoryError('The model benchmark is already running.', 409);
    if ((await this.settings.get()).provider === 'chatgpt') throw new MemoryError('The model benchmark is for OpenCode Go models; with the ChatGPT provider, pick the model in the ChatGPT section.', 409);
    this.benchRunning = true;
    const started = Date.now();
    try {
      const { s, key } = await this.credential();
      const available = await this.models();
      const result = await withWrite({ operation: 'bench', actor: 'brain:bench' }, () => benchModels({ apiKey: key, endpoint: s.baseUrl + '/chat/completions', onAttempt: this.ai.ledgerHook('bench', 'bench') }, available, (input, init) => fetch(input, init), 4, opts));
      // Only benchmark calls that returned a valid response are counted
      for (const r of result.rows) for (let i = 0; i < r.valid; i++) this.countCall();
      await this.store.putSecret('memory-ai', 'model-bench', encrypt(JSON.stringify(result)));
      console.log(`[memory-ai] model benchmark: ${result.reason}`);
      if (apply && result.routine) {
        const cur = await this.settings.get();
        await this.settings.save({ ...cur, model: result.routine, heavyModel: result.heavy ?? '' });
        this.intelCache = null;
      }
      await this.record('model-bench', true, result.routine, { job: 'model-bench', applied: apply && !!result.routine, reason: result.reason, rows: result.rows }, Date.now() - started);
      return result;
    } catch (err) {
      await this.record('model-bench', false, null, { job: 'model-bench', message: (err as Error).message }, Date.now() - started);
      throw err;
    } finally {
      this.benchRunning = false;
    }
  }

  /**
   * Runs once: benchmark the models and pick the best. Does not delay startup. `brain-v6`:
   * an earlier benchmark could pick a model that was later excluded as the heavy model; it runs once more with
   * the current candidate list, pool multiplier and time budget.
   */
  async activateModelBenchOnce(): Promise<void> {
    if (await this.store.getSecret('memory-ai', 'brain-v6')) return;
    if (!(await this.ai.quotaCredential().catch(() => null))) return;
    // The flag is set once the benchmark succeeds: if it is interrupted, it is retried on the next start
    setTimeout(() => {
      void this.runModelBench(true)
        .then(() => this.store.putSecret('memory-ai', 'brain-v6', encrypt('enabled')))
        .catch((err: Error) => console.warn('[memory-ai] model benchmark failed:', err.message));
    }, 60_000).unref();
  }

  // ---------------------------------------------------------------- automatic model repair

  private repairRunning = false;
  /** The provider rejected the model name: the model list is checked on the next tick (not a model call) */
  private modelCheckDue = false;

  /** Last repair record; read on every tick, so it is kept in memory */
  private repairCache: RepairRecord | null | undefined;

  async repairResult(): Promise<RepairRecord | null> {
    if (this.repairCache !== undefined) return this.repairCache;
    const row = await this.store.getSecret('memory-ai', 'model-repair').catch(() => null);
    try { this.repairCache = row ? JSON.parse(decrypt(row.value)) as RepairRecord : null; } catch { this.repairCache = null; }
    return this.repairCache;
  }

  /**
   * Every tick looks for a broken tier (without calling a model): REPAIR_FAILURES consecutive provider errors
   * (quota and auth errors excluded: switching models does not fix them) or a model whose name was rejected and
   * that is gone from the provider's list. If one is found, the repair starts in the background; the tick does not wait.
   */
  private async maybeRepairModels(s: AiSettings): Promise<void> {
    // Repair switches models among the OpenCode Go candidates; ChatGPT has a single provider and the subscription's model
    if (s.provider === 'chatgpt') return;
    if (this.repairRunning || this.benchRunning) return;
    const now = Date.now();
    const broken: Partial<Record<Tier, string>> = {};
    for (const tier of ['routine', 'heavy'] as const) {
      const h = this.health[tier];
      if (h.failures >= REPAIR_FAILURES && now >= this.quotaPause && !/HTTP (?:429|401|403)\b/.test(h.problem)) broken[tier] = `${h.failures} consecutive errors (${h.problem.slice(0, 90)})`;
    }
    if (this.modelCheckDue) {
      this.modelCheckDue = false;
      const available = await this.models().catch(() => null);
      if (available?.length) {
        const heavy = s.heavyModel?.trim() ?? '';
        if (!usableModel(s.model, available)) broken.routine = `${s.model} is not in the provider's model list`;
        if (heavy && !usableModel(heavy, available)) broken.heavy = `${heavy} is not in the provider's model list`;
      }
    }
    const last = await this.repairResult();
    const revisit = !!last?.revisitAt && now >= Date.parse(last.revisitAt);
    if (!Object.keys(broken).length && !revisit) return;
    if (last && Object.keys(broken).length && now - Date.parse(last.at) < (last.changed ? REPAIR_COOLDOWN_MS.changed : REPAIR_COOLDOWN_MS.unchanged)) return;
    this.repairRunning = true;
    void this.repairModels(broken)
      .catch((err: Error) => console.warn('[memory-ai] model repair failed:', err.message))
      .finally(() => { this.repairRunning = false; });
  }

  /**
   * Benchmarks the models again for the broken tier(s) and writes the working model to the settings. A healthy
   * tier keeps its model as long as it passes the benchmark; a model that failed in real jobs is only picked
   * again when there is no other candidate. With an empty `broken` (re-benchmark after a repair) the normal rules apply.
   */
  async repairModels(broken: Partial<Record<Tier, string>>): Promise<RepairRecord> {
    const before = await this.settings.get();
    const beforeHeavy = before.heavyModel?.trim() || null;
    const tiers = Object.keys(broken) as Tier[];
    const label = { routine: 'routine', heavy: 'heavy' } as const;
    const reason = tiers.length ? tiers.map((t) => `${label[t]}: ${broken[t]}`).join(' · ') : 'regular re-benchmark a week after the repair';
    // Today's model of the failing tier (when no heavy model is set, the routine model does the heavy jobs too)
    const failing = tiers.filter((t) => /^\d+ consecutive errors/.test(broken[t] ?? '')).map((t) => (t === 'heavy' ? beforeHeavy ?? before.model : before.model));
    const opts: BenchOptions = tiers.length
      ? { keep: { routine: broken.routine ? undefined : before.model, heavy: broken.heavy ? undefined : beforeHeavy ?? undefined }, avoid: failing }
      : {};
    console.log(`[memory-ai] model repair started — ${reason}`);
    const save = async (rec: RepairRecord) => {
      this.repairCache = rec;
      await this.store.putSecret('memory-ai', 'model-repair', encrypt(JSON.stringify(rec)));
      await this.record('model-repair', rec.ok, rec.to.routine, { job: 'model-repair', message: rec.changed ? `Model repaired: ${rec.note}` : rec.note, reason: rec.reason, from: rec.from, to: rec.to, changed: rec.changed }).catch(() => undefined);
      return rec;
    };
    const from = { routine: before.model, heavy: beforeHeavy };
    let result: BenchResult;
    try {
      result = await this.runModelBench(true, opts);
    } catch (err) {
      await save({ at: new Date().toISOString(), ok: false, reason, from, to: from, changed: false, note: `Benchmark could not run: ${(err as Error).message.slice(0, 160)}` });
      throw err;
    }
    const after = await this.settings.get();
    const to = { routine: after.model, heavy: after.heavyModel?.trim() || null };
    const changed = to.routine !== from.routine || to.heavy !== from.heavy;
    if (changed) {
      // The new model does not wait out the old one's backoff
      for (const tier of ['routine', 'heavy'] as const) if (broken[tier]) this.health[tier] = { failures: 0, backoffUntil: 0, timeouts: 0, problem: '' };
      if (this.lockBound) void this.memory.storageNow()?.lock.save();
    }
    const move = (a: string | null, b: string | null) => (a === b ? a ?? 'same as routine' : `${a ?? 'same as routine'} → ${b ?? 'same as routine'}`);
    const note = !result.routine ? 'No model passed the benchmark; settings unchanged (the provider may not be responding)'
      : changed ? `routine ${move(from.routine, to.routine)} · heavy ${move(from.heavy, to.heavy)}`
      : 'The current models passed the benchmark; no change needed';
    // If the model changed because of errors, a temporary slowdown must not become a permanent choice: regular benchmark after a week
    const revisitAt = changed && failing.length ? new Date(Date.now() + REPAIR_REVISIT_MS).toISOString() : null;
    console.log(`[memory-ai] model repair: ${note} — ${reason}`);
    return save({ at: new Date().toISOString(), ok: !!result.routine, reason, from, to, changed, note, revisitAt });
  }

  async test() {
    const started = Date.now();
    const current = await this.settings.get();
    if (current.provider === 'chatgpt') {
      // ChatGPT: the CLI's own error text is shown (not signed in, usage limit, model name …)
      const model = current.chatgptModel.trim() || CHATGPT_AUTO;
      try {
        const reply = await codexChat(this.chatGptAccount().cli, { model, messages: [{ role: 'user', content: 'Return only JSON {"ok":true}' }], json: true }, AbortSignal.timeout(120_000));
        if (reply.quota) this.noteQuota(reply.quota);
        await this.record('test', true, model, { message: 'ChatGPT connection OK', reply: reply.text.slice(0, 120), inputTokens: reply.inputTokens, outputTokens: reply.outputTokens }, Date.now() - started);
        return { message: `ChatGPT connection OK · ${model === CHATGPT_AUTO ? 'default model' : model} · ${Math.round((Date.now() - started) / 1000)} s`, ms: Date.now() - started };
      } catch (e) {
        const message = `ChatGPT did not respond: ${(e as Error).message.slice(0, 300)}`;
        await this.record('test', false, model, { message }, Date.now() - started);
        throw new MemoryError(message, 502);
      }
    }
    try {
      const { s, key } = await this.credential();
      const probe: ModelConfig = {apiKey: key, endpoint: s.baseUrl + '/chat/completions', model: s.model, session: 'test'};
      await requestModelJson(probe, [{role: 'user', content: 'Return only JSON {"ok":true}'}], fetch, value => value.ok === true);
      await this.record('test', true, probe.actualModel ?? s.model, { message: 'Connection OK', attempts: probe.attempts }, Date.now() - started);
      return { message: `Connection OK · ${probe.actualModel ?? s.model}`, ms: Date.now() - started };
    } catch (e) { await this.record('test', false, null, { message: e instanceof MemoryError ? e.message : 'Connection failed' }, Date.now() - started); throw new MemoryError(e instanceof MemoryError ? e.message : 'Connection failed; check the API address.'); }
  }
  async organize(automatic = false) {
    if (this.running) throw new MemoryError('Organize is already running.', 409);
    await this.assertBrainLock();
    this.running = true;
    const started = Date.now();
    try {
      await this.markRun();
      await this.memory.flushUsage().catch(() => undefined);
      // 1) Unused-entry review (a separate model call, at most one entry)
      const stale = await this.reviewStale().catch(() => null);
      const scan = await this.scanState();
      if (automatic && scan.completedHash === 'supersession-v2:' + await this.memory.fingerprint()) return {mode: 'ai', model: null, actions: [], note: 'Data unchanged; model call skipped'};
      const beforeScan = new Map((await this.memory.all()).map(e => [e.key, e.revision + ':' + e.updatedAt]));
      const batch = await this.scanBatch();
      if (!batch.seeds.length) return {mode: 'ai', model: null, actions: [], note: 'Memory is empty'};
      const links = await this.linkCandidates(batch.seeds[0]!).catch(() => ({ vault: [], docs: [] }) as LinkCandidates);
      const result = await this.ai.process('Focus entry: ' + batch.seeds.map(e => e.key).join(', ') + '. If the given candidates contain newer information that clearly invalidates an older state of the same subject, first consider removing the old entry with delete and replacementKey. Then consider duplicates (merge) and semantic relations (link); if the focus entry clearly describes a given Vault item or document, link it with link_vault/link_doc. When in doubt, leave actions empty. At most two actions.', true, batch.entries, links);
      if (stale) result.note = `${stale.applied ? `Unused entry moved to trash: ${stale.key}.` : stale.decision === 'keep' ? `Unused entry kept: ${stale.key}.` : ''} ${result.note ?? ''}`.trim();
      const inspected = batch.entries.map((entry) => entry.key).join(', ');
      result.note = `${result.note ? `${result.note} ` : ''}Entries reviewed: ${inspected || 'none'}.`;
      if (result.mode === 'ai' || result.mode === 'fallback') {
        const ownChanges = new Set<string>();
        for (const action of result.actions.filter(a => a.applied)) {
          if (typeof action.key === 'string') ownChanges.add(action.key);
          for (const change of (action.changes ?? []) as Array<{after: MemoryEntry}>) ownChanges.add(change.after.key);
        }
        const afterScan = await this.memory.all();
        const externalChange = afterScan.some(e => !ownChanges.has(e.key) && beforeScan.get(e.key) !== e.revision + ':' + e.updatedAt) || [...beforeScan.keys()].some(k => !ownChanges.has(k) && !afterScan.some(e => e.key === k));
        // Fallback results still advance the cursor. They deliberately leave
        // completedHash empty, so a later healthy model can revisit the data.
        const rejected = result.actions.some(a => a.applied === false && a.action !== 'noop');
        const completedHash = !rejected && result.mode === 'ai' && batch.next.cursor === '' && !externalChange ? 'supersession-v2:' + await this.memory.fingerprint() : undefined;
        await this.store.putSecret('memory-ai', 'scan', encrypt(JSON.stringify({...batch.next, completedHash})));
      }
      const applied = result.actions.some((action) => action.applied === true);
      await this.record(automatic ? 'automatic' : 'organize', result.mode === 'ai' || applied, result.model, result, Date.now() - started);
      return result;
    } catch { await this.record(automatic ? 'automatic' : 'organize', false, null, { message: 'Organize did not complete.' }, Date.now() - started); throw new MemoryError('Organize did not complete; check the history.'); }
    finally { this.running = false; }
  }
  private staleSummariesLogged = false;
  /** Number of ungrounded (stale) theme/area summaries: visible in the log; they stay out of the context and are re-summarized in turn */
  private async logStaleSummaries(): Promise<void> {
    const fresh = await this.memory.freshSummary();
    const themes = (await this.memory.themes()).filter((t) => !t.staleAt);
    const areas = (await this.memory.storedAreas()).filter((a) => !a.staleAt);
    const badThemes = themes.filter((t) => !fresh(t)).length;
    const badAreas = areas.filter((a) => !fresh(a)).length;
    console.log(`[memory-ai] summary grounding: ${themes.length - badThemes}/${themes.length} themes, ${areas.length - badAreas}/${areas.length} areas grounded${badThemes + badAreas ? ` · ${badThemes + badAreas} stale summaries stay out of the context and will be re-summarized` : ''}`);
  }

  /** Makes it visible why the brain is not working: the same reason is written at most every 30 minutes */
  private quietSeen = new Map<string, number>();
  private quiet(reason: string): void {
    const now = Date.now();
    const key = reason.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z|\d+/g, '#');
    if (now - (this.quietSeen.get(key) ?? 0) < 30 * 60_000) return;
    this.quietSeen.set(key, now);
    if (this.quietSeen.size > 100) this.quietSeen.delete(this.quietSeen.keys().next().value!);
    console.log(`[memory-ai] brain waiting: ${reason.replace(/\s+/g, ' ').slice(0, 240)}`);
  }

  async tick() {
    await this.memory.flushUsage().catch(() => undefined);
    const s = await this.settings.get();
    this.settingsCache = s;
    if (!s.enabled || !s.automatic) {
      this.quiet(!s.enabled ? 'AI is turned off in settings' : 'automatic organizing is turned off in settings');
      return;
    }
    if (this.running) return;
    // Storage v3: in an overlapping deployment only the process holding the lock does brain work
    if (!(await this.brainLock())) {
      this.quiet('the brain is running in another process (lock)');
      return;
    }
    // Once at startup: how many theme/area summaries are not grounded in the members' current text (dropped from the context, re-summarized)
    if (!this.staleSummariesLogged) {
      this.staleSummariesLogged = true;
      void this.logStaleSummaries().catch(() => undefined);
    }
    // The Codex CLI is a separate process: it is not started while a backup is running. When a usage window
    // exceeds the share in settings, the background stops (leaving room for image generation and the owner's own use); in
    // both cases the tick is skipped and the tier does not back off. Client questions (memory_ask/ingest) are not affected by this share
    if (s.provider === 'chatgpt') await this.loadQuota();
    const hold = s.provider !== 'chatgpt' ? null : this.cliHold?.() ?? this.chatGptUsage(s.targetUsage).over;
    if (hold) {
      this.quiet(`ChatGPT on hold — ${hold}`);
      return;
    }
    // When the server is tight (little free RAM, high memory/CPU pressure), background work waits; the read path is unaffected
    const guard = resourceGuard.check();
    if (guard.tight) {
      this.quiet(`server is tight — ${guard.reason}`);
      return;
    }
    // Automatic model repair: with a broken tier, re-benchmark in the background (the tick does not wait)
    await this.maybeRepairModels(s).catch(() => undefined);
    // Daily intelligence eval: calls no model, only looks at the search ranking
    if (Date.now() - this.lastEvalAt > 24 * 3_600_000) {
      this.lastEvalAt = Date.now();
      const last = (await this.evals.runs().catch(() => [])).at(-1);
      if (last && Date.now() - Date.parse(last.at) < 24 * 3_600_000) this.lastEvalAt = Date.parse(last.at);
      else if ((await this.evals.cases().catch(() => [])).length >= 5) await this.runEval().catch(() => undefined);
    }
    // Daily pruning: calls no model (merges exact duplicates, queues near duplicates, counts tiers)
    if (Date.now() - this.lastPruneAt > PRUNE_EVERY_MS) {
      this.lastPruneAt = Date.now();
      const last = await this.pruneReport().catch(() => null);
      if (last && Date.now() - Date.parse(last.at) < PRUNE_EVERY_MS) this.lastPruneAt = Date.parse(last.at);
      else {
        // A manually triggered organize must not touch the same entries as pruning at the same time
        this.running = true;
        try {
          await this.pruneNow().catch((err: Error) => console.log(`[memory-ai] pruning failed: ${err?.message ?? String(err)}`));
        } finally {
          this.running = false;
        }
      }
    }
    // In automatic mode the pace is refreshed first (a quota read every 10 minutes; not a model call):
    // after a restart the fixed interval in settings is not waited out
    if (s.adaptive) await this.refreshPace().catch(() => undefined);
    const lim = this.limits(s);
    const last = await this.lastRun();
    if (last && Date.now() - last < lim.intervalMs) return;
    // Above 60 per hour, a one-minute tick does several jobs (the automatic ceiling is 60 right now: one job per tick). In adaptive mode the
    // last run time advances by exactly one interval as a "virtual clock": a 76 s interval is not rounded up
    // to 120 s by the one-minute tick, and the average rate equals the planned rate. After a long gap the
    // accumulated debt is at most one tick.
    let slot = last;
    for (let i = 0; i < lim.jobsPerTick; i++) {
      if (i && Date.now() - slot < lim.intervalMs) return;
      // If both tiers are waiting (or there is a quota pause) the tick is skipped; if one is ready, its job runs
      const budget = this.budgetWait(s);
      if ((!this.ready('routine') && !this.ready('heavy')) || budget > 0) {
        const iso = (t: number) => (t > Date.now() ? new Date(t).toISOString().slice(11, 16) + ' UTC' : 'ready');
        this.quiet(`quota ${iso(this.quotaPause)}, routine ${iso(this.health.routine.backoffUntil)}, heavy ${iso(this.health.heavy.backoffUntil)}, hourly/daily budget ${budget > 0 ? Math.ceil(budget / 60_000) + ' min' : 'ready'}`);
        return;
      }
      const r = await this.work(true).catch((err: Error) => {
        this.quiet(`job error: ${err?.message ?? String(err)}`);
        return null;
      });
      if (r?.job === 'idle') this.quiet(`idle — ${String(r.note ?? 'no pending work')}`);
      if (lim.paced) {
        slot = Math.max(slot + lim.intervalMs, Date.now() - 60_000);
        await this.store.putSecret('memory-ai', 'last-run', encrypt(String(slot))).catch(() => undefined);
      }
      if (!r || r.job === 'idle' || r.mode !== 'ai') return;
    }
  }

  /**
   * One unit of work (at most one model call), in priority order:
   *  1. New or changed entry: organized with its nearest semantic neighbours and Vault and document
   *     candidates (trash the outdated, merge the duplicate, link the related, fix the obvious error).
   *  2. Entry unused for a long time: trashed if useless, kept if valuable.
   *  3. Entry whose last review is older than `reviewDays` days: reviewed again.
   * With nothing to do, no model is called.
   */
  async work(automatic = false): Promise<Record<string, unknown>> {
    if (this.running) throw new MemoryError('Organize is already running.', 409);
    await this.assertBrainLock();
    this.running = true;
    const started = Date.now();
    const operation = automatic ? 'automatic' : 'organize';
    try {
      const s = await this.settings.get();
      this.settingsCache = s;
      await this.markRun();
      // On an automatic tick the jobs of a tier in backoff are skipped; a manual trigger does not wait
      const gate = (tier: Tier) => !automatic || this.ready(tier);
      // 0) Activity journal: extract durable facts, decisions and tips from the work done. A batch with a
      // content error waits in backoff; other jobs continue meanwhile
      const journalOpen = s.autoJournal && gate('routine') && (!automatic || Date.now() >= this.journalWaitUntil);
      const journal = journalOpen ? await this.journal.stats().catch(() => null) : null;
      if (journal && journal.pending && (journal.pending >= 5 || Date.now() - Date.parse(journal.oldestAt ?? '') > 20 * 60_000 || !automatic)) {
        const r = await this.digestJournal();
        // A result served from the cache called no model: tier health does not change
        if (!('cached' in r && r.cached)) this.noteOutcome(r.mode === 'ai', String(r.note ?? ''), 'routine');
        const ungrounded = 'ungrounded' in r ? Number(r.ungrounded ?? 0) : 0;
        this.logJob('activity journal', r.mode === 'ai', started, 'cached' in r && r.cached ? 'the same journal text was processed within the last 7 days; no model call' : r.mode === 'ai' ? `${r.actions.filter((a) => a.applied).length} entries processed${ungrounded ? `, ${ungrounded} ungrounded facts not applied` : ''}` : String(r.note ?? ''));
        return { ...r, job: 'journal' };
      }
      // 0b) Queued memory_process inputs (waiting because the model could not process them at the time)
      if (gate('routine')) {
        const ingest = await this.ingestJob(started).catch(() => null);
        if (ingest) return ingest;
      }
      const cap = this.capacity();
      // With spare quota, unchanged entries are also re-reviewed more often (at least once a day)
      const reviewDays = this.effectiveReviewDays(s);
      const queue = await this.memory.reviewQueue(reviewDays, (k, e) => this.skipping(`seed:${k}`, e ? String(e.revision) : undefined));
      // Rotation: even if the stream of new/changed entries never ends, themes get summarized,
      // unused entries get reviewed and bridges are built between clusters. A kind with no work is skipped.
      const rotation = MemoryAiControl.ROTATION;
      for (let i = 0; i < rotation.length; i++) {
        const kind = rotation[(this.turn + i) % rotation.length]!;
        if (!gate(TIER_OF[kind]!)) continue;
        const done = await this.runJob(kind, operation, started, queue, reviewDays, cap);
        if (done) {
          this.turn = (this.turn + i + 1) % rotation.length;
          return done;
        }
      }
      // If all are empty, a due re-review; without one, no model is called
      if (!queue.nextDue || !gate('routine')) return { mode: 'ai', model: null, job: 'idle', actions: [], note: 'No pending work; no model call.' };
      return await this.organizeJob(queue.nextDue, 'periodic', operation, started, 'Periodic re-review.');
    } catch (err) {
      this.noteOutcome(false, (err as Error).message, 'routine');
      await this.record(operation, false, null, { message: 'Organize did not complete.' }, Date.now() - started);
      throw new MemoryError('Organize did not complete; check the history.');
    } finally {
      this.running = false;
    }
  }

  /**
   * Pending `memory_process` input (storage v3): the oldest input that is due (older than 10 minutes, its own
   * wait over) is processed again. If the model handles it, `done`. A single bad input cannot block the queue:
   * an error thrown while processing, a 4xx and an invalid response are content errors (the attempt count goes
   * up, the input waits, dead at 5); an unreadable/oversized body is dead right away; on a provider problem the
   * input waits 30 min. Pending inputs older than 7 days become dead. Dead inputs are retried or discarded from the panel.
   */
  private async ingestJob(started: number): Promise<Record<string, unknown> | null> {
    const s = await this.memory.storage();
    if (!s) return null;
    await expireIngest(s).catch(() => 0);
    const row = await nextIngest(s);
    if (!row) return null;
    const fail: IngestFail = async (note, kind, item) => {
      // A timeout is charged to the input only while the tier is healthy (the last routine call succeeded: other
      // jobs keep going and only this input is too slow). With an ongoing timeout on the tier the model is slow
      // for everyone: the input is not charged, it waits 30 min. In both cases the tier backs off.
      const charged = kind === 'slow' && this.health.routine.timeouts > 0 ? 'provider' : kind;
      const verdict = await failIngest(s, item, note, charged).catch(() => 'retry' as const);
      // A content error only delays this input; a provider problem or a timeout backs the tier off
      this.noteOutcome(false, note, 'routine', kind === 'provider' || kind === 'slow' ? 'provider' : 'content');
      this.logJob('pending ingest', false, started, `${note}${verdict === 'dead' ? ' · input is dead (can be retried in the panel)' : verdict === 'retry' ? ' · input will be retried later' : ''}`);
      return { mode: 'fallback', model: null, actions: [], note, job: 'ingest', episodeId: item.id, ingest: verdict };
    };
    const meta = { id: row.$id, attempts: Number(row.attempts ?? 0), occurredAt: String(row.occurredAt ?? '') };
    // Lease: an input being processed elsewhere right now (e.g. in the memory_process request itself) is not processed twice
    if (!(await claimIngest(s, row.$id))) return null;
    try {
      return await this.processIngest(s, row, meta, fail, started);
    } finally {
      releaseIngest(row.$id);
    }
  }

  /** Processes a leased pending input (see ingestJob) */
  private async processIngest(s: StorageV3, row: StoredRow, meta: IngestMeta, fail: IngestFail, started: number): Promise<Record<string, unknown>> {
    let item;
    try {
      item = await s.episodes.open(row);
    } catch (err) {
      return fail(`Input body could not be opened (${(err as Error)?.message ?? String(err)})`, 'permanent', meta);
    }
    if (!item.body.trim()) return fail('Input body is empty', 'permanent', meta);
    if (item.body.trim().length > INGEST_MAX_CHARS) return fail(`Input is longer than ${INGEST_MAX_CHARS.toLocaleString('en-US')} characters (${item.body.trim().length}); cannot be processed`, 'permanent', meta);
    // Entries the client wrote directly with facts[] in the same call are shown to the model (so it does not propose them again)
    const clientKeys = Array.isArray(item.meta.clientKeys) ? item.meta.clientKeys.filter((k): k is string => typeof k === 'string').slice(0, 10) : [];
    const clientFacts = (await Promise.all(clientKeys.map((k) => this.memory.get(k).catch(() => null)))).filter((e): e is MemoryEntry => !!e).map((e) => ({ key: e.key, text: e.text }));
    let result: Awaited<ReturnType<MemoryAiService['process']>>;
    try {
      result = await withWrite({ episodeId: item.id, inputs: [item.id], actor: 'brain:ingest', operation: 'process' }, () => this.ai.process(item.body, false, undefined, undefined, clientFacts.length ? { clientFacts } : {}));
    } catch (err) {
      const note = (err as Error)?.message ?? String(err);
      return fail(note, ingestFailure(note), item);
    }
    const ok = result.mode === 'ai';
    const note = String(result.note ?? '');
    // A destructive proposal deferred while the approver was on hold was neither applied nor queued: the input does not
    // become `done`, it waits without counting an attempt and is processed again later (the new information in the text is not lost)
    if (ok && result.actions.some((a) => a.deferred === true)) {
      const wait = await failIngest(s, item, 'Approver on hold; destructive proposal deferred, the input will be processed again later', 'provider').catch(() => 'wait' as const);
      this.noteOutcome(true, '', 'routine');
      this.logJob('pending ingest', true, started, `${result.actions.filter((a) => a.applied).length} actions; input held because the approver is on hold`);
      return { ...result, job: 'ingest', episodeId: item.id, ingest: wait };
    }
    // If writing an action threw (e.g. a transient Appwrite 503), that fact was not written: the input does not become
    // `done`, it is processed again with the attempt counted; after 5 attempts it becomes a dead job and shows in the panel (no endless loop)
    const threw = ok ? result.actions.filter((a) => a.retryable === true).length : 0;
    if (threw) {
      const again = await failIngest(s, item, `${threw} actions failed while being written; the input will be processed again`, 'content').catch(() => 'retry' as const);
      if (!result.cached) this.noteOutcome(true, '', 'routine');
      this.logJob('pending ingest', false, started, `${result.actions.filter((a) => a.applied).length} actions applied, ${threw} actions failed; the input ${again === 'dead' ? 'became a dead job' : 'will be retried'}`);
      return { ...result, job: 'ingest', episodeId: item.id, ingest: again };
    }
    if (ok) {
      await s.episodes.setState(item.id, { state: 'done' });
      // A result served from the cache called no model: tier health does not change
      if (!result.cached) this.noteOutcome(true, '', 'routine');
      this.logJob('pending ingest', true, started, result.cached ? 'the same text was processed within the last 7 days; no model call' : `${result.actions.filter((a) => a.applied).length} actions${result.ungrounded ? `, ${result.ungrounded} ungrounded facts not applied` : ''}`);
      return { ...result, job: 'ingest' };
    }
    const failed = await fail(note || 'Model response unusable', ingestFailure(note || 'Model response unusable'), item);
    return { ...result, job: 'ingest', episodeId: item.id, ingest: failed.ingest };
  }

  /** Tries a single job kind in the rotation; returns null if there is no work of that kind */
  private async runJob(kind: (typeof MemoryAiControl.ROTATION)[number], operation: string, started: number, queue: { nextPending: MemoryEntry | null; pending: number }, reviewDays: number, cap: number): Promise<Record<string, unknown> | null> {
    if (kind === 'changed') {
      if (!queue.nextPending) return null;
      return this.organizeJob(queue.nextPending, 'changed', operation, started, `Queue: ${queue.pending} new/changed entries.`);
    }
    if (kind === 'theme') {
      const theme = await this.nextTheme(this.summaryDays(reviewDays)).catch(() => null);
      if (!theme) return null;
      const r = await this.summarizeCluster(theme);
      const version = memberHash(theme.cluster.members.map((m) => m.key));
      if (!r.ok) this.skip(`theme:${theme.cluster.anchor.key}`, version, String(r.note ?? ''));
      else this.succeed(`theme:${theme.cluster.anchor.key}`);
      this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
      await this.record(operation, r.ok, r.model, { job: 'theme', ...r }, Date.now() - started);
      this.logJob('theme', r.ok, started, r.ok ? `"${r.name}" (${r.members} entries)` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'theme', actions: r.links, model: r.model, note: r.ok ? `Theme summarized: ${r.name}` : r.note };
    }
    if (kind === 'stale') {
      const stale = await this.reviewStale();
      if (!stale) return null;
      if (stale.decision === 'skip' && stale.model) this.skip(`stale:${stale.key}`, undefined, stale.reason);
      this.noteOutcome(stale.decision !== 'skip' || !stale.model, stale.reason, 'routine');
      this.logJob('unused', stale.decision !== 'skip' || !stale.model, started, `${stale.key}: ${stale.decision}`);
      return { mode: stale.decision === 'skip' && stale.model ? 'fallback' : 'ai', job: 'stale', actions: [], ...stale, note: stale.reason };
    }
    if (kind === 'area') {
      const area = await this.nextArea(this.summaryDays(reviewDays)).catch(() => null);
      if (!area) return null;
      const r = await this.summarizeAreaJob(area);
      if (!r.ok) this.skip(`area:${area.area.anchor}`, memberHash(area.members), String(r.note ?? ''));
      else this.succeed(`area:${area.area.anchor}`);
      this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
      await this.record(operation, r.ok, r.model, { job: 'area', ...r }, Date.now() - started);
      this.logJob('area', r.ok, started, r.ok ? `"${r.name}" (${area.themes.length} themes)` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'area', actions: [], model: r.model, note: r.ok ? `Area summarized: ${r.name}` : r.note };
    }
    if (kind === 'verify') {
      const entry = await this.nextVerify().catch(() => null);
      if (!entry) return null;
      const r = await this.verifyEntry(entry);
      if (!r.ok) this.skip(`verify:${entry.key}`, String(entry.revision), r.reason);
      else this.succeed(`verify:${entry.key}`);
      this.noteOutcome(r.ok, r.reason, 'heavy');
      await this.record(operation, r.ok, r.model, { job: 'verify', ...r }, Date.now() - started);
      this.logJob('verify', r.ok, started, `${entry.key}: ${r.status}${r.reason ? ` — ${r.reason}` : ''}`);
      return { mode: r.ok ? 'ai' : 'fallback', job: 'verify', actions: [], model: r.model, note: `${entry.key}: ${r.status}` };
    }
    if (kind === 'retire') {
      const next = await this.nextPassiveSweep().catch(() => null);
      if (!next) return null;
      const { closure, candidates } = next;
      const r = await this.ai.passiveSweep(closure, candidates);
      // An invalid response is a model call too: it counts against the budget
      if (r.model) this.countCall();
      const marked: string[] = [];
      if (r.ok) {
        const since = closure.createdAt.slice(0, 10);
        for (const t of r.targets) {
          const seen = candidates.find((e) => e.key === t.key);
          const cur = seen ? await this.memory.get(seen.id).catch(() => null) : null;
          // If the entry changed while the model was looking at the candidate, or became retired/pinned meanwhile, it is left alone
          if (!seen || !cur || cur.revision !== seen.revision || cur.pinned || isPassive(cur)) continue;
          const tags = withPassive(cur.tags, since, closure.key);
          if (tags.length > 20 || JSON.stringify(tags).length > 1024) continue;
          const after = await this.memory.plan('retire', r.model, { key: cur.key, closure: closure.key, system: t.system, replacedBy: t.replacedBy, confidence: t.confidence, reason: t.reason }, () => this.memory.update(cur.id, { tags }, SOURCES.passive));
          await this.memory.carryReview(cur, after);
          marked.push(cur.key);
        }
        await this.markSwept(closure);
        this.succeed(`retire:${closure.key}`);
      } else this.skip(`retire:${closure.key}`, String(closure.revision), String(r.note ?? ''));
      this.noteOutcome(r.ok, String(r.note ?? ''), 'routine');
      await this.record(operation, r.ok, r.model, { job: 'retire', closure: closure.key, candidates: candidates.length, marked, rejected: r.rejected, note: r.note }, Date.now() - started);
      this.logJob('retire sweep', r.ok, started, r.ok ? `${closure.key}: ${r.closed ? `${marked.length} entries retired${marked.length ? ` (${marked.join(', ')})` : ''}` : 'no closure'}` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'retire', actions: [], model: r.model, note: r.ok ? `${closure.key}: ${marked.length} entries retired` : r.note };
    }
    if (kind === 'compact') {
      const batch = await this.nextCompactBatch().catch(() => null);
      if (!batch) return null;
      const r = await this.ai.compactPassive(batch);
      if (r.model) this.countCall();
      const done: string[] = [];
      if (r.ok) {
        const today = new Date().toISOString().slice(0, 10);
        for (const item of r.items) {
          const seen = batch.find((e) => e.key === item.key)!;
          const cur = await this.memory.get(seen.id).catch(() => null);
          if (!cur || cur.revision !== seen.revision || !isPassive(cur)) continue;
          const tags = [...cur.tags.filter((t) => !t.startsWith(COMPACT_TAG)), `${COMPACT_TAG}${today}`];
          if (tags.length > 20 || JSON.stringify(tags).length > 1024) continue;
          const after = await this.memory.plan('compact', r.model, { key: cur.key, before: cur.text.length, after: item.text.length }, () => this.memory.update(cur.id, { text: item.text, tags }, SOURCES.compact));
          await this.memory.carryReview(cur, after);
          done.push(cur.key);
        }
        for (const x of r.rejected) { const e = batch.find((b) => b.key === x.key); if (e) this.skip(`compact:${e.key}`, String(e.revision), x.reason); }
        // If the model skipped an entry, it is not asked again until the version changes
        for (const e of batch) if (!done.includes(e.key) && !r.rejected.some((x) => x.key === e.key) && !r.items.some((x) => x.key === e.key)) this.skip(`compact:${e.key}`, String(e.revision), 'the model skipped the entry');
      } else for (const e of batch) this.skip(`compact:${e.key}`, String(e.revision), String(r.note ?? ''));
      this.noteOutcome(r.ok, String(r.note ?? ''), 'routine');
      await this.record(operation, r.ok, r.model, { job: 'compact', entries: batch.length, compacted: done, rejected: r.rejected, note: r.note }, Date.now() - started);
      this.logJob('compaction', r.ok, started, r.ok ? `${done.length}/${batch.length} retired entries reduced to a short history${r.rejected.length ? ` · ${r.rejected.length} rejected (${r.rejected[0]!.reason})` : ''}` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'compact', actions: [], model: r.model, note: r.ok ? `${done.length} retired entries compacted` : r.note };
    }
    if (kind === 'hints') {
      const batch = await this.nextHintsBatch().catch(() => null);
      if (!batch) return null;
      const r = await this.ai.searchHints(batch);
      // An invalid response is a model call too: it counts against the budget, otherwise every tick would exceed the ceiling with a new batch
      if (r.model) this.countCall();
      if (r.ok) {
        const got = new Map(r.items.map((i) => [i.key, i.hints]));
        // If the model skipped an entry, an empty list is written: it is not asked again until the text changes
        for (const e of batch) this.memory.hints.set(e, got.get(e.key) ?? []);
      } else for (const e of batch) this.skip(`hints:${e.key}`, hintVersion(e), String(r.note ?? ''));
      const filled = r.items.filter((i) => i.hints.length).length;
      this.noteOutcome(r.ok, String(r.note ?? ''), 'routine');
      await this.record(operation, r.ok, r.model, { job: 'hints', entries: batch.length, filled, note: r.note }, Date.now() - started);
      this.logJob('search hints', r.ok, started, r.ok ? `hints written for ${filled}/${batch.length} entries` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'hints', actions: [], model: r.model, note: r.ok ? `Search hints written for ${filled} entries` : r.note };
    }
    if (kind === 'eval') {
      const batch = await this.nextEvalBatch().catch(() => null);
      if (!batch) return null;
      const r = await this.ai.evalQuestions(batch);
      if (r.model && r.ok) this.countCall();
      if (r.ok) await this.evals.add(r.items.map((i) => ({ question: i.question, keys: [i.key], source: 'auto' as const })));
      else for (const e of batch) this.skip(`eval:${e.key}`, String(e.revision), String(r.note ?? ''));
      this.noteOutcome(r.ok, String(r.note ?? ''), 'routine');
      await this.record(operation, r.ok, r.model, { job: 'eval', added: r.items.length, note: r.note }, Date.now() - started);
      this.logJob('eval questions', r.ok, started, r.ok ? `${r.items.length} questions added` : String(r.note ?? ''));
      if (r.ok && Date.now() - this.lastEvalAt > 6 * 3_600_000) await this.runEval().catch(() => undefined);
      return { mode: r.ok ? 'ai' : 'fallback', job: 'eval', actions: [], model: r.model, note: r.ok ? `${r.items.length} eval questions generated` : r.note };
    }
    if (kind === 'reflect') {
      if (!(await this.reflectDue())) return null;
      const r = await this.reflectNow();
      this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
      this.logJob('reflection', r.ok, started, r.ok ? `${r.saved.length} insights` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'reflect', actions: [], model: r.model, note: r.ok ? 'Weekly reflection written' : r.note };
    }
    if (kind === 'profile') {
      const r = await this.profileNow().catch(() => null);
      if (!r) return null;
      this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
      await this.record(operation, r.ok, r.model, { job: 'profile', ...r }, Date.now() - started);
      this.logJob('core profile', r.ok, started, r.ok ? `summarized from ${r.members} entries` : String(r.note ?? ''));
      return { mode: r.ok ? 'ai' : 'fallback', job: 'profile', actions: [], model: r.model, note: r.ok ? 'Core profile written' : r.note };
    }
    const bridge = await this.nextBridge(Math.max(1, 7 / cap)).catch(() => null);
    if (!bridge) return null;
    const r = await this.bridgeClusters(bridge);
    const bridgeVersion = memberHash([...bridge.a.cluster.members, ...bridge.b.cluster.members].map((m) => m.key));
    if (!r.ok) this.skip(`bridge:${bridge.key}`, bridgeVersion, String(r.note ?? ''));
    else this.succeed(`bridge:${bridge.key}`);
    this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
    await this.record(operation, r.ok, r.model, { job: 'bridge', ...r }, Date.now() - started);
    this.logJob('bridge', r.ok, started, r.ok ? `${r.left} ↔ ${r.right}: ${r.links.length} links` : String(r.note ?? ''));
    return { mode: r.ok ? 'ai' : 'fallback', job: 'bridge', actions: r.links, model: r.model, note: r.ok ? `Bridge: ${r.left} ↔ ${r.right}${r.relation ? ` — ${r.relation}` : ''}` : r.note };
  }

  // ---------------------------------------------------------------- core profile and pruning

  /**
   * Is the profile job needed: right away if there is no profile or it is stale; at most every 12 hours
   * if the member set (key + revision) changed; never if it did not (saturation: no model call).
   */
  async nextProfile(): Promise<{ members: MemoryEntry[]; hash: string } | null> {
    const members = await this.memory.profileMembers();
    if (members.length < 3) return null;
    const hash = MemoryServiceClass.profileHash(members);
    if (this.skipping('profile', hash)) return null;
    const current = await this.memory.profile();
    if (!current) return { members, hash };
    const fresh = !!(await this.memory.freshProfile());
    if (!fresh) return { members, hash };
    if (current.memberHash === hash) return null;
    return Date.now() - Date.parse(current.updatedAt) >= PROFILE_MIN_MS ? { members, hash } : null;
  }

  /** Profile job (a single model call when due); null when not needed */
  async profileNow(): Promise<{ ok: boolean; model: string | null; members: number; summary?: string; note?: string; ungrounded?: boolean } | null> {
    const due = await this.nextProfile();
    if (!due) return null;
    const r = await this.ai.summarizeProfile(due.members);
    // An ungrounded summary is a model call too: it counts against the budget
    if (r.model && (r.ok || r.called)) this.countCall();
    if (r.ok && r.summary) {
      const summary = r.summary;
      await this.memory.plan('profile', r.model, { summary, members: due.members.length }, () => this.memory.saveProfile({ summary, members: due.members.map((e) => e.key), memberHash: due.hash, model: r.model, updatedAt: new Date().toISOString() }));
      this.succeed('profile');
    } else this.skip('profile', due.hash, String(r.note ?? ''));
    return { ok: r.ok, model: r.model, members: due.members.length, ...(r.summary ? { summary: r.summary } : {}), ...(r.note ? { note: r.note } : {}), ...(r.ungrounded ? { ungrounded: true } : {}) };
  }

  private lastPruneAt = 0;

  async pruneReport(): Promise<PruneReport | null> {
    const row = await this.store.getSecret('memory-ai', 'prune');
    if (!row) return null;
    try {
      return JSON.parse(decrypt(row.value)) as PruneReport;
    } catch {
      return null;
    }
  }

  /**
   * Pruning run (calls no model): exact duplicates are merged losslessly; the newer entry of each near-duplicate
   * pair goes back into the organize queue (the model proposes the merge, a different family approves); tier
   * counts go into the report. No entry is deleted: an archived entry stays with its `merged-into:` tag and its version.
   */
  async pruneNow(): Promise<PruneReport> {
    const started = Date.now();
    const previous = await this.pruneReport().catch(() => null);
    const usage = await this.memory.usageSnapshot();
    const exact: PruneReport['exact'] = [];
    for (const group of exactDuplicateGroups(await this.memory.all())) {
      const kept = pickSurvivor(group, (e) => usage.get(e.key)?.uses ?? 0);
      const done = await this.mergeExact(kept, group.filter((e) => e.key !== kept.key)).catch(() => null);
      if (done) exact.push(done);
    }
    let near: NearDuplicate[] = [];
    let requeued = 0;
    let note: string | undefined;
    const cutoff = Date.now() - PRUNE_REQUEUE_DAYS * 86_400_000;
    const seen: Record<string, string> = Object.fromEntries(Object.entries(previous?.seen ?? {}).filter(([, at]) => Date.parse(at) >= cutoff));
    if (semanticEnabled()) {
      const active = await this.memory.all();
      const vectors = await this.memory.semantic.vectorsFor(active).catch((err: Error) => { note = `no vectors: ${err.message}`; return null; });
      if (vectors) {
        near = nearDuplicatePairs(active, vectors, embedProfile().thresholds.duplicate);
        const byKey = new Map(active.map((e) => [e.key, e]));
        const fresh = near.filter((p) => !seen[`${p.a}|${p.b}`]);
        const newer = fresh.map((p) => { const a = byKey.get(p.a)!; const b = byKey.get(p.b)!; return a.updatedAt >= b.updatedAt ? a.key : b.key; });
        requeued = await this.memory.requeue(newer);
        const at = new Date().toISOString();
        for (const p of fresh) seen[`${p.a}|${p.b}`] = at;
      }
    } else note = 'semantic model is off: near duplicates were not searched';
    const report: PruneReport = { at: new Date().toISOString(), exact, near, requeued, tiers: await this.memory.tiers(), seen, ...(note ? { note } : {}) };
    await this.store.putSecret('memory-ai', 'prune', encrypt(JSON.stringify(report)));
    this.logJob('pruning', true, started, `exact duplicates: ${exact.reduce((n, x) => n + x.archived.length, 0)} archived, near duplicates: ${near.length} pairs (${requeued} entries requeued), tiers ${Object.entries(report.tiers).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return report;
  }

  /** Entries with identical text: the survivor takes the others' tags, the others are archived (lossless) */
  private async mergeExact(kept: MemoryEntry, others: MemoryEntry[]): Promise<{ kept: string; archived: string[] } | null> {
    if (!others.length) return null;
    const group = [kept, ...others];
    // An entry that changed since it was read, was archived, or is no longer identical is left alone
    for (const e of group) {
      const now = await this.memory.get(e.id).catch(() => null);
      if (!now || now.revision !== e.revision || isArchived(now) || normalizeForDup(now.text) !== normalizeForDup(kept.text) || now.project !== kept.project || now.category !== kept.category) return null;
    }
    for (const o of others) if (o.tags.length >= 20 || JSON.stringify([...o.tags, 'merged-into:' + kept.key]).length > 1024) return null;
    const keys = group.map((e) => e.key);
    const union = [...new Set(group.flatMap((e) => e.tags))].filter((t) => !t.startsWith('merged-into:') && !keys.some((k) => t === 'related:' + k));
    const tags = union.length <= 20 && JSON.stringify(union).length <= 1024 ? union : kept.tags;
    return this.memory.plan('prune', null, { kept: kept.key, archived: others.map((o) => o.key) }, async () => {
      await this.memory.backupMerge(group);
      if (tags.length !== kept.tags.length || tags.some((t) => !kept.tags.includes(t))) await this.memory.update(kept.id, { tags }, SOURCES.merge);
      for (const o of others) await this.memory.update(o.id, { tags: [...o.tags, 'merged-into:' + kept.key] }, SOURCES.merge);
      return { kept: kept.key, archived: others.map((o) => o.key) };
    });
  }

  private async organizeJob(target: MemoryEntry, job: 'changed' | 'periodic', operation: string, started: number, prefix: string): Promise<Record<string, unknown>> {
    const result = await this.organizeSeed(target);
    const ok = result.mode === 'ai';
    if (!ok) this.skip(`seed:${target.key}`, String(target.revision), String(result.note ?? ''));
    else this.succeed(`seed:${target.key}`);
    this.noteOutcome(ok, String(result.note ?? ''), 'routine');
    this.logJob(job === 'changed' ? 'entry' : 're-review', ok, started, ok ? `${target.key}: ${result.actions.filter((a) => a.applied).length} actions` : String(result.note ?? ''));
    result.note = `${prefix} ${result.note ?? ''}`.trim();
    await this.record(operation, ok, result.model, { ...result, job }, Date.now() - started);
    return { ...result, job };
  }

  /** One line in the server log: which job, the outcome, the duration (the entry text is not written) */
  private logJob(kind: string, ok: boolean, started: number, detail: string): void {
    console.log(`[memory-ai] ${kind} ${ok ? 'ok' : 'failed'} (${Math.round((Date.now() - started) / 1000)} s): ${detail.replace(/\s+/g, ' ').slice(0, 160)}`);
  }

  /**
   * From the map: summarizes a cluster without waiting for its turn (a single model call). The cluster is found by
   * the anchor entry the map gave; if the map was rebuilt in the meantime, the cluster containing the anchor is used.
   */
  async summarizeNow(anchor: string): Promise<{ name: string; summary: string; links: number }> {
    const s = await this.settings.get();
    this.settingsCache = s;
    if (!s.enabled) throw new MemoryError('Memory AI is off; turn it on under Settings → Second brain.', 409);
    if (this.running) throw new MemoryError('The brain is busy with another job right now; try again in a few seconds.', 409);
    await this.assertBrainLock();
    const list = await this.memory.clusters();
    const job = list.find((c) => c.cluster.anchor.key === anchor) ?? list.find((c) => c.cluster.members.some((m) => m.key === anchor));
    if (!job) throw new MemoryError('Cluster not found; the map may have been rebuilt.', 404);
    if (job.cluster.members.length < 2) throw new MemoryError('A single-entry cluster has no shared meaning; it joins a cluster as entries are added.', 400);
    this.running = true;
    const started = Date.now();
    try {
      const r = await this.summarizeCluster(job);
      this.noteOutcome(r.ok, String(r.note ?? ''), 'heavy');
      await this.record('theme', r.ok, r.model, { job: 'theme', manual: true, ...r }, Date.now() - started);
      this.logJob('theme (manual)', r.ok, started, r.ok ? `"${r.name}" (${r.members} entries)` : String(r.note ?? ''));
      if (!r.ok || !r.name) throw new MemoryError(`Could not produce a summary: ${r.note ?? 'model response unusable'}`, 502);
      return { name: r.name, summary: r.summary ?? '', links: r.links.length };
    } finally {
      this.running = false;
    }
  }

  /**
   * Processes at most 25 operations from the journal into memory with a single model call. The model writes
   * only the durable ones (change, decision, error→fix, status) as NEW entries; a prompt coming from tool
   * output cannot update, merge or delete existing entries. Tool previews are passed as data inside
   * the <data> delimiter.
   *  - Provider problem: the events are put back without counting an attempt (tier backoff handles it).
   *  - Content error: an event is tried at most 3 times, then moved to the dead letters (not deleted,
   *    visible in the panel); the journal job is postponed with a doubling wait, other jobs continue.
   */
  async digestJournal() {
    const events = await this.journal.take(25);
    if (!events.length) return { mode: 'ai' as const, model: null, actions: [] as Array<Record<string, unknown>>, note: 'Journal is empty' };
    const head =
      'ArnexBrain tool activity journal (kept automatically by the server). From these operations, extract the DURABLE information that will be useful in later sessions: ' +
      'important changes made (what, on which service/domain/project), decisions taken, an error and the fix that followed (as a tip: "doing X requires Y", category tool), service/infrastructure status changes. ' +
      'Do not record routine reads, repeats of the same error, or temporary details that only matter in the moment. Never write secret values. Write each entry in the language of the journal content. ' + JOURNAL_DATA_NOTE + '\n\n';
    // Keep each event whole with its delimiters: an event that does not fit is not cut, it stays for the next batch
    const batch: typeof events = [];
    let text = head;
    for (const e of events) {
      const line = formatEvent(e) + '\n';
      if (batch.length && text.length + line.length > 11_500) break;
      batch.push(e);
      text += line;
    }
    const rest = events.slice(batch.length);
    if (rest.length) await this.journal.putBack(rest);
    // An unexpected error (store, network) does not lose the batch: the events are put back
    const inputs = batch.map((e) => e.id).filter((id): id is string => !!id);
    // The header (server instruction) goes to the model with the text, but an evidence quote can only be picked from
    // the event lines: words in the instruction such as "decisions taken" cannot ground a made-up fact
    const body = text.slice(0, 11_900).slice(head.length);
    const result = await withWrite({ inputs, actor: 'brain:journal', operation: 'journal' }, () => this.ai.process(body, false, undefined, undefined, { createOnly: true, session: 'journal', preamble: head }))
      .catch(async (err: Error) => { await this.journal.putBack(batch); throw err; });
    let note = `${batch.length} operations reviewed. ${result.note ?? ''}`.trim();
    if (result.mode !== 'ai') {
      if (providerProblem(String(result.note ?? ''))) await this.journal.putBack(batch);
      else {
        const failed = await this.journal.fail(batch, String(result.note ?? 'Model response unusable'));
        this.journalWaitUntil = Date.now() + Math.min(6 * 3_600_000, 5 * 60_000 * 2 ** Math.max(0, failed.attempts - 1));
        note += failed.dead ? ` ${failed.dead} operations could not be processed in 3 attempts; moved to the dead letters (not deleted).` : ` The batch could not be processed on attempt ${failed.attempts}; it will be retried.`;
      }
    } else {
      this.journalWaitUntil = 0;
      await this.journal.complete(batch);
    }
    return { ...result, note };
  }

  // ---------------------------------------------------------------- areas

  /** An area with no summary / a stale one / changed members (at least two summarized themes) */
  async nextArea(reviewDays: number) {
    const cutoff = Date.now() - reviewDays * 86_400_000;
    const list = await this.memory.areas();
    // A (stale) summary not grounded in the members' current text is re-summarized too
    const fresh = await this.memory.freshSummary();
    return list.find((a) => !this.skipping(`area:${a.area.anchor}`, memberHash(a.members)) && a.themes.filter((t) => t.theme).length >= 2 &&
      (!a.stored || a.overlap < 0.8 || Date.parse(a.stored.updatedAt) < cutoff || !fresh({ summary: a.stored.summary, members: a.members }))) ?? null;
  }

  async summarizeAreaJob(a: Awaited<ReturnType<MemoryService['areas']>>[number]) {
    const themes = a.themes.filter((t) => t.theme).map((t) => ({ name: t.theme!.name, summary: t.theme!.summary }));
    const byKey = new Map((await this.memory.all()).map((e) => [e.key, e]));
    const r = await this.ai.summarizeArea(themes, a.members.map((k) => byKey.get(k)).filter((e): e is MemoryEntry => !!e));
    // An ungrounded summary is a model call too: it counts against the budget
    if (r.model && (r.ok || r.called)) this.countCall();
    if (r.ok && r.name) {
      const id = `a-${createHash('sha1').update(a.area.anchor).digest('hex').slice(0, 16)}`;
      await this.memory.plan('area', r.model, { id, name: r.name, summary: r.summary ?? '', members: a.members.length }, () => this.memory.saveArea({ id, name: r.name!, summary: r.summary ?? '', members: a.members, updatedAt: new Date().toISOString() }, a.stored ? [a.stored.id] : []));
    }
    return r;
  }

  // ---------------------------------------------------------------- live verification

  private verifyTag = (e: MemoryEntry) => e.tags.find((t) => /^(verified|disputed|unverified):/.test(t));

  /** The owner's own domains (ARNEX_OWN_DOMAINS setting): entries that mention these domains always count as measurable */
  private async ownZones(): Promise<Set<string> | null> {
    return parseZones(config.ownDomains);
  }

  /**
   * An entry with a measurable claim (see verify.ts `measurable`) whose interval has passed; never-verified ones
   * first. Verified and conflicting entries are tested again every 14 days (the state may have changed); an entry
   * that came out "uncertain" every 90 days: the observations could not measure that claim and will not be able to
   * two weeks later either.
   */
  async nextVerify(): Promise<MemoryEntry | null> {
    const s = await this.settings.get();
    if (!s.liveVerify) return null;
    const now = Date.now();
    const last = (e: MemoryEntry) => Date.parse(this.verifyTag(e)?.split(':')[1] ?? '') || 0;
    const every = (e: MemoryEntry) => (this.verifyTag(e)?.startsWith('unverified:') ? VERIFY_UNSURE_DAYS : VERIFY_DAYS) * 86_400_000;
    const zones = await this.ownZones();
    const list = (await this.memory.all()).filter((e) => !isPassive(e) && !this.skipping(`verify:${e.key}`, String(e.revision)) && last(e) < now - every(e) && measurable(e.text, zones));
    return list.sort((a, b) => last(a) - last(b))[0] ?? null;
  }

  /** Collects the observations, lets the model decide, writes the result to the tag and the verification log */
  async verifyEntry(entry: MemoryEntry): Promise<{ ok: boolean; model: string | null; status: 'verified' | 'conflict' | 'uncertain'; confidence: number; reason: string }> {
    const observed = await observe(entry.text).catch(() => null);
    if (!observed) return { ok: true, model: null, status: 'uncertain', confidence: 0, reason: 'No testable target found' };
    const r = await this.ai.verifyClaim(entry, observed);
    if (r.model && r.ok) this.countCall();
    if (!r.ok) return r;
    const date = new Date().toISOString().slice(0, 10);
    const tag = r.status === 'verified' && r.confidence >= 0.7 ? `verified:${date}` : r.status === 'conflict' && r.confidence >= 0.8 ? `disputed:${date}` : `unverified:${date}`;
    const current = await this.memory.get(entry.id).catch(() => null);
    if (current && current.revision === entry.revision) {
      const tags = [...current.tags.filter((t) => !/^(verified|disputed|unverified):/.test(t)), tag];
      if (tags.length <= 20 && JSON.stringify(tags).length <= 1024) {
        const after = await this.memory.plan('verify', r.model, { key: entry.key, status: r.status, confidence: r.confidence, reason: r.reason, tag }, () => this.memory.update(current.id, { tags }, SOURCES.verify));
        await this.memory.carryReview(current, after);
      }
    }
    const log = await this.verifyLog();
    log.unshift({ key: entry.key, status: r.status, confidence: r.confidence, reason: r.reason, at: new Date().toISOString() });
    let n = 40, value = encrypt(JSON.stringify(log.slice(0, n)));
    while (value.length > SECRET_BUDGET && n > 1) { n = Math.floor(n * 0.8); value = encrypt(JSON.stringify(log.slice(0, n))); }
    await this.store.putSecret('memory-ai', 'verify-log', value).catch((err: Error) => console.warn(`[memory-ai] could not write the verification log: ${err.message}`));
    return r;
  }

  async verifyLog(): Promise<Array<{ key: string; status: string; confidence: number; reason: string; at: string }>> {
    const row = await this.store.getSecret('memory-ai', 'verify-log').catch(() => null);
    try { return row ? JSON.parse(decrypt(row.value)) : []; } catch { return []; }
  }

  // ---------------------------------------------------------------- eval set

  /** If the number of automatic questions is below the target, at most 5 entries that have no question yet */
  // ---------------------------------------------------------------- retired entries

  /** Swept closure entries (key → revision): not asked again while the entry is unchanged */
  private swept: Map<string, number> | null = null;
  private async passiveSwept(): Promise<Map<string, number>> {
    if (this.swept) return this.swept;
    const row = await this.store.getSecret('memory-ai', 'passive-swept').catch(() => null);
    try { this.swept = new Map(Object.entries(row ? JSON.parse(decrypt(row.value)) as Record<string, number> : {})); } catch { this.swept = new Map(); }
    return this.swept;
  }
  private async markSwept(e: MemoryEntry): Promise<void> {
    const swept = await this.passiveSwept();
    swept.delete(e.key);
    swept.set(e.key, e.revision);
    // The oldest sweeps drop out (until it fits the row limit); a dropped closure entry is swept once more at worst
    while (swept.size > 2000) swept.delete(swept.keys().next().value!);
    let value = encrypt(JSON.stringify(Object.fromEntries(swept)));
    while (value.length > SECRET_BUDGET && swept.size > 1) {
      for (let n = Math.ceil(swept.size / 5); n > 0; n--) swept.delete(swept.keys().next().value!);
      value = encrypt(JSON.stringify(Object.fromEntries(swept)));
    }
    await this.store.putSecret('memory-ai', 'passive-swept', value).catch((err: Error) => console.warn(`[memory-ai] could not write the retire sweep state: ${err.message}`));
  }

  /**
   * The next closure entry (one that says "shut down", "removed", "replaced by ...", not yet swept or
   * changed) and its candidates: written before the closure, not pinned, active, semantically/lexically close
   * or in the same project, at most 14 entries. A closure with no candidates counts as swept without a model call.
   */
  async nextPassiveSweep(): Promise<{ closure: MemoryEntry; candidates: MemoryEntry[] } | null> {
    const swept = await this.passiveSwept();
    const all = await this.memory.all();
    const closures = all
      .filter((e) => !isPassive(e) && e.category !== 'insight' && isClosure(e) && swept.get(e.key) !== e.revision && !this.skipping(`retire:${e.key}`, String(e.revision)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const closure of closures.slice(0, 5)) {
      const closedAt = Date.parse(closure.updatedAt);
      const near = await this.memory.contextFor(closure.text, 8000).catch(() => [] as MemoryEntry[]);
      const sameProject = closure.project ? all.filter((e) => e.project === closure.project) : [];
      const seen = new Set<string>();
      const candidates = [...near, ...sameProject].filter((e) => {
        if (seen.has(e.key)) return false;
        seen.add(e.key);
        // Another closure entry ("X was shut down") describes the closure itself and is current information: not a candidate.
        // A repository entry imported from GitHub (`repo`) describes the code; the repository stays even when the deployment
        // is removed ("Tracker server deleted" ≠ "no Tracker repository"): the brain does not retire it on its own
        return e.key !== closure.key && !e.pinned && !isPassive(e) && !isArchived(e) && !isClosure(e) && !e.tags.includes('repo') && e.category !== 'insight' && Date.parse(e.createdAt) <= closedAt;
      }).slice(0, 14);
      if (candidates.length) return { closure, candidates };
      await this.markSwept(closure);
    }
    return null;
  }

  /** Retired entries to compact: long, not yet compacted, retired at least 3 days ago (batches of 8) */
  async nextCompactBatch(): Promise<MemoryEntry[] | null> {
    const now = Date.now();
    const list = (await this.memory.all()).filter((e) => isPassive(e) && !isCompacted(e) && !e.pinned && e.text.length > COMPACT_MIN_SOURCE && now - Date.parse(e.updatedAt) >= COMPACT_GRACE_MS && !this.skipping(`compact:${e.key}`, String(e.revision)));
    return list.length ? list.slice(0, 8) : null;
  }

  /** Entries with no hints or with changed text (batches of 20; archived entries and insights excluded) */
  async nextHintsBatch(): Promise<MemoryEntry[] | null> {
    await this.memory.hints.load();
    const all = await this.memory.all();
    this.memory.hints.prune(new Set(all.map((e) => e.key)));
    // No budget is spent on a retired entry (a system that no longer runs)
    const live = all.filter((e) => !isArchived(e) && !isPassive(e) && e.category !== 'insight');
    const batch = this.memory.hints.missing(live, 20, (e) => this.skipping(`hints:${e.key}`, hintVersion(e)));
    return batch.length ? batch : null;
  }

  async nextEvalBatch(): Promise<MemoryEntry[] | null> {
    const cases = await this.evals.cases();
    const all = await this.memory.all();
    const target = Math.min(60, Math.max(10, Math.round(all.length / 2)));
    if (cases.filter((c) => c.source === 'auto').length >= target) return null;
    const covered = new Set(cases.flatMap((c) => c.keys));
    const batch = all.filter((e) => !covered.has(e.key) && e.category !== 'insight' && !this.skipping(`eval:${e.key}`, String(e.revision)))
      .sort((a, b) => createHash('sha1').update(a.key).digest('hex').localeCompare(createHash('sha1').update(b.key).digest('hex')))
      .slice(0, 5);
    return batch.length ? batch : null;
  }

  /** Measures the question set and stores the run (no model call) */
  async runEval(): Promise<EvalRun> {
    const run = await measure(this.memory, await this.evals.cases());
    this.lastEvalAt = Date.now();
    if (run.valid) {
      await this.evals.saveRun(run);
      console.log(`[memory-ai] eval: ${run.valid} questions · ${run.recall5}% in top 5 · ${run.inContext}% in context · MRR ${run.mrr}`);
    }
    return run;
  }

  // ---------------------------------------------------------------- reflection

  async digests(): Promise<Array<{ at: string; digest: string; insights: string[] }>> {
    const row = await this.store.getSecret('memory-ai', 'digests').catch(() => null);
    try { return row ? JSON.parse(decrypt(row.value)) : []; } catch { return []; }
  }

  /** 7 days have passed since the last reflection and memory holds enough entries */
  async reflectDue(): Promise<boolean> {
    const s = await this.settings.get();
    if (!s.reflect) return false;
    const last = (await this.digests())[0];
    if (last && Date.now() - Date.parse(last.at) < 7 * 86_400_000) return false;
    return (await this.memory.all()).length >= 10;
  }

  /** Insights and a "what changed this week" digest from the last 7 days of changes (a single strong-model call) */
  async reflectNow(): Promise<{ ok: boolean; model: string | null; digest: string; saved: string[]; note?: string; actions?: Array<Record<string, unknown>> }> {
    const started = Date.now();
    const weekAgo = Date.now() - 7 * 86_400_000;
    const all = await this.memory.all(true);
    const changed = all.filter((e) => Date.parse(e.updatedAt) > weekAgo && e.category !== 'insight').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 60);
    const trashed = (await this.memory.deleted()).filter((d) => Date.parse(d.deletedAt) > weekAgo).slice(0, 20);
    const changes = [
      ...changed.map((e) => `[${e.key}] (${e.category}${e.project ? `, ${e.project}` : ''}, ${Date.parse(e.createdAt) > weekAgo ? 'new' : 'updated'}${isArchived(e) ? ', no longer valid' : ''}) ${e.text}`),
      ...trashed.map((d) => `[${d.entry.key}] moved to trash: ${d.reason}`),
    ].join('\n');
    const events = (await this.historySince(weekAgo, 60)).map((h) => {
      const d = h.detail as { job?: string; note?: string; message?: string } | null;
      return `${h.at.slice(0, 16)} ${h.operation}${d?.job ? `/${d.job}` : ''} ${h.ok ? 'ok' : 'error'} ${(d?.note ?? d?.message ?? '').slice(0, 140)}`;
    }).join('\n');
    const existing = all.filter((e) => e.category === 'insight' && !isArchived(e));
    const r = await this.ai.reflect(changes || '(no changes)', events || '(no jobs)', existing);
    if (r.model && r.ok) this.countCall();
    const saved: string[] = [];
    const outcomes: Array<Record<string, unknown>> = [];
    if (r.ok) {
      await this.memory.plan('reflect', r.model, { digest: r.digest, insights: r.insights }, async () => {
        for (const i of r.insights.filter((x) => x.confidence >= 0.8)) {
          // A new insight is written directly; changing an existing insight needs approval from a different family (otherwise
          // it goes to the queue); entries of other kinds and pinned entries are never changed
          const out = await this.ai.saveInsight(i, { proposer: r.model ?? '', mode: 'reflect' }).catch((err: Error) => ({ action: 'create', key: i.key, applied: false, reason: redactSecrets(err?.message ?? String(err)).text.slice(0, 200) }) as Record<string, unknown>);
          outcomes.push(out);
          if (out.applied === true) saved.push(String(out.key));
        }
      });
      const list = await this.digests();
      list.unshift({ at: new Date().toISOString(), digest: r.digest, insights: saved });
      let value = encrypt(JSON.stringify(list.slice(0, 12)));
      for (let n = 11; value.length > 15_000 && n > 1; n--) value = encrypt(JSON.stringify(list.slice(0, n)));
      await this.store.putSecret('memory-ai', 'digests', value);
    }
    await this.record('reflect', r.ok, r.model, { job: 'reflect', digest: r.digest, insights: saved, note: r.note, actions: outcomes }, Date.now() - started);
    return { ok: r.ok, model: r.model, digest: r.digest, saved, note: r.note, actions: outcomes };
  }

  /**
   * Last bridge times (pair id → epoch ms). The settings row is limited to 16 KB: the pair key is stored
   * as a short digest and the time in seconds; entries older than 60 days and the oldest ones that do not fit
   * are dropped. The old format (full key → ISO) is still read. Bridges built in this process are also kept in
   * memory: even if the write fails, the same pair is not picked again (otherwise the brain would bridge the
   * same pair for hours).
   */
  private bridgedNow = new Map<string, number>();
  private async bridges(): Promise<Record<string, number>> {
    const row = await this.store.getSecret('memory-ai', 'bridges').catch(() => null);
    let raw: Record<string, unknown> = {};
    try { raw = row ? JSON.parse(decrypt(row.value)) : {}; } catch { raw = {}; }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      const at = typeof v === 'number' ? v * 1000 : Date.parse(String(v));
      if (Number.isFinite(at)) out[/^[0-9a-f]{16}$/.test(k) ? k : bridgeId(k)] = at;
    }
    for (const [k, at] of this.bridgedNow) out[k] = Math.max(out[k] ?? 0, at);
    return out;
  }
  private async saveBridges(done: Record<string, number>): Promise<void> {
    const cutoff = Date.now() - 60 * 86_400_000;
    let list = Object.entries(done).map(([k, at]) => [/^[0-9a-f]{16}$/.test(k) ? k : bridgeId(k), at] as [string, number]).filter(([, at]) => at >= cutoff).sort((x, y) => y[1] - x[1]);
    const encode = () => encrypt(JSON.stringify(Object.fromEntries(list.map(([k, at]) => [k, Math.round(at / 1000)]))));
    let value = encode();
    while (value.length > SECRET_BUDGET && list.length > 1) { list = list.slice(0, Math.floor(list.length * 0.9)); value = encode(); }
    await this.store.putSecret('memory-ai', 'bridges', value);
  }

  /** The two semantically closest clusters whose bridge is the oldest (or was never built) */
  async nextBridge(everyDays: number) {
    const list = (await this.memory.clusters()).filter((c) => c.cluster.members.length >= 2 && c.cluster.centroid.length);
    if (list.length < 2) return null;
    const done = await this.bridges();
    const cutoff = Date.now() - everyDays * 86_400_000;
    const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
    const pairs: Array<{ a: (typeof list)[number]; b: (typeof list)[number]; key: string; s: number; last: number }> = [];
    for (const a of list) {
      const near = list.filter((b) => b !== a).map((b) => ({ b, s: dot(a.cluster.centroid, b.cluster.centroid) })).sort((x, y) => y.s - x.s).slice(0, 2);
      for (const { b, s } of near) {
        const key = [a.cluster.anchor.key, b.cluster.anchor.key].sort().join('|');
        // A pair that recently failed is skipped: the head of the queue does not block
        if (pairs.some((p) => p.key === key) || this.skipping(`bridge:${key}`, memberHash([...a.cluster.members, ...b.cluster.members].map((m) => m.key)))) continue;
        const last = done[bridgeId(key)] ?? 0;
        if (last < cutoff) pairs.push({ a, b, key, s, last });
      }
    }
    pairs.sort((x, y) => x.last - y.last || y.s - x.s);
    return pairs[0] ?? null;
  }

  async bridgeClusters(pair: { a: { cluster: { members: MemoryEntry[] }; theme: { name: string } | null }; b: { cluster: { members: MemoryEntry[] }; theme: { name: string } | null }; key: string }) {
    const name = (x: typeof pair.a) => x.theme?.name ?? x.cluster.members[0]!.key;
    const r = await this.ai.bridgeThemes({ name: name(pair.a), members: pair.a.cluster.members }, { name: name(pair.b), members: pair.b.cluster.members }, this.sample('bridge'));
    if (r.model && r.ok) this.countCall();
    if (r.ok) {
      const id = bridgeId(pair.key), now = Date.now();
      this.bridgedNow.set(id, now);
      const done = await this.bridges();
      done[id] = now;
      await this.saveBridges(done).catch((err: Error) => console.warn(`[memory-ai] could not write the bridge time: ${err.message}`));
      const changed = r.links.flatMap((l) => ((l.changes ?? []) as Array<{ after: MemoryEntry }>).map((c) => c.after));
      if (changed.length) await this.memory.markOrganized(changed);
    }
    return { ...r, left: name(pair.a), right: name(pair.b) };
  }

  /** The largest semantic cluster (at least 3 entries) with no summary / a stale one / changed members; a cluster that recently failed is skipped */
  async nextTheme(reviewDays: number) {
    const cutoff = Date.now() - reviewDays * 86_400_000;
    const list = await this.memory.clusters();
    // A (stale) summary not grounded in the members' current text is re-summarized too
    const fresh = await this.memory.freshSummary();
    return list.find(({ cluster, theme, overlap }) => !this.skipping(`theme:${cluster.anchor.key}`, memberHash(cluster.members.map((m) => m.key))) && cluster.members.length >= 3 && (!theme || overlap < 0.8 || Date.parse(theme.updatedAt) < cutoff || !fresh({ summary: theme.summary, members: theme.members }))) ?? null;
  }

  async summarizeCluster(job: { cluster: { members: MemoryEntry[]; anchor: MemoryEntry }; theme: { id: string } | null }) {
    const r = await this.ai.summarizeTheme(job.cluster.members, this.sample('theme'));
    // An ungrounded summary is a model call too: it counts against the budget
    if (r.model && (r.ok || r.called)) this.countCall();
    if (r.ok && r.name && r.summary !== undefined) {
      const id = `t-${createHash('sha1').update(job.cluster.anchor.key).digest('hex').slice(0, 16)}`;
      await this.memory.plan('theme', r.model, { id, name: r.name, summary: r.summary, members: job.cluster.members.length, conflicts: r.conflicts }, () => this.memory.saveTheme({ id, name: r.name!, summary: r.summary!, members: job.cluster.members.map((m) => m.key), conflicts: r.conflicts, updatedAt: new Date().toISOString() }, job.theme ? [job.theme.id] : []));
      const changed = r.links.flatMap((l) => ((l.changes ?? []) as Array<{ after: MemoryEntry }>).map((c) => c.after));
      if (changed.length) await this.memory.markOrganized(changed);
    }
    return { ...r, members: job.cluster.members.length };
  }

  /** Passes an entry to the model together with its semantic neighbours, linked entries and Vault/document candidates */
  async organizeSeed(seed: MemoryEntry) {
    const all = await this.memory.all();
    const selected = new Map<string, MemoryEntry>([[seed.key, seed]]);
    const semantic = await this.memory.semantic.neighbours(seed, all, 4).catch(() => null);
    const nearby = semantic ? semantic.map((n) => n.entry) : (await this.memory.contextFor(`${seed.text} ${seed.project ?? ''}`, 4000)).filter((e) => e.key !== seed.key).slice(0, 4);
    const linked = all.filter((e) => seed.tags.includes(`related:${e.key}`)).slice(0, 2);
    const sameProject = seed.project ? all.filter((e) => e.key !== seed.key && e.project === seed.project).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 1) : [];
    for (const e of [...nearby, ...linked, ...sameProject]) selected.set(e.key, e);
    const entries: MemoryEntry[] = [];
    let size = 0;
    for (const e of selected.values()) {
      const n = JSON.stringify(e).length;
      if (size + n <= 4000) { entries.push(e); size += n; }
    }
    const links = await this.linkCandidates(seed).catch(() => ({ vault: [], docs: [] }) as LinkCandidates);
    const result = await this.ai.process(
      `Focus entry: ${seed.key}. The candidates are the semantically closest entries. If newer information clearly invalidates an older state of the same subject, remove the old one with delete and replacementKey. ` +
      'Merge duplicates of the same fact with merge, record a semantic relation with link, fix an obvious spelling/factual error with update; if the focus entry clearly describes a given Vault item or document, link it with link_vault/link_doc. When in doubt, leave actions empty. At most two actions.',
      true, entries, links,
    );
    if (result.model && result.mode === 'ai') this.countCall();
    if (result.mode === 'ai') {
      // The reviewed focus entry and the entries changed in this run must not re-enter the queue
      const touched = new Map<string, MemoryEntry>();
      for (const e of await this.memory.all()) if (e.key === seed.key) touched.set(e.key, e);
      for (const a of result.actions) {
        for (const c of (a.changes ?? []) as Array<{ after: MemoryEntry }>) touched.set(c.after.key, c.after);
        if (a.after) touched.set((a.after as MemoryEntry).key, a.after as MemoryEntry);
      }
      await this.memory.markOrganized([...touched.values()]);
      await this.memory.flushUsage().catch(() => undefined);
    }
    result.note = `${result.note ? `${result.note} ` : ''}Reviewed: ${entries.map((e) => e.key).join(', ')}.`;
    return result;
  }
}
