import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { decrypt } from '../crypto.js';
import { REDACTED, maskSecretFieldsInText } from '../redact.js';
import type { Store } from '../store/types.js';
import { END_OF_OPTIONS, type ArgPart, type RequestDef, type ToolDef } from './manifest.js';
import { validateToolInput } from './params.js';
import type { Skill, ToolImage, ToolLink } from './registry.js';

export interface RunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  truncated: boolean;
  timedOut: boolean;
  /** The command that ran, or [METHOD, URL] (contains no secrets) */
  argv: string[];
  /** Image output of builtin tools (sent as MCP image content) */
  images?: ToolImage[];
  /** Extra links from builtin tools (MCP resource_link) */
  links?: ToolLink[];
}

export class SkillRunError extends Error {}

/** The mask placeholder without its brackets: a copy with the brackets stripped is caught too */
const REDACTED_MARK = REDACTED.slice(1, -1);

/**
 * Executes tool calls: script skills in a child process, http skills with fetch.
 * Secrets are decrypted from the store and used only as environment variables / config file / request headers.
 */
export class SkillRunner {
  constructor(private readonly store: Store) {}

  /** The skill's decrypted secrets (key → value). Missing required fields throw. */
  async resolveSecrets(skill: Skill): Promise<Record<string, string>> {
    const rows = await this.store.listSecrets(skill.manifest.name);
    const values: Record<string, string> = {};
    for (const def of skill.manifest.secrets) {
      const row = rows.find((r) => r.key === def.key);
      const v = row ? decrypt(row.value) : def.default;
      if (v === undefined || v === '') {
        if (def.required) throw new SkillRunError(`'${def.label}' (${def.key}) is not set for '${skill.manifest.title}'. Enter it in the panel.`);
        continue;
      }
      values[def.key] = v;
    }
    return values;
  }

  /** Missing required secret keys (for the panel status indicator) */
  async missingSecrets(skill: Skill): Promise<string[]> {
    const rows = await this.store.listSecrets(skill.manifest.name);
    return skill.manifest.secrets
      .filter((d) => d.required && !d.default && !rows.some((r) => r.key === d.key))
      .map((d) => d.key);
  }

  /**
   * Secret change notification (called by the panel endpoints). The config file is compared with
   * the real content on disk on every run, so there is no cache to clear.
   */
  invalidate(_skillName: string): void {}

  async run(skill: Skill, tool: ToolDef, rawInput: Record<string, unknown>, ctx: { userId?: string; clientId?: string } = {}): Promise<RunResult> {
    // Every path (MCP, brain_route, panel test run, memory probe) goes through the same strict validation:
    // an unknown key, a wrong type, a missing required value or an out-of-enum value is rejected without running
    const checked = validateToolInput(tool, rawInput);
    if (!checked.ok) throw new SkillRunError(`Invalid arguments (${skill.manifest.name}_${tool.name}): ${checked.message}`);
    // A placeholder read from masked output and sent back must not overwrite the real value in the real
    // system (a database row, an env setting, a server config, the Vault): an argument containing it is not run
    if (JSON.stringify(checked.data).includes(REDACTED_MARK)) {
      throw new SkillRunError(`The arguments contain a masked value (${REDACTED}); do not send this field, and if you need the real value, get it from the Vault`);
    }
    const r = await this.execute(skill, tool, checked.data, ctx);
    // The output goes to the client (MCP, panel) and, via the memory probe, to an external model: fields
    // named like secrets in JSON output (password, apiKey, secret ...) are masked. Except the Vault: vault_reveal exists to show the value.
    if (skill.manifest.name !== 'vault') r.stdout = maskSecretFieldsInText(r.stdout);
    return r;
  }

  private async execute(skill: Skill, tool: ToolDef, input: Record<string, unknown>, ctx: { userId?: string; clientId?: string }): Promise<RunResult> {
    if (skill.handlers) {
      const h = skill.handlers.get(tool.name);
      if (!h) throw new SkillRunError(`No such builtin tool: ${tool.name}`);
      const started = Date.now();
      const r = await h(input, ctx);
      return { ok: r.ok, exitCode: r.ok ? 0 : 1, stdout: r.text, stderr: '', ms: Date.now() - started, truncated: false, timedOut: false, argv: [skill.manifest.name, tool.name], ...(r.images?.length ? { images: r.images } : {}), ...(r.links?.length ? { links: r.links } : {}) };
    }
    const secrets = await this.resolveSecrets(skill);
    if (skill.manifest.kind === 'http') return this.runHttp(skill, tool, input, secrets);
    return this.runScript(skill, tool, input, secrets);
  }

  // ---------------------------------------------------------------- http

  private async runHttp(skill: Skill, tool: ToolDef, input: Record<string, unknown>, secrets: Record<string, string>): Promise<RunResult> {
    const http = skill.manifest.http!;
    const req = tool.request!;
    const started = Date.now();
    const { url, init } = buildRequest(http, req, input, secrets);
    const argv = [req.method, redactUrl(url, secrets)];
    const timeout = tool.timeoutMs ?? config.toolTimeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetchSameOrigin(url, { ...init, signal: ctrl.signal });
      const limit = config.toolOutputLimit;
      // The body is read as a stream; nothing past the limit is downloaded (an unbounded response cannot fill memory)
      const read = await readLimited(res, limit);
      let body = read.text;
      let truncated = read.truncated;
      const ct = res.headers.get('content-type') ?? '';
      if (!truncated && ct.includes('json')) {
        try {
          body = JSON.stringify(JSON.parse(body), null, 2);
        } catch {
          /* keep the raw text */
        }
      }
      if (body.length > limit) {
        body = safeSlice(body, limit);
        truncated = true;
      }
      const ok = res.ok;
      return {
        ok,
        exitCode: ok ? 0 : res.status,
        stdout: body,
        stderr: ok ? '' : `HTTP ${res.status} ${res.statusText}`,
        ms: Date.now() - started,
        truncated,
        timedOut: false,
        argv,
      };
    } catch (err) {
      const timedOut = (err as Error).name === 'AbortError';
      return { ok: false, exitCode: null, stdout: '', stderr: timedOut ? 'timed out' : (err as Error).message, ms: Date.now() - started, truncated: false, timedOut, argv };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- script

  private async materializeConfig(skill: Skill, secrets: Record<string, string>): Promise<void> {
    const cf = skill.manifest.configFile;
    if (!cf || !skill.runtimeDir) return;
    const rendered = JSON.stringify(renderTemplate(cf.template, secrets), null, 2);
    const target = insideRuntime(skill.runtimeDir, cf.path);
    // The real content on disk is checked, not a cached fingerprint: if the script or another
    // process changed the file (e.g. an old cache written by the script), it is rewritten from the template
    const current = await fs.readFile(target, 'utf8').catch(() => null);
    if (current === rendered) return;
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Unique temp file + rename: two concurrent calls do not pick up each other's half-written file,
    // and a script starting at the same time never reads a half-written config
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, rendered, { mode: 0o600 });
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  buildArgv(skill: Skill, tool: ToolDef, input: Record<string, unknown>): string[] {
    const entry = insideRuntime(skill.runtimeDir!, tool.entry ?? skill.manifest.entry!);
    return [entry, ...expandArgs(tool.args ?? [], input)];
  }

  private async runScript(skill: Skill, tool: ToolDef, input: Record<string, unknown>, secrets: Record<string, string>): Promise<RunResult> {
    await this.materializeConfig(skill, secrets);
    const argv = this.buildArgv(skill, tool, input);
    const timeout = tool.timeoutMs ?? config.toolTimeoutMs;
    const started = Date.now();

    return new Promise<RunResult>((resolve) => {
      const child = spawn(config.python, argv, {
        cwd: path.dirname(argv[0]!),
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: skill.runtimeDir!,
          LANG: 'C.UTF-8',
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
          ...(process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
          ...(process.env.REQUESTS_CA_BUNDLE ? { REQUESTS_CA_BUNDLE: process.env.REQUESTS_CA_BUNDLE } : {}),
          ...secrets,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group: on timeout it is killed together with its children
        detached: true,
      });
      let settled = false;
      const killTree = () => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      const limit = config.toolOutputLimit;
      const append = (which: 'out' | 'err', chunk: string) => {
        const cur = which === 'out' ? stdout : stderr;
        if (cur.length >= limit) {
          // Anything past the limit is read and discarded; the process is not killed (so a process that writes is not cut off midway)
          truncated = true;
          return;
        }
        const next = cur + chunk;
        if (which === 'out') stdout = next;
        else stderr = next;
      };
      // Stream decoder (StringDecoder): multi-byte UTF-8 characters (accents, emoji) split across chunks are not corrupted
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (s: string) => append('out', s));
      child.stderr.on('data', (s: string) => append('err', s));
      let drain: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        // Even if the pipes stay open (grandchild process) the call ends after 2 s at the latest
        drain = setTimeout(() => finish(null), 2000);
      }, timeout);
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (drain) clearTimeout(drain);
        if (stdout.length > limit) {
          stdout = safeSlice(stdout, limit);
          truncated = true;
        }
        if (stderr.length > limit) stderr = safeSlice(stderr, limit);
        resolve({ ok: code === 0 && !timedOut, exitCode: code, stdout, stderr, ms: Date.now() - started, truncated, timedOut, argv });
      };
      child.on('error', (err) => {
        stderr = `${stderr}\n${err.message}`.trim();
        finish(null);
      });
      child.on('exit', (code) => {
        // Kill any grandchild processes left in the group, then wait briefly for the pipes to drain
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* the group is already gone */
        }
        drain ??= setTimeout(() => finish(code), 1000);
      });
      child.on('close', (code) => finish(code));
    });
  }
}

// ---------------------------------------------------------------- helpers

const isEmpty = (v: unknown) => v === undefined || v === null || v === '';
const str = (v: unknown, json?: boolean) => (json || (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v));

/** Builds the URL + fetch options from HTTP tool input */
export function buildRequest(
  http: { baseUrl: string; headers: Record<string, string>; query: Record<string, string> },
  req: RequestDef,
  input: Record<string, unknown>,
  secrets: Record<string, string>,
): { url: string; init: RequestInit } {
  const fill = (s: string) => s.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => secrets[k] ?? '');
  const pathFilled = req.path.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k: string) => {
    const v = input[k];
    if (isEmpty(v)) throw new SkillRunError(`path parameter '${k}' is required`);
    // "." / ".." (or an encoded form such as %2e%2e) as a path segment could escape the baseUrl prefix
    if (isDotSegmentValue(String(v))) throw new SkillRunError(`path parameter '${k}' cannot be '.' or '..'`);
    return encodeURIComponent(String(v));
  });
  const base = fill(http.baseUrl).replace(/\/+$/, '');
  // The path always stays under baseUrl; an absolute URL cannot send a request to another host
  if (/^[a-z][a-z0-9+.-]*:/i.test(pathFilled) || pathFilled.startsWith('//')) throw new SkillRunError('request.path cannot be an absolute URL; give a relative path under baseUrl');
  const url = new URL(`${base}${pathFilled.startsWith('/') ? '' : '/'}${pathFilled}`);
  // Final check: the normalized URL must still be on the same origin and under the baseUrl path
  const baseParsed = new URL(base);
  const basePath = baseParsed.pathname.replace(/\/+$/, '');
  if (url.origin !== baseParsed.origin || !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) {
    throw new SkillRunError('The request path escapes the baseUrl prefix');
  }
  for (const [k, v] of Object.entries(http.query)) url.searchParams.set(k, fill(v));
  for (const k of req.query) {
    const v = input[k];
    if (isEmpty(v)) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, str(item));
    else url.searchParams.set(k, str(v));
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  for (const [k, v] of Object.entries(http.headers)) headers[k] = fill(v);
  for (const [k, v] of Object.entries(req.headers)) headers[k] = fill(v);

  let body: string | undefined;
  if (req.rawBody && !isEmpty(input[req.rawBody])) {
    const v = input[req.rawBody];
    body = typeof v === 'string' ? v : JSON.stringify(v);
    headers['Content-Type'] ??= 'application/json';
  } else if (req.body.length) {
    const obj: Record<string, unknown> = {};
    for (const k of req.body) if (!isEmpty(input[k])) obj[k] = input[k];
    if (req.encoding === 'form') {
      body = new URLSearchParams(Object.entries(obj).map(([k, v]): [string, string] => [k, str(v)])).toString();
      headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
    } else {
      body = JSON.stringify(obj);
      headers['Content-Type'] ??= 'application/json';
    }
  }
  return { url: url.toString(), init: { method: req.method, headers, body } };
}

/**
 * Follows redirects by hand: at most 5, and only to the same origin (scheme+host+port).
 * A redirect to another host would send the key headers there, so it is rejected.
 */
async function fetchSameOrigin(url: string, init: RequestInit): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetch(current, { ...init, method, body, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400 || !res.headers.get('location')) return res;
    const next = new URL(res.headers.get('location')!, current);
    if (next.origin !== origin) throw new SkillRunError(`Redirect to another origin rejected: ${next.origin}`);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
    }
    current = next.toString();
  }
  throw new SkillRunError('Too many redirects');
}

/** Resolves a manifest path under the runtime directory; a path that escapes it is rejected */
function insideRuntime(root: string, rel: string): string {
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) throw new SkillRunError(`Path escapes the skill directory: ${rel}`);
  return target;
}

/** The form in which argparse accepts a negative number; any other value starting with '-' is taken for an option */
const NEGATIVE_NUMBER = /^-(\d+(\.\d+)?|\.\d+)$/;

/**
 * An argument value must not look like an option: a value such as "--dry-run=false" would be
 * read as a flag. Positional parts, array elements, kv and flag values all go through here.
 * Only positional values after the '--' separator in the manifest may start with '-'
 * (argparse, which supports the separator, treats them as positional); a value of "--" itself is still rejected.
 */
function argValue(v: unknown, json?: boolean, afterSeparator = false): string {
  const out = str(v, json);
  if (out.startsWith('-') && !NEGATIVE_NUMBER.test(out) && !(afterSeparator && out !== END_OF_OPTIONS)) {
    throw new SkillRunError(`Value cannot start with '-' (it would be read as an option): ${out.slice(0, 40)}`);
  }
  return out;
}

/** Whether the value, or its percent-decoded form, contains a "." or ".." path segment */
function isDotSegmentValue(value: string): boolean {
  let cur = value;
  for (let i = 0; i < 5; i++) {
    if (cur.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return true;
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return false; // broken encoding is encoded as a single piece; it cannot change the path structure
    }
    if (next === cur) return false;
    cur = next;
  }
  return true; // encoding nested deeper than five levels: suspicious
}

/**
 * Truncates text to at most `n` UTF-16 units without splitting a character: it never leaves half of a
 * surrogate pair (emoji) or a combining mark separated from its base letter (NFD "é" = e + U+0301).
 */
export function safeSlice(s: string, n: number): string {
  if (s.length <= n) return s;
  let end = Math.max(0, n);
  while (end > 0 && /^\p{M}$/u.test(s[end]!)) end--;
  if (end > 0) {
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
  }
  return s.slice(0, end);
}

/** Reads the response body as a stream; once `limit` characters are exceeded it stops reading and closes the connection */
async function readLimited(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      text += decoder.decode();
      return { text, truncated: false };
    }
    text += decoder.decode(value, { stream: true });
    if (text.length > limit) {
      await reader.cancel().catch(() => undefined);
      return { text: safeSlice(text, limit), truncated: true };
    }
  }
}

/** Masks secret values in the URL for logging/preview */
function redactUrl(url: string, secrets: Record<string, string>): string {
  let out = url;
  for (const v of Object.values(secrets)) if (v.length >= 6) out = out.split(encodeURIComponent(v)).join('***').split(v).join('***');
  return out;
}

/** Fills "${KEY}" and "${KEY:json}" placeholders with secret values (nested objects/arrays are supported) */
export function renderTemplate(node: unknown, secrets: Record<string, string>): unknown {
  if (typeof node === 'string') {
    const whole = /^\$\{([A-Z0-9_]+)(?::(json))?\}$/.exec(node);
    if (whole) {
      const v = secrets[whole[1]!];
      if (v === undefined) return whole[2] === 'json' ? {} : '';
      if (whole[2] === 'json') {
        try {
          return JSON.parse(v);
        } catch {
          throw new SkillRunError(`${whole[1]} is not valid JSON`);
        }
      }
      return v;
    }
    return node.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => secrets[k] ?? '');
  }
  if (Array.isArray(node)) return node.map((n) => renderTemplate(n, secrets));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, renderTemplate(v, secrets)]));
  }
  return node;
}

/** Turns the args template of the manifest and the tool input into real argv parts */
export function expandArgs(parts: ArgPart[], input: Record<string, unknown>): string[] {
  const out: string[] = [];
  // Everything after the '--' separator is positional for the script (the manifest schema allows no flagged part there)
  let afterSeparator = false;
  for (const p of parts) {
    if (typeof p === 'string') {
      out.push(p);
      if (p === END_OF_OPTIONS) afterSeparator = true;
      continue;
    }
    if ('flagIf' in p) {
      if (input[p.param] === true) out.push(p.flagIf);
      continue;
    }
    if ('repeat' in p) {
      const arr = input[p.param];
      if (Array.isArray(arr)) for (const item of arr) out.push(p.repeat, argValue(item));
      continue;
    }
    if ('spread' in p) {
      const arr = input[p.spread];
      if (Array.isArray(arr)) for (const item of arr) out.push(argValue(item, false, afterSeparator));
      continue;
    }
    if ('kv' in p) {
      const obj = input[p.kv];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (isEmpty(v)) continue;
          if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(k)) throw new SkillRunError(`Invalid parameter name: ${k}`);
          out.push(`--${k}`, argValue(v));
        }
      }
      continue;
    }
    if ('flag' in p) {
      const v = input[p.param];
      if (!isEmpty(v)) out.push(p.flag, argValue(v, p.json));
      continue;
    }
    const v = input[p.param];
    if (!isEmpty(v)) out.push(argValue(v, p.json, afterSeparator));
  }
  return out;
}
