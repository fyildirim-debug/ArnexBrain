import { PRICES, poolMultiplier } from '../memory/model-bench.js';
import type { AttemptRecord } from '../memory/json-client.js';
import { RowConflict, W, type RowStore, type StoredRow } from '../store/rows.js';
import { V3 } from '../store/schema.js';
import type { AppendQueue } from './queue.js';

/**
 * Model call ledger (model_ledger): one row per attempt inside `requestModelJson`.
 * Cost: list price (per 1M tokens, model-bench PRICES) and pool cost (× pool multiplier).
 * For a model with an unknown price the cost is empty, `priced=false`. Rows are written through the evidence queue
 * (buffered, without waiting); if the ledger cannot be written the model call is not affected.
 */

export interface LedgerRecord extends AttemptRecord {
  tier?: string;
  session?: string;
  operation?: string;
  jobId?: string;
  episodeId?: string;
}

export interface LedgerSummary {
  calls24h: number;
  okRate: number | null;
  poolUsd24h: number;
  poolUsd30d: number;
  byModel: Array<{ model: string; calls: number; ok: number; poolUsd: number }>;
}

export function ledgerCost(model: string, inTok: number | null, outTok: number | null): { listUsd: number | null; poolUsd: number | null; priced: boolean } {
  const p = PRICES[model];
  if (!p || inTok === null || outTok === null) return { listUsd: null, poolUsd: null, priced: !!p };
  const listUsd = (inTok * p.input + outTok * p.output) / 1_000_000;
  return { listUsd, poolUsd: listUsd * poolMultiplier(model), priced: true };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const DAY_MS = 86_400_000;
/** How long model ledger rows are kept */
export const LEDGER_RETENTION_DAYS = 90;

/** Incremental ledger summary: time of the last row read, daily pool cost, rows of the last 24 hours */
interface LedgerAggRow { t: number; day: string; model: string; ok: boolean; poolUsd: number }
interface LedgerAgg { lastAt: string; days: Map<string, number>; recent: LedgerAggRow[] }

export class Ledger {
  private seq = 0;
  private cache: { at: number; value: LedgerSummary } | null = null;

  constructor(
    private readonly rows: RowStore,
    private readonly writerId: string,
    private readonly queue: AppendQueue,
  ) {}

  /** Writes without waiting; the promise resolves once written (an error does not go back to the caller) */
  add(rec: LedgerRecord): Promise<void> {
    const seq = ++this.seq;
    const id = `${this.writerId}-l${seq.toString(16).padStart(10, '0')}`;
    const cost = ledgerCost(rec.model, rec.inTok, rec.outTok);
    const data = {
      at: new Date().toISOString(), writerId: this.writerId, seq, callId: rec.callId, model: rec.model, requestedModel: rec.requestedModel, tier: rec.tier ?? null,
      session: rec.session ?? null, operation: rec.operation ?? null, attempt: rec.attempt, inTok: rec.inTok, outTok: rec.outTok, cachedTok: rec.cachedTok, reasoningTok: rec.reasoningTok,
      ms: Math.round(rec.ms), httpStatus: rec.httpStatus, ok: rec.ok, finishReason: rec.finishReason, errorClass: rec.errorClass, listUsd: cost.listUsd, poolUsd: cost.poolUsd,
      priced: cost.priced, jobId: rec.jobId ?? null, episodeId: rec.episodeId ?? null,
    };
    this.cache = null;
    return this.queue
      .push(async () => {
        try {
          await this.rows.create(V3.ledger, id, data);
        } catch (err) {
          // Lost reply: the row was already written
          if (!(err instanceof RowConflict)) throw err;
        }
      }, false, { bytes: 1024, label: 'ledger' })
      .catch(() => undefined);
  }

  /**
   * Panel summary: calls and success rate over the last 24 hours, pool cost over 24 hours / 30 days (60 s cache).
   * The ledger is read incrementally: 30 days on the first call, then only rows newer than the last one read (at 60
   * calls per hour 30 days is ~45 thousand rows, 100 per page: re-reading from the start on every panel refresh would cost
   * hundreds of requests). Concurrent requests wait for the same read.
   */
  async summary(): Promise<LedgerSummary> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.value;
    const agg = await this.refresh();
    const byModel = new Map<string, { model: string; calls: number; ok: number; poolUsd: number }>();
    for (const r of agg.recent) {
      const m = byModel.get(r.model) ?? { model: r.model, calls: 0, ok: 0, poolUsd: 0 };
      m.calls++;
      if (r.ok) m.ok++;
      m.poolUsd = round(m.poolUsd + r.poolUsd);
      byModel.set(m.model, m);
    }
    const value: LedgerSummary = {
      calls24h: agg.recent.length,
      okRate: agg.recent.length ? Math.round((agg.recent.filter((r) => r.ok).length / agg.recent.length) * 1000) / 1000 : null,
      poolUsd24h: round(agg.recent.reduce((n, r) => n + r.poolUsd, 0)),
      poolUsd30d: round([...agg.days.values()].reduce((n, v) => n + v, 0)),
      byModel: [...byModel.values()].sort((a, b) => b.calls - a.calls),
    };
    this.cache = { at: Date.now(), value };
    return value;
  }

  private agg: LedgerAgg | null = null;
  private inflight: Promise<LedgerAgg> | null = null;

  /**
   * Folds the rows newer than the last read (30 days back on the first call) into the daily totals and the
   * last-24-hour list. If a read fails midway nothing is folded in (the next call reads from the same place).
   * Of two rows in the same millisecond the later-written one could be skipped (single writer, ordered queue: not in practice).
   */
  private refresh(): Promise<LedgerAgg> {
    this.inflight ??= (async () => {
      const now = Date.now();
      const since = now - 30 * DAY_MS;
      const prev = this.agg;
      const from = prev?.lastAt ?? new Date(since).toISOString();
      const fresh: LedgerAggRow[] = [];
      let lastAt = from;
      let cursor: string | undefined;
      for (;;) {
        const page = await this.rows.list(V3.ledger, { where: [W.gt('at', from)], order: [['at', 'asc']], limit: 100, cursorAfter: cursor, select: ['at', 'model', 'ok', 'poolUsd'] });
        for (const r of page) fresh.push({ t: Date.parse(String(r.at)), day: String(r.at).slice(0, 10), model: String(r.model), ok: !!r.ok, poolUsd: Number(r.poolUsd ?? 0) });
        if (page.length) lastAt = String(page[page.length - 1]!.at);
        if (page.length < 100 || fresh.length >= 100_000) break;
        cursor = page[page.length - 1]!.$id;
      }
      const days = new Map(prev?.days ?? []);
      for (const r of fresh) days.set(r.day, (days.get(r.day) ?? 0) + r.poolUsd);
      const cutDay = new Date(since).toISOString().slice(0, 10);
      for (const d of [...days.keys()]) if (d < cutDay) days.delete(d);
      const recent = [...(prev?.recent ?? []), ...fresh].filter((r) => r.t >= now - DAY_MS);
      this.agg = { lastAt, days, recent };
      return this.agg;
    })().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /**
   * Pool cost and successful call count of brain calls within the last `ms` (real cost per call for
   * pacing). The cost of failed but priced attempts is also summed; the divisor is successful calls,
   * because the hourly budget counts successful calls. Model benchmark (`bench`) rows are not counted: sparse and
   * expensive candidate models would inflate the brain's per-call cost for 24 hours. The pool cost
   * (list × pool multiplier) is in the same unit as the quota's window percentage: a model with a monthly limit of $15
   * drains a $60 pool 4 times faster. At most 5,000 rows are read (24 hours at 60 calls per hour ≈ 1,500).
   */
  async recentCost(ms = 86_400_000): Promise<{ ok: number; attempts: number; poolUsd: number }> {
    const since = new Date(Date.now() - ms).toISOString();
    let ok = 0, attempts = 0, poolUsd = 0, read = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.rows.list(V3.ledger, { where: [W.gte('at', since)], order: [['at', 'asc']], limit: 100, cursorAfter: cursor, select: ['ok', 'poolUsd', 'tier'] });
      read += page.length;
      for (const r of page) {
        if (r.tier === 'bench') continue;
        attempts++;
        if (r.ok) ok++;
        poolUsd += Number(r.poolUsd ?? 0);
      }
      if (page.length < 100 || read >= 5000) break;
      cursor = page[page.length - 1]!.$id;
    }
    return { ok, attempts, poolUsd: round(poolUsd) };
  }

  /**
   * Retention: deletes rows older than `days` (default 90; the panel reads 30 days, pacing 24 hours).
   * At most `max` rows per run, so a long-neglected table is trimmed over several daily runs.
   */
  async prune(days = LEDGER_RETENTION_DAYS, max = 20_000): Promise<number> {
    const before = new Date(Date.now() - days * DAY_MS).toISOString();
    let removed = 0;
    while (removed < max) {
      const page = await this.rows.list(V3.ledger, { where: [W.lt('at', before)], order: [['at', 'asc']], limit: 100, select: ['at'] });
      for (const r of page) if (await this.rows.remove(V3.ledger, r.$id)) removed++;
      if (page.length < 100) break;
    }
    if (removed) this.cache = null;
    return removed;
  }

  /** On startup: success times of the last 24 hours' calls (so the hourly/daily budget does not reset on restart) */
  async recentOk(): Promise<number[]> {
    const rows = await this.rows.list(V3.ledger, { where: [W.gte('at', new Date(Date.now() - 86_400_000).toISOString()), W.eq('ok', true)], order: [['at', 'asc']], limit: 5000, select: ['at'] });
    return rows.map((r) => Date.parse(String(r.at))).filter(Number.isFinite);
  }
}
