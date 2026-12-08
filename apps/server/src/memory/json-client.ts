import { randomUUID } from 'node:crypto';

/** Time budget tier: routine jobs are short, heavy jobs (theme, area, bridge, reflection, verification) long */
export type ModelTier = 'routine' | 'heavy';

/** Record of one attempt (model ledger): handed to `onAttempt` whenever an attempt ends */
export interface AttemptRecord {
  /** Groups the attempts of one requestModelJson call */
  callId: string;
  model: string;
  requestedModel: string;
  /** 0 or 1 */
  attempt: number;
  inTok: number | null;
  outTok: number | null;
  cachedTok: number | null;
  reasoningTok: number | null;
  ms: number;
  httpStatus: number | null;
  ok: boolean;
  finishReason: string | null;
  /** timeout · http_429 · http_5xx · http_4xx · network · content · truncated · refusal */
  errorClass: string | null;
}

export type ModelConfig = {
  apiKey: string;
  endpoint: string;
  model: string;
  /** Routine when omitted */
  tier?: ModelTier;
  /** Fixed Go session id per job type (for the provider-side prompt cache); "general" when omitted */
  session?: string;
  /**
   * Total time limit of the call (ms; retry included). When it is shorter than the tier budget, both the
   * attempt time and the total time drop to it (e.g. cross-family approval: the job must not stretch by
   * minutes while it waits for approval).
   */
  maxMs?: number;
  actualModel?: string;
  attempts?: Array<{model: string; finishReason: string; outputTokens: number | null; inputTokens?: number | null; ms?: number}>;
  /** Whenever an attempt ends (success, truncation, content error, refusal, HTTP error, timeout, network) */
  onAttempt?: (rec: AttemptRecord) => void;
};
type Message = { role: string; content: string };

export function parseModelObject(raw: string): Record<string, unknown> {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/<think>/i.test(text)) throw new Error('The model did not finish its final answer');
  const candidates: string[] = [];
  let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (start < 0) { if (char === '{') {start = i; depth = 1;} continue; }
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) { candidates.push(text.slice(start, i + 1)); start = -1; }
  }
  if (start >= 0 || candidates.length !== 1 || text.startsWith('[')) throw new Error('The model did not return a single, complete JSON object');
  try {
    const value = JSON.parse(candidates[0]!);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('The model JSON is malformed'); }
}

/**
 * Model families that can think (they spend reasoning tokens before the answer: GLM, MiMo, DeepSeek,
 * Kimi, Qwen3, MiniMax …). They get low reasoning effort and a wide token limit from the first attempt
 * on; otherwise the thinking eats the time budget and the answer is cut off before it reaches the JSON.
 */
const THINKING = /^glm-|^mimo-|deepseek|kimi|qwen3|minimax|thinking|reason|(?:^|-)r1(?:-|$)/i;

/**
 * Time per attempt and total time limit of the call. Heavy jobs run on the strong model with a large
 * context: they do not fit the routine budget (shorter limits cut them off at 35/50/81 s).
 */
export const TIME_BUDGET: Record<ModelTier, { attemptMs: number; deadlineMs: number }> = {
  routine: { attemptMs: 60_000, deadlineMs: 110_000 },
  heavy: { attemptMs: 180_000, deadlineMs: 300_000 },
};
/** Cautious generation speed (tokens/s) used to fit the token limit into the time; the slowest measured model does ~70 */
const TOKENS_PER_SEC = 120;
/** Pause before the retry after a 429 / 5xx; Retry-After when present (at most 5 s) */
const RETRY_PAUSE_MS = 250;
/** First-attempt limit learned per model: doubled when a truncated answer is seen (as far as the time budget allows) */
const learnedBudget = new Map<string, number>();
/** Models that reject the `reasoning_effort` parameter (after one 400 it is not sent again) */
const noEffort = new Set<string>();

/** For tests and diagnostics: reset the learned limits */
export function resetModelBudgets(): void { learnedBudget.clear(); noEffort.clear(); }

/** Most tokens that can be generated within the attempt time (at least 1024, at most 16384) */
export function fitTokens(attemptMs: number): number {
  return Math.max(1024, Math.min(16384, Math.round((attemptMs / 1000 - 5) * TOKENS_PER_SEC)));
}

/** Error that is not retried (refusal, authorisation, invalid request) */
class FinalError extends Error {}

const isAbort = (err: unknown) => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /aborted|timed? ?out/i.test(err.message));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Asks for a single JSON object; retries at most once. Retried: a format error, truncation at the token
 * limit, a timeout (with a smaller limit and low reasoning effort), 429 and 5xx, a connection error.
 * A refusal, a 4xx and the content filter are not retried.
 */
export async function requestModelJson(config: ModelConfig, messages: Message[], fetcher: typeof fetch = fetch, validate: (value: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
  const tierBudget = TIME_BUDGET[config.tier ?? 'routine'];
  const cap = config.maxMs && config.maxMs > 0 ? config.maxMs : Infinity;
  const budget = { attemptMs: Math.min(tierBudget.attemptMs, cap), deadlineMs: Math.min(tierBudget.deadlineMs, cap) };
  // Fixed id per job type: the same system instruction goes to the same session, so the provider cache works
  const session = 'arnexbrain-memory-' + String(config.session ?? 'general').replace(/[^\w-]/g, '').slice(0, 40);
  const deadline = Date.now() + budget.deadlineMs;
  config.attempts = [];
  const model = config.model;
  config.actualModel = model;
  let problem = 'No model response';
  let last: 'none' | 'truncated' | 'aborted' | 'provider' | 'content' = 'none';
  const callId = randomUUID();
  // A ledger write never fails the call
  const note = (attempt: number, started: number, rec: Partial<AttemptRecord>) => {
    try {
      config.onAttempt?.({ callId, model, requestedModel: config.model, attempt, inTok: null, outTok: null, cachedTok: null, reasoningTok: null, ms: Date.now() - started, httpStatus: null, ok: false, finishReason: null, errorClass: null, ...rec });
    } catch { /* the ledger could not be written */ }
  };
  const thinking = THINKING.test(model);
  const fit = fitTokens(budget.attemptMs);
  // The first-attempt limit is fixed when the call starts; what this call learns applies to later calls only
  const first = Math.min(fit, learnedBudget.get(model) ?? (thinking ? 6144 : 3000));
  let previous = first;
  for (let attempt = 0; attempt < 2; attempt++) {
    const maxTokens = !attempt ? first
      // After a timeout a shorter answer is requested: the same limit would exceed the time again
      : last === 'aborted' ? Math.max(512, Math.floor(previous / 2))
      : last === 'truncated' ? Math.min(fit, first * 2)
      // 429 / 5xx / connection: the same request is sent again
      : last === 'provider' ? first
      : Math.min(fit, Math.max(first, thinking ? 8192 : 4096));
    previous = maxTokens;
    const timeout = Math.min(budget.attemptMs, deadline - Date.now());
    if (timeout < 1000) break;
    const effort = (thinking || last === 'aborted') && !noEffort.has(model);
    const payload = {model, messages: attempt ? [{role: 'system', content: 'Produce only the requested JSON object. Do not add explanations or Markdown. At most 1 action; keep texts and reasons short. ' + messages.filter(m => m.role === 'system').map(m => m.content).join('\n')}, ...messages.filter(m => m.role !== 'system')] : messages, temperature: 0, max_tokens: maxTokens, response_format: {type: 'json_object'}, ...(effort ? {reasoning_effort: 'low'} : {})};
    const send = (body: object) => fetcher(config.endpoint, {
      method: 'POST', redirect: 'error',
      headers: {authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json', 'user-agent': 'arnexbrain-memory/1.0', 'x-opencode-session': session},
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const started = Date.now();
    let pause = 0;
    try {
      let response = await send(payload);
      // If the provider does not know the reasoning effort parameter, try once without it and remember that
      if (effort && response.status === 400) {
        noEffort.add(model);
        const { reasoning_effort: _drop, ...plain } = payload as typeof payload & { reasoning_effort?: string };
        response = await send(plain);
      }
      if (!response.ok) {
        problem = `Model API HTTP ${response.status}`;
        note(attempt, started, { httpStatus: response.status, errorClass: response.status === 429 ? 'http_429' : response.status >= 500 ? 'http_5xx' : 'http_4xx' });
        if (response.status !== 429 && response.status < 500) throw new FinalError(problem);
        last = 'provider';
        const after = Number(response.headers.get('retry-after'));
        pause = Number.isFinite(after) && after > 0 ? Math.min(5000, after * 1000) : RETRY_PAUSE_MS;
      } else {
        const body = await response.json() as {usage?: {completion_tokens?: number; prompt_tokens?: number; prompt_tokens_details?: {cached_tokens?: number}; completion_tokens_details?: {reasoning_tokens?: number}}; choices?: Array<{finish_reason?: string; message?: {content?: unknown; refusal?: unknown}}>} ;
        const choice = body.choices?.[0];
        config.attempts.push({model, finishReason: choice?.finish_reason ?? 'unknown', outputTokens: body.usage?.completion_tokens ?? null, inputTokens: body.usage?.prompt_tokens ?? null, ms: Date.now() - started});
        const usage = { httpStatus: response.status, finishReason: choice?.finish_reason ?? null, inTok: body.usage?.prompt_tokens ?? null, outTok: body.usage?.completion_tokens ?? null, cachedTok: body.usage?.prompt_tokens_details?.cached_tokens ?? null, reasoningTok: body.usage?.completion_tokens_details?.reasoning_tokens ?? null };
        if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') {
          note(attempt, started, { ...usage, errorClass: 'refusal' });
          throw new FinalError('The model refused the request; memory was not changed');
        }
        if (choice?.finish_reason === 'length' || choice?.finish_reason === 'max_tokens') {
          note(attempt, started, { ...usage, errorClass: 'truncated' });
          // Later calls start with a wider limit for this model; a limit that does not fit the time budget is not learned
          last = 'truncated';
          learnedBudget.set(model, Math.min(fit, Math.max(learnedBudget.get(model) ?? 0, maxTokens * 2)));
          problem = 'The model response was cut off at the token limit';
        } else {
          last = 'content';
          const content = choice?.message?.content;
          const raw = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '';
          try {
            if (!raw.trim()) throw new Error('The model produced no final text answer');
            const result = parseModelObject(raw);
            if (!validate(result)) throw new Error('The model JSON fields do not match the expected shape');
            note(attempt, started, { ...usage, ok: true });
            return result;
          } catch (error) {
            problem = error instanceof Error ? error.message : 'The model JSON is malformed';
            note(attempt, started, { ...usage, errorClass: 'content' });
          }
        }
      }
    } catch (err) {
      if (err instanceof FinalError) throw err;
      if (isAbort(err)) {
        last = 'aborted';
        note(attempt, started, { errorClass: 'timeout', finishReason: 'timeout' });
        config.attempts.push({model, finishReason: 'timeout', outputTokens: null, ms: Date.now() - started});
        problem = `No model response within ${Math.round(timeout / 1000)} s (timeout)`;
      } else {
        // A dropped connection or a provider body that is not JSON (e.g. an HTML error page with a 200)
        last = 'provider';
        note(attempt, started, { errorClass: 'network' });
        const detail = (err as Error)?.message ?? 'unknown';
        problem = (err instanceof SyntaxError ? `The model API response could not be read (network): ${detail}` : `Model API connection error (fetch failed): ${detail}`).slice(0, 200);
        pause = RETRY_PAUSE_MS;
      }
    }
    if (attempt === 0 && pause) await sleep(Math.max(0, Math.min(pause, deadline - Date.now() - 5000)));
    if (Date.now() >= deadline) break;
  }
  throw new Error(`${problem} (model: ${config.actualModel}); the limited retry failed as well. Memory was not changed.`);
}
