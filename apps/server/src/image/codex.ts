import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactText } from '../redact.js';

/**
 * Codex CLI wrapper: ChatGPT account login (device code), login status and logout.
 * The child process does NOT inherit the server's environment: secrets such as ARNEX_MASTER_KEY and the admin password
 * never reach Codex or the model it runs. Only the variables below are passed through.
 */
const PASS_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/**
 * Settings added to every command: the session file lives in CODEX_HOME/auth.json (no keychain in the
 * container; persistent disk), no update check (the version is fixed in the image)
 */
export const AUTH_STORE = ['-c', 'cli_auth_credentials_store="file"', '-c', 'check_for_update_on_startup=false'];

/** The device code is valid for 15 minutes; the process is shut down shortly after */
const DEVICE_CODE_TTL_MS = 15 * 60_000;

export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** Error text goes to the user: secrets are redacted, length is capped */
export const tail = (s: string, n = 600): string => redactText(stripAnsi(s).trim()).slice(-n);

export class CodexError extends Error {}

export interface CodexOptions {
  /** codex executable (on PATH or a full path) */
  bin: string;
  /** CODEX_HOME: the session file and generated images live here */
  home: string;
}

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface LoginStatus {
  /** false if codex was not found */
  installed: boolean;
  loggedIn: boolean;
  method: 'chatgpt' | 'api_key' | 'other' | null;
  /** E-mail and plan of the ChatGPT account (from the id_token; the token itself is never written anywhere) */
  email?: string;
  plan?: string;
  detail: string;
  checkedAt: string;
}

export interface DeviceLogin {
  url: string;
  code: string;
  startedAt: string;
  expiresAt: string;
}

export class CodexCli {
  constructor(readonly opts: CodexOptions) {}

  env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k];
    env.CODEX_HOME = this.opts.home;
    env.HOME = this.opts.home;
    env.NO_COLOR = '1';
    env.TERM = 'dumb';
    return env;
  }

  async ensureHome(): Promise<void> {
    await fs.mkdir(this.opts.home, { recursive: true, mode: 0o700 });
    // Even if the folder already exists, keep the session file accessible to the server user only
    await fs.chmod(this.opts.home, 0o700).catch(() => undefined);
  }

  spawn(args: string[], opts: { cwd?: string; stdin?: boolean } = {}): ChildProcess {
    return spawn(this.opts.bin, args, {
      cwd: opts.cwd ?? this.opts.home,
      env: this.env(),
      stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      // Process group: on timeout Codex's child processes are killed too
      detached: true,
    });
  }

  /** Short command (login status, logout): output is capped at 64 KB by default (`limit`: for large outputs such as the model catalog) */
  run(args: string[], timeoutMs = 20_000, limit = 65_536): Promise<ProcResult> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let child: ChildProcess;
      try {
        child = this.spawn(args);
      } catch (err) {
        resolve({ code: null, stdout: '', stderr: (err as Error).message, timedOut: false });
        return;
      }
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => { if (stdout.length < limit) stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 65_536) stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: stderr + (err as NodeJS.ErrnoException).code + ' ' + err.message, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
  }
}

export function killTree(child: ChildProcess | null): void {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Decodes the JWT body (signature is not verified; only e-mail and plan are read, for display) */
function jwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * ChatGPT (Codex) session: status, device-code login, logout. Only one login flow runs at a time.
 * The contents of the session file (tokens) never appear in any response, log or error text.
 */
export class CodexAccount {
  private child: ChildProcess | null = null;
  private pending: DeviceLogin | null = null;
  private cancelled = false;
  private starting: Promise<DeviceLogin> | null = null;
  private cache: LoginStatus | null = null;
  lastError: string | null = null;
  lastLoginAt: string | null = null;

  constructor(readonly cli: CodexCli, private readonly cacheMs = 60_000) {}

  get authFile(): string {
    return path.join(this.cli.opts.home, 'auth.json');
  }

  forget(): void {
    this.cache = null;
  }

  async status(fresh = false): Promise<LoginStatus> {
    if (!fresh && this.cache && Date.now() - Date.parse(this.cache.checkedAt) < this.cacheMs) return this.cache;
    await this.cli.ensureHome().catch(() => undefined);
    const r = await this.cli.run(['login', ...AUTH_STORE, 'status']);
    const text = stripAnsi(`${r.stdout}\n${r.stderr}`);
    const checkedAt = new Date().toISOString();
    if (r.code === null && /ENOENT/.test(r.stderr)) {
      return (this.cache = { installed: false, loggedIn: false, method: null, detail: 'Codex CLI is not installed on the server', checkedAt });
    }
    const loggedIn = r.code === 0 && /Logged in/i.test(text);
    const method = !loggedIn ? null : /ChatGPT/i.test(text) ? 'chatgpt' : /API key/i.test(text) ? 'api_key' : 'other';
    const out: LoginStatus = { installed: true, loggedIn, method, detail: loggedIn ? text.match(/Logged in[^\n]*/i)?.[0]?.trim() ?? 'Logged in' : 'Not logged in', checkedAt };
    if (loggedIn) Object.assign(out, await this.identity());
    this.cache = out;
    return out;
  }

  /** auth.json → id_token → e-mail and ChatGPT plan. No other field is read. */
  private async identity(): Promise<{ email?: string; plan?: string }> {
    try {
      const raw = JSON.parse(await fs.readFile(this.authFile, 'utf8')) as { tokens?: { id_token?: unknown } };
      const claims = jwtClaims(raw.tokens?.id_token);
      if (!claims) return {};
      const auth = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
      const email = typeof claims.email === 'string' ? claims.email : undefined;
      const plan = typeof auth?.chatgpt_plan_type === 'string' ? auth.chatgpt_plan_type : undefined;
      return { email, plan };
    } catch {
      return {};
    }
  }

  current(): DeviceLogin | null {
    if (this.pending && Date.parse(this.pending.expiresAt) < Date.now()) this.cancel();
    return this.pending;
  }

  /**
   * Starts `codex login --device-auth` and returns the link and the one-time code. The process waits
   * in the background until the user confirms the code (the session file is written) or the code expires.
   */
  start(): Promise<DeviceLogin> {
    const now = this.current();
    if (now) return Promise.resolve(now);
    // Two concurrent clicks must not spawn two login processes
    this.starting ??= this.spawnLogin().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async spawnLogin(): Promise<DeviceLogin> {
    await this.cli.ensureHome();
    this.cancelled = false;
    this.lastError = null;
    const child = this.cli.spawn(['login', ...AUTH_STORE, '--device-auth']);
    this.child = child;
    let out = '';
    let err = '';
    return new Promise<DeviceLogin>((resolve, reject) => {
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        killTree(child);
        reject(new CodexError(message));
      };
      const firstCode = setTimeout(() => fail('Login code was not received within 30 seconds: ' + (tail(err) || tail(out) || 'Codex did not respond')), 30_000);
      const expire = setTimeout(() => { if (this.child === child) this.cancel('The login code has expired'); }, DEVICE_CODE_TTL_MS + 30_000);
      expire.unref();
      const scan = () => {
        if (settled) return;
        const text = stripAnsi(out);
        const url = text.match(/https:\/\/[^\s]+/)?.[0];
        const after = text.slice(Math.max(0, text.search(/code/i)));
        const code = after.match(/\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/)?.[0];
        if (!url || !code) return;
        settled = true;
        clearTimeout(firstCode);
        const startedAt = new Date();
        this.pending = { url, code, startedAt: startedAt.toISOString(), expiresAt: new Date(startedAt.getTime() + DEVICE_CODE_TTL_MS).toISOString() };
        resolve(this.pending);
      };
      child.stdout?.on('data', (d: Buffer) => { if (out.length < 16_384) out += d.toString('utf8'); scan(); });
      child.stderr?.on('data', (d: Buffer) => { if (err.length < 16_384) err += d.toString('utf8'); });
      child.on('error', (e) => {
        clearTimeout(expire);
        fail(`Could not run Codex: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'not installed on the server' : e.message}`);
      });
      child.on('close', (code) => {
        clearTimeout(firstCode);
        clearTimeout(expire);
        const hadCode = !!this.pending && this.child === child;
        if (this.child === child) {
          this.child = null;
          this.pending = null;
        }
        this.cache = null;
        if (code === 0 && hadCode) {
          this.lastLoginAt = new Date().toISOString();
          this.lastError = null;
        } else if (hadCode && !this.cancelled) {
          this.lastError = 'Login did not complete' + (tail(err) ? `: ${tail(err, 300)}` : '');
        }
        fail('The login process closed without giving a code' + (tail(err) ? `: ${tail(err, 300)}` : ''));
      });
    });
  }

  cancel(reason?: string): void {
    this.cancelled = true;
    if (reason) this.lastError = reason;
    const child = this.child;
    this.child = null;
    this.pending = null;
    killTree(child);
  }

  async logout(): Promise<void> {
    this.cancel();
    const r = await this.cli.run(['logout', ...AUTH_STORE]);
    this.cache = null;
    // If codex logout could not delete the file (version difference), remove the session file by hand
    await fs.rm(this.authFile, { force: true });
    if (r.code !== 0 && !/Not logged in/i.test(stripAnsi(r.stdout + r.stderr))) this.lastError = 'Logout warning: ' + tail(r.stderr || r.stdout, 300);
  }
}

// ---------------------------------------------------------------- usage window (quota)

export interface QuotaWindow {
  percent: number;
  windowMin?: number;
  resetsAt?: string;
}

export interface Quota {
  primary?: QuotaWindow;
  secondary?: QuotaWindow;
  at: string;
}

export function findKey(value: unknown, key: string, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 6) return undefined;
  if (key in (value as Record<string, unknown>)) return (value as Record<string, unknown>)[key];
  for (const v of Object.values(value as Record<string, unknown>)) {
    const hit = findKey(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function toWindow(raw: unknown): QuotaWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const percent = Number(r.used_percent);
  if (!Number.isFinite(percent)) return undefined;
  const min = Number(r.window_minutes);
  const reset = r.resets_at;
  const resetsAt = typeof reset === 'number' ? new Date(reset * (reset < 1e12 ? 1000 : 1)).toISOString() : typeof reset === 'string' ? reset : undefined;
  return { percent, ...(Number.isFinite(min) ? { windowMin: min } : {}), ...(resetsAt ? { resetsAt } : {}) };
}

/** Reads the rate_limits object (Codex usage window) from a JSONL event */
export function parseQuota(line: string): Quota | null {
  if (!line.includes('rate_limits')) return null;
  try {
    const rl = findKey(JSON.parse(line), 'rate_limits') as Record<string, unknown> | undefined;
    if (!rl) return null;
    const primary = toWindow(rl.primary);
    const secondary = toWindow(rl.secondary);
    if (!primary && !secondary) return null;
    return { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), at: new Date().toISOString() };
  } catch {
    return null;
  }
}
