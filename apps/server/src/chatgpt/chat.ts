import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { AUTH_STORE, findKey, killTree, parseQuota, tail, type CodexCli, type Quota } from '../image/codex.js';
import { redactText } from '../redact.js';

/**
 * The brain's ChatGPT provider: model calls go through the Codex CLI on the server, using the owner's
 * ChatGPT subscription (no separate API charge). The login is the SAME one the image skill uses
 * (CODEX_HOME/auth.json; device-code login from the Images page of the panel): no second login is needed.
 * The usage limit is shared too: the brain, image generation and the owner's own Codex usage consume the
 * same windows (5 hours, week); the window info returned on every call lets the brain throttle itself.
 *
 * Codex is a coding AGENT and the brain hands it memory entries as data. So that text inside an entry
 * cannot make the agent do work, every call is locked down:
 *  - the child process does NOT inherit the server's environment (CodexCli.env: ARNEX_MASTER_KEY, the admin password ... are not passed),
 *  - shell, apps, plugins, browser, computer use, sub-agents and image generation are off,
 *  - web search is off, the file system is read-only (`--sandbox read-only`),
 *  - the working folder is an empty per-call folder, the session is not written to disk (`--ephemeral`), and it is deleted afterwards.
 */

/** Pseudo address in the brain's model client: requests to it go to the Codex CLI instead of HTTP */
export const CHATGPT_ENDPOINT = 'codex-cli://chat/completions';
/** If no model is chosen, Codex's default model for the subscription is used (no `-m`) */
export const CHATGPT_AUTO = 'chatgpt-auto';

/** Disabled features: the model has no tools and only produces text */
const OFF = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'daemon_auto_start', 'image_generation'];
/** Upper time limit of a single model call (the caller may pass a shorter signal) */
const CALL_TIMEOUT_MS = 300_000;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high']);

export class ChatGptError extends Error {}

export interface ChatMessage { role: string; content: string }

export interface ChatReply {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  /** Usage windows reported during the call (5 hours / week); null if none were reported */
  quota: Quota | null;
}

/**
 * A "return JSON only" rule that lives only in the system instruction is not reliable with agent CLIs
 * (some models answer in prose unless the instruction is repeated in the request): the instruction is also written at the start of the request
 * text, and for a call that wants JSON the format is repeated at the end.
 */
const JSON_TAIL = 'RESPONSE FORMAT: Write only a single valid JSON object. The first character must be { and the last character }. Add no markdown, code block, explanation or any other text. ' +
  // Models may leave out schema fields or copy the example value verbatim (confidence 0), and actions are then dropped for "insufficient confidence"
  'Write ALL of the fields that appear in the JSON schema in the instruction; do not skip any. Values in the schema such as 0.0 or "short reason" are placeholders: write the real value in their place (confidence: a number between 0 and 1 showing how sure you are of this action, 0.9 or higher for an action you are sure of).';
export function composePrompt(system: string, user: string, json: boolean): string {
  const parts = system ? [`INSTRUCTION (follow strictly):\n${system}`, `INPUT:\n${user}`] : [user];
  if (json) parts.push(JSON_TAIL);
  return parts.join('\n\n');
}

export interface ChatGptModel {
  /** The name (slug) passed with `-m` */
  id: string;
  name: string;
  description: string;
  /** The model's default reasoning effort (informational) */
  effort: string | null;
}

/**
 * Models the account can use: the `codex debug models` catalog (refreshed per account when logged in;
 * otherwise the catalog bundled with the binary). Only those shown in the picker (`visibility: list`), in priority order.
 * The catalog is a large JSON (it contains a system instruction per model): only name and description are read.
 */
export async function codexModels(cli: CodexCli): Promise<ChatGptModel[]> {
  await cli.ensureHome().catch(() => undefined);
  const r = await cli.run(['debug', 'models', ...AUTH_STORE], 45_000, 8 * 1024 * 1024);
  if (r.code !== 0) throw new ChatGptError(`Could not fetch the model list: ${tail(r.stderr, 200) || (r.timedOut ? 'timed out' : `codex exit code ${r.code ?? 'none'}`)}`);
  let raw: unknown;
  try { raw = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); } catch { throw new ChatGptError('Could not read the model list (unexpected output)'); }
  const list = (raw as { models?: unknown })?.models;
  if (!Array.isArray(list)) throw new ChatGptError('Could not read the model list (no models field)');
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  return list
    .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && (m as Record<string, unknown>).visibility === 'list' && /^[\w.:-]{1,150}$/.test(String((m as Record<string, unknown>).slug ?? '')))
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((m) => ({ id: String(m.slug), name: str(m.display_name, 80) || String(m.slug), description: str(m.description, 200), effort: str(m.default_reasoning_level, 20) || null }));
}

/**
 * The subscription's usage windows (5 hours / week): read with the `account/rateLimits/read` call of
 * Codex's app-server interface (the path the IDE extension uses). It is not a model call and spends no
 * usage. The `codex exec --json` output does not carry this info, so it is read separately.
 * Returns null if not logged in or if it cannot be read.
 */
export async function codexRateLimits(cli: CodexCli, timeoutMs = 25_000): Promise<Quota | null> {
  await cli.ensureHome().catch(() => undefined);
  return new Promise((resolve) => {
    let child: ReturnType<CodexCli['spawn']>;
    try {
      child = cli.spawn(['app-server', ...AUTH_STORE], { stdin: true });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value: Quota | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.end();
      killTree(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const send = (message: Record<string, unknown>) => { child.stdin?.write(`${JSON.stringify(message)}\n`); };
    const toWindow = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return undefined;
      const w = raw as Record<string, unknown>;
      const percent = Number(w.usedPercent);
      if (!Number.isFinite(percent)) return undefined;
      const min = Number(w.windowDurationMins);
      const reset = Number(w.resetsAt);
      return { percent, ...(Number.isFinite(min) && min > 0 ? { windowMin: min } : {}), ...(Number.isFinite(reset) && reset > 0 ? { resetsAt: new Date(reset * (reset < 1e12 ? 1000 : 1)).toISOString() } : {}) };
    };
    child.stdin?.on('error', () => undefined);
    child.stderr?.on('data', () => undefined);
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        let msg: { id?: unknown; result?: Record<string, unknown>; error?: unknown };
        try { msg = JSON.parse(line) as typeof msg; } catch { return; }
        if (msg.id === 1) {
          if (!msg.result) return finish(null);
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) {
          const limits = msg.result?.rateLimits as Record<string, unknown> | undefined;
          const primary = toWindow(limits?.primary);
          const secondary = toWindow(limits?.secondary);
          finish(primary || secondary ? { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), at: new Date().toISOString() } : null);
        }
      });
    }
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'arnexbrain', title: 'ArnexBrain', version: '1.0.0' } } });
  });
}

/** Error class: the brain's back-off logic looks at the HTTP status (401 login, 429 quota, 5xx provider) */
export function errorStatus(message: string): number {
  if (/not (?:logged|signed) in|log ?in again|sign in|unauthori[sz]ed|authenticat|refresh token|token (?:expired|invalid)|\b401\b/i.test(message)) return 401;
  if (/usage limit|rate limit|quota|too many requests|\b429\b|limit (?:reached|exceeded)|out of (?:credits|usage)/i.test(message)) return 429;
  if (/ENOENT|not installed/i.test(message)) return 503;
  return 502;
}

/**
 * Content-free shape summary of the reply (field names and types; NO text values). It lets you see in the
 * log what the model wrote differently when it does not follow the schema: `{actions:[4]{action:string,key:string,confidence:0}}`.
 */
export function jsonShape(text: string): string | null {
  let value: unknown;
  try { value = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch { return null; }
  const key = (k: string) => k.replace(/[^\p{L}\p{N}_.-]/gu, '?').slice(0, 24);
  const shape = (x: unknown, depth: number): string => {
    if (x === null) return 'null';
    if (Array.isArray(x)) return `[${x.length}]${x.length && depth < 3 ? shape(x[0], depth + 1) : ''}`;
    if (typeof x !== 'object') return typeof x;
    if (depth >= 3) return '{…}';
    return `{${Object.entries(x as Record<string, unknown>).slice(0, 24).map(([k, v]) => `${key(k)}:${k === 'confidence' && typeof v === 'number' ? (v === 0 ? '0' : v > 1 ? '>1' : 'number') : shape(v, depth + 1)}`).join(',')}}`;
  };
  return shape(value, 0).slice(0, 600);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strings = (line: string, key: string): string[] => {
  try {
    const out: string[] = [];
    const walk = (v: unknown, depth: number): void => {
      if (!v || typeof v !== 'object' || depth > 6) return;
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (k === key && typeof x === 'string') out.push(x);
        else walk(x, depth + 1);
      }
    };
    walk(JSON.parse(line), 0);
    return out;
  } catch {
    return [];
  }
};

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  /** The reply must be a single JSON object (all of the brain's calls) */
  json?: boolean;
  /** Reasoning effort: minimal | low | medium | high (default low) */
  effort?: string;
}

/**
 * A single model call: `codex exec`, prompt from stdin; the reply is the last agent message (the `-o` file; if
 * missing, the last agent_message in the JSONL stream). Usage windows and token counts are read from JSONL events.
 */
export async function codexChat(cli: CodexCli, req: ChatRequest, signal?: AbortSignal | null): Promise<ChatReply> {
  await cli.ensureHome();
  const work = path.join(cli.opts.home, 'brain', randomUUID());
  await fs.mkdir(work, { recursive: true, mode: 0o700 });
  try {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const user = req.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
    const lastFile = path.join(work, 'last-message.txt');
    const effort = req.effort && EFFORTS.has(req.effort) ? req.effort : 'low';
    const args = ['exec', ...AUTH_STORE, '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--color', 'never', '--json', '-C', work, '-o', lastFile,
      ...OFF.flatMap((f) => ['--disable', f]), '-c', 'web_search="disabled"', '-c', `model_reasoning_effort="${effort}"`];
    if (req.model && req.model !== CHATGPT_AUTO) args.push('-m', req.model);
    const run = await new Promise<{ code: number | null; timedOut: boolean; stderr: string; errors: string[]; message: string; usage: Record<string, unknown> | null; quota: Quota | null }>((resolve, reject) => {
      let child;
      try {
        child = cli.spawn(args, { cwd: work, stdin: true });
      } catch (err) {
        reject(new ChatGptError(`Could not run Codex: ${(err as Error).message}`));
        return;
      }
      let stderr = '', message = '', timedOut = false;
      let usage: Record<string, unknown> | null = null;
      let quota: Quota | null = null;
      const errors: string[] = [];
      const kill = () => { timedOut = true; killTree(child); };
      const timer = setTimeout(kill, CALL_TIMEOUT_MS);
      if (signal?.aborted) kill();
      else signal?.addEventListener('abort', kill, { once: true });
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(composePrompt(system, user, req.json === true));
      child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString('utf8')).slice(-8192); });
      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          quota = parseQuota(line) ?? quota;
          if (/"type"\s*:\s*"(error|turn\.failed)"/.test(line)) errors.push(...strings(line, 'message').map((m) => m.slice(0, 400)));
          else if (line.includes('agent_message')) message = strings(line, 'text').at(-1) ?? message;
          else if (line.includes('turn.completed')) {
            try { usage = (findKey(JSON.parse(line), 'usage') as Record<string, unknown> | undefined) ?? usage; } catch { /* the event line is not JSON */ }
          }
        });
      }
      child.on('error', (err) => {
        done();
        reject(new ChatGptError(`Could not run Codex: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT, not installed on the server' : err.message}`));
      });
      child.on('close', (code) => { done(); resolve({ code, timedOut, stderr, errors: errors.slice(-5), message, usage, quota }); });
    });
    if (run.timedOut) {
      const err = new Error('The ChatGPT reply did not arrive in time (timeout)');
      err.name = 'TimeoutError';
      throw err;
    }
    const text = (await fs.readFile(lastFile, 'utf8').catch(() => '')).trim() || run.message.trim();
    // Codex also writes transient reconnects as `error` events ("Reconnecting... 2/5"): if the reply
    // arrived at the end of the turn they are not errors; a failure is an exit code or an empty reply
    if (run.code !== 0 || !text) {
      // The error text is redacted only on the truncated piece (the secret redactor is not run on the whole output)
      const reason = run.errors.at(-1) || tail(run.stderr, 300) || (text ? '' : 'the model produced no reply') || `codex exit code ${run.code ?? 'none'}`;
      throw new ChatGptError(redactText(reason.slice(0, 1200)).slice(0, 300));
    }
    const u = run.usage ?? {};
    return { text, inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), cachedTokens: num(u.cached_input_tokens), reasoningTokens: num(u.reasoning_output_tokens), quota: run.quota };
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * `fetch`-shaped transport: the brain's model client (json-client.ts) expects an OpenAI-compatible endpoint;
 * this function answers the same request with the Codex CLI and returns a `Response` in the OpenAI format.
 * That way retry, JSON validation, the time budget and the model ledger work with the same code for both providers.
 */
export function codexFetch(cli: CodexCli, opts: { effort?: () => string | undefined; onQuota?: (quota: Quota) => void } = {}): typeof fetch {
  let lastLogged = '';
  let shapeLoggedAt = 0;
  // Each distinct reply shape is logged once (no content): deviations from the schema show up here
  const shapes = new Set<string>();
  return (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let payload: { model?: string; messages?: ChatMessage[] };
    try { payload = JSON.parse(String(init?.body ?? '{}')) as typeof payload; } catch { payload = {}; }
    const messages = (payload.messages ?? []).filter((m) => m && typeof m.content === 'string');
    if (!messages.length) return new Response(JSON.stringify({ error: 'empty request' }), { status: 400 });
    try {
      const reply = await codexChat(cli, { model: payload.model, messages, json: true, effort: opts.effort?.() }, init?.signal);
      if (reply.quota) opts.onQuota?.(reply.quota);
      const form = jsonShape(reply.text);
      if (form && shapes.size < 200 && !shapes.has(form)) { shapes.add(form); console.log(`[chatgpt] reply shape: ${form}`); }
      // The brain expects a single JSON object: if the reply does not look like one, its shape is logged (at most once a minute)
      const shaped = reply.text.trim();
      if (!(shaped.startsWith('{') && shaped.endsWith('}')) && Date.now() - shapeLoggedAt > 60_000) {
        shapeLoggedAt = Date.now();
        const piece = (part: string, n: number, end = false) => { const clean = redactText(part).replace(/\s+/g, ' '); return end ? clean.slice(-n) : clean.slice(0, n); };
        console.warn(`[chatgpt] reply is not a single JSON object: length=${shaped.length} head="${piece(shaped.slice(0, 400), 200)}" tail="${piece(shaped.slice(-300), 120, true)}"`);
      }
      return new Response(JSON.stringify({
        model: payload.model ?? CHATGPT_AUTO,
        usage: { prompt_tokens: reply.inputTokens, completion_tokens: reply.outputTokens, prompt_tokens_details: { cached_tokens: reply.cachedTokens }, completion_tokens_details: { reasoning_tokens: reply.reasoningTokens } },
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: reply.text } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    } catch (err) {
      // A timeout goes to the caller unchanged: the client retries with a shorter reply
      if ((err as Error).name === 'TimeoutError') throw err;
      const message = (err as Error).message;
      const status = errorStatus(message);
      // The same error repeated back to back does not flood the log
      if (message !== lastLogged) { lastLogged = message; console.warn(`[chatgpt] call failed (counted as HTTP ${status}): ${message}`); }
      return new Response(JSON.stringify({ error: message }), { status, headers: status === 429 ? { 'retry-after': '5' } : {} });
    }
  }) as typeof fetch;
}
