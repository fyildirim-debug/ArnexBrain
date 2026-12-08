/**
 * OpenCode Go quota reading and pace control.
 *
 * The Go plan is limited by three windows: rolling 5 hours (20%), weekly (50%), monthly (100%).
 * The server tries `GET <baseUrl>/usage` with its own key (the data the provider's dashboard uses;
 * it is not officially documented, so several response formats are read). If it cannot be read,
 * the pace is set only by the call counter and the reaction to a 429.
 *
 * The pace is derived from the budget, not inflated by a guess: for each window, "dollars left up
 * to the target share ÷ hours left until the reset" is the hourly spending allowance. Because the
 * monthly window is $60 and lasts 20+ days it is almost always the tightest one; so the hourly
 * rate takes its share from what is left of the month in a way that lasts until the end of the
 * month. If more is spent, what is left shrinks and the rate drops by itself. The cost per call is
 * measured from the change of the quota percentages against the number of calls (the user's own
 * usage is included, so the measurement stays on the cautious side).
 */

export interface QuotaWindow {
  name: 'rolling' | 'weekly' | 'monthly';
  percent: number;
  resetsAt: string | null;
  lengthMs: number;
  blocked: boolean;
}

export interface QuotaState {
  source: 'api';
  at: string;
  windows: QuotaWindow[];
}

const LENGTH: Record<QuotaWindow['name'], number> = {
  rolling: 5 * 3_600_000,
  weekly: 7 * 86_400_000,
  monthly: 30 * 86_400_000,
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/** Converts the different response formats into one; null when not recognised */
export function parseQuota(body: unknown, now = Date.now()): QuotaWindow[] | null {
  if (!body || typeof body !== 'object') return null;
  const root = body as Record<string, unknown>;
  const src = (root.usage && typeof root.usage === 'object' ? root.usage : root.windows && typeof root.windows === 'object' ? root.windows : root) as Record<string, unknown>;
  const aliases: Record<QuotaWindow['name'], string[]> = {
    rolling: ['rolling', 'rolling5h', 'fiveHour', 'five_hour', '5h'],
    weekly: ['weekly', 'week'],
    monthly: ['monthly', 'month'],
  };
  const out: QuotaWindow[] = [];
  for (const name of Object.keys(aliases) as QuotaWindow['name'][]) {
    const key = aliases[name].find((k) => src[k] && typeof src[k] === 'object');
    if (!key) continue;
    const w = src[key] as Record<string, unknown>;
    let percent = num(w.percent) ?? num(w.usagePercent) ?? num(w.usage_percent);
    if (percent === null) {
      const used = num(w.usageDollars) ?? num(w.used);
      const limit = num(w.limitDollars) ?? num(w.limit);
      if (used !== null && limit) percent = (used / limit) * 100;
    }
    if (percent === null) continue;
    let resetsAt: string | null = typeof w.resetsAt === 'string' ? w.resetsAt : typeof w.resets_at === 'string' ? w.resets_at : null;
    const inSec = num(w.resetInSec) ?? num(w.resets_in_seconds) ?? num(w.resetInSeconds);
    if (!resetsAt && inSec !== null) resetsAt = new Date(now + inSec * 1000).toISOString();
    const status = String(w.status ?? 'ok').toLowerCase();
    out.push({ name, percent: Math.max(0, Math.min(100, percent)), resetsAt, lengthMs: LENGTH[name], blocked: /block|limit|exceed|exhaust|denied/.test(status) || percent >= 100 });
  }
  return out.length ? out : null;
}

/** Reads the quota; when it cannot be read, returns the reason (for the panel and the server log) */
export async function fetchQuota(baseUrl: string, apiKey: string, fetcher: typeof fetch = fetch): Promise<{ quota: QuotaState | null; error: string | null }> {
  try {
    const res = await fetcher(`${baseUrl.replace(/\/+$/, '')}/usage`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'user-agent': 'arnexbrain-memory/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { quota: null, error: `HTTP ${res.status}` };
    const windows = parseQuota(await res.json().catch(() => null));
    return windows ? { quota: { source: 'api', at: new Date().toISOString(), windows }, error: null } : { quota: null, error: 'response format not recognised' };
  } catch (err) {
    return { quota: null, error: (err as Error).message || 'connection error' };
  }
}

/** Dollar value of the windows (Go plan) */
export const LIMIT_USD: Record<QuotaWindow['name'], number> = { rolling: 12, weekly: 30, monthly: 60 };
/** Default cost per call ($) while there is no measurement; the first measurement replaces it with the real one */
export const PRIOR_USD_PER_CALL = 0.004;

/**
 * Estimated pace of the automatic mode while the quota cannot be read: the monthly share spread
 * evenly over 30 days, halved because the cost cannot be measured (target 80% → ~8 calls per hour).
 * On a 429 it waits on top of that.
 */
export function blindRate(target: number): number {
  return Math.min(MAX_BRAIN_RATE, Math.round(((target / 100) * LIMIT_USD.monthly / (30 * 24) / PRIOR_USD_PER_CALL / 2) * 10) / 10);
}

/**
 * Hourly call ceiling of the brain. The first plan was 12–15 calls per hour (a cautious reading of
 * the OpenCode Go terms). Because a call on the flash models costs ~$0.0006, at 15 the brain could
 * spend only ~11% of the monthly quota, so the ceiling was raised to 60. Spending is still limited
 * by the target share (targetUsage) and by what is left in the windows; the rate never exceeds 60
 * per hour.
 */
export const MAX_BRAIN_RATE = 60;

/** Measures the cost per call as the change of the quota percentage ÷ the number of calls */
export interface CostMeter {
  anchor: { at: number; calls: number; weekly: number | null; monthly: number | null } | null;
  usdPerCall: number | null;
  samples: number;
}

export function updateMeter(m: CostMeter, q: QuotaState, calls: number, now = Date.now()): CostMeter {
  const pct = (name: 'weekly' | 'monthly') => q.windows.find((w) => w.name === name)?.percent ?? null;
  const current = { at: now, calls, weekly: pct('weekly'), monthly: pct('monthly') };
  const a = m.anchor;
  if (!a) return { ...m, anchor: current };
  // If a window was reset or the counter went backwards (restart), the measurement starts over
  if ((current.weekly !== null && a.weekly !== null && current.weekly < a.weekly) || (current.monthly !== null && a.monthly !== null && current.monthly < a.monthly) || calls < a.calls) return { ...m, anchor: current };
  const dc = calls - a.calls;
  // The window with the finest resolution: weekly 1% = $0.30, monthly 1% = $0.60. It waits for at least 2 points and 5 calls
  const dUsd = current.weekly !== null && a.weekly !== null && current.weekly - a.weekly >= 2 ? (current.weekly - a.weekly) / 100 * LIMIT_USD.weekly
    : current.monthly !== null && a.monthly !== null && current.monthly - a.monthly >= 2 ? (current.monthly - a.monthly) / 100 * LIMIT_USD.monthly : null;
  if (dUsd === null || dc < 5) return m;
  const measured = dUsd / dc;
  const usdPerCall = m.usdPerCall ? m.usdPerCall * 0.5 + measured * 0.5 : measured;
  return { anchor: current, usdPerCall, samples: m.samples + 1 };
}

export interface PacePlan {
  /** Calls per hour */
  rate: number;
  /** Hourly spending allowance ($) */
  usdPerHour: number;
  limiting: QuotaWindow['name'] | null;
  /** A window reached the target: stop until this time */
  pauseUntil: number | null;
  reason: string;
}

const money = (v: number) => `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`;
/** Cost per call: ~$0.0004–0.0009 in the ledger; 3 decimals would show all of them as $0.000/$0.001 */
const perCall = (v: number) => `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`;
const label = (n: QuotaWindow['name']) => (n === 'rolling' ? '5-hour' : n === 'weekly' ? 'Weekly' : 'Monthly');

/**
 * Hourly rate from the remaining budget. `target` is the largest share (%) of each window that is set
 * aside for the background. The rolling 5-hour window does not accumulate: its allowance is a
 * continuous rate (target × $12 / 5 hours).
 */
export function planPace(q: QuotaState, target: number, usdPerCall: number | null, now = Date.now(), min = 2, max = MAX_BRAIN_RATE, costLabel?: string): PacePlan {
  const cost = usdPerCall && usdPerCall > 0 ? usdPerCall : PRIOR_USD_PER_CALL;
  let best: { usd: number; name: QuotaWindow['name']; text: string } | null = null;
  for (const w of q.windows) {
    const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (w.blocked || w.percent >= target) {
      return { rate: 0, usdPerHour: 0, limiting: w.name, pauseUntil: Number.isFinite(resets) ? resets : now + 3_600_000, reason: `${label(w.name)} window at ${Math.round(w.percent)}% (background share ${target}%); waiting ${Number.isFinite(resets) ? `until ${new Date(resets).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'for 1 hour'}` };
    }
    let usd: number, text: string;
    if (w.name === 'rolling') {
      usd = (target / 100) * LIMIT_USD.rolling / 5;
      text = `5-hour continuous allowance ${money(usd)}/hour`;
    } else {
      const hours = Number.isFinite(resets) ? Math.max(1, (resets - now) / 3_600_000) : w.lengthMs / 3_600_000;
      const left = ((target - w.percent) / 100) * LIMIT_USD[w.name];
      usd = left / hours;
      text = `${label(w.name)} ${Math.round(w.percent)}% used, ${money(left)} left / ${hours >= 48 ? `${Math.round(hours / 24)} days` : `${Math.round(hours)} hours`} → ${money(usd)}/hour`;
    }
    if (!best || usd < best.usd) best = { usd, name: w.name, text };
  }
  if (!best) return { rate: min, usdPerHour: 0, limiting: null, pauseUntil: null, reason: 'No quota window' };
  const rate = Math.round(Math.min(max, Math.max(min, best.usd / cost)) * 10) / 10;
  return { rate, usdPerHour: best.usd, limiting: best.name, pauseUntil: null, reason: `${best.text} · per call ~${perCall(cost)} (${usdPerCall ? costLabel ?? 'measured' : 'default'}) → ${rate} calls per hour` };
}
