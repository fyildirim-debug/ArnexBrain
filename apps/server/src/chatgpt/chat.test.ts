import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { MemoryService } from '../memory/service.js';
import { MemoryAiControl } from '../memory/control.js';
import { memoryRoutes } from '../routes/memory.js';
import { CodexAccount, CodexCli } from '../image/codex.js';
import { encrypt } from '../crypto.js';
import { rmTemp } from '../test/tmp.js';
import { CHATGPT_AUTO, CHATGPT_ENDPOINT, ChatGptError, codexChat, codexFetch, codexModels, codexRateLimits, composePrompt, errorStatus, jsonShape } from './chat.js';

/**
 * The real Codex CLI is never called. The fake codex reads its behaviour from CODEX_HOME/fake.json (the child
 * process does not see the server environment, so settings cannot be passed as environment variables) and logs every call to calls.log.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2); const home = process.env.CODEX_HOME;
const cfg = fs.existsSync(path.join(home, 'fake.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'fake.json'), 'utf8')) : {};
const log = (x) => fs.appendFileSync(path.join(home, 'calls.log'), JSON.stringify(x) + '\\n');
const auth = path.join(home, 'auth.json');
if (args[0] === 'login' && args.includes('status')) {
  if (fs.existsSync(auth)) { console.log(cfg.apiKeyLogin ? 'Logged in using an API key' : 'Logged in using ChatGPT'); process.exit(0); }
  console.log('Not logged in'); process.exit(1);
}
if (args[0] === 'logout') { if (fs.existsSync(auth)) fs.rmSync(auth); process.exit(0); }
if (args[0] === 'app-server') {
  // The real interface: one JSON-RPC message per line; initialize → initialized → account/rateLimits/read
  log({ cmd: 'app-server', args });
  const win = (w) => (w ? { usedPercent: w.used_percent, windowDurationMins: w.window_minutes ?? null, resetsAt: w.resets_at ?? null } : null);
  let buf = '';
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (cfg.appServerSilent) continue;
      if (m.method === 'initialize') { console.log(JSON.stringify({ method: 'configWarning', params: { summary: 'bubblewrap missing' } })); console.log(JSON.stringify({ id: m.id, result: { userAgent: 'fake' } })); }
      if (m.method === 'account/rateLimits/read') {
        if (!fs.existsSync(auth)) console.log(JSON.stringify({ id: m.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } }));
        else console.log(JSON.stringify({ id: m.id, result: { rateLimits: { primary: win((cfg.rate || {}).primary), secondary: win((cfg.rate || {}).secondary), planType: 'plus' } } }));
      }
    }
  });
  return;
}
if (args[0] === 'debug' && args[1] === 'models') {
  log({ cmd: 'models', args });
  if (cfg.modelsFail) { console.error('error: could not refresh catalog'); process.exit(1); }
  // The real catalog is large (a system instruction per model): it exceeds the default 64 KB output limit
  const big = 'x'.repeat(90000);
  // Do not let the process exit before the large piped output is written: exit once writing is done
  process.stdout.write(JSON.stringify({ models: [
    { slug: 'gpt-test-luna', display_name: 'GPT-Test-Luna', description: 'Fast and affordable model.', visibility: 'list', priority: 3, default_reasoning_level: 'medium', base_instructions: big },
    { slug: 'gpt-test-sol', display_name: 'GPT-Test-Sol', description: 'Workhorse model.', visibility: 'list', priority: 1, default_reasoning_level: 'low', base_instructions: big },
    { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', priority: 0 },
    { slug: 'bad name; rm -rf', display_name: 'Bad', visibility: 'list', priority: 2 },
  ] }) + '\\n', () => process.exit(0));
  return;
}
if (args[0] === 'exec') {
  let prompt = '';
  process.stdin.on('data', (d) => { prompt += d; });
  process.stdin.on('end', () => {
    log({ cmd: 'exec', args, envKeys: Object.keys(process.env), env: process.env, prompt, cwd: process.cwd() });
    const out = args[args.indexOf('-o') + 1];
    const emit = (o) => console.log(JSON.stringify(o));
    emit({ type: 'thread.started', thread_id: 't1' });
    if (cfg.rate) emit({ type: 'token_count', info: null, rate_limits: cfg.rate });
    if (cfg.reconnects) emit({ type: 'error', message: 'Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)' });
    if (cfg.sleepMs) return setTimeout(() => process.exit(0), cfg.sleepMs);
    if (cfg.fail) { emit({ type: 'turn.failed', error: { message: cfg.fail } }); process.exit(1); }
    if (cfg.stderrFail) { console.error(cfg.stderrFail); process.exit(1); }
    const text = cfg.last ?? '{"ok":true}';
    emit({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thought' } });
    emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } });
    if (!cfg.noLastFile) fs.writeFileSync(out, text);
    emit({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 7, reasoning_output_tokens: 3 } });
    process.exit(0);
  });
  return;
}
console.error('unknown ' + args.join(' ')); process.exit(2);
`;

let dir: string, home: string, bin: string, cli: CodexCli, account: CodexAccount;
const fake = (cfg: Record<string, unknown>) => fs.writeFileSync(path.join(home, 'fake.json'), JSON.stringify(cfg));
const login = () => fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'secret-access-token' } }));
const calls = () => (fs.existsSync(path.join(home, 'calls.log')) ? fs.readFileSync(path.join(home, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; args: string[]; envKeys: string[]; env: Record<string, string>; prompt: string; cwd: string }) : []);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-chatgpt-'));
  home = path.join(dir, 'codex');
  fs.mkdirSync(home);
  bin = path.join(dir, 'codex-fake');
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  cli = new CodexCli({ bin, home });
  account = new CodexAccount(cli, 0);
  fake({});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); delete process.env.ARNEX_TEST_SECRET; rmTemp(dir); });

it('the model call is locked down: tools off, read-only, server secrets do not reach the child process, working folder is deleted', async () => {
  process.env.ARNEX_TEST_SECRET = 'very-secret-value';
  fake({ last: '{"a":1}', rate: { primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1890000000 }, secondary: { used_percent: 3, window_minutes: 10080 } } });
  const r = await codexChat(cli, { model: 'gpt-test', messages: [{ role: 'system', content: 'Return JSON only.' }, { role: 'user', content: '--leading dashes request' }], json: true });
  expect(r).toMatchObject({ text: '{"a":1}', inputTokens: 120, outputTokens: 7, cachedTokens: 20, reasoningTokens: 3 });
  expect(r.quota).toMatchObject({ primary: { percent: 12.5, windowMin: 300 }, secondary: { percent: 3 } });
  const [call] = calls();
  const a = call!.args.join(' ');
  for (const flag of ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox read-only', '--json', '-c web_search="disabled"', '-c model_reasoning_effort="low"', '-c cli_auth_credentials_store="file"', '-m gpt-test',
    '--disable shell_tool', '--disable unified_exec', '--disable apps', '--disable plugins', '--disable browser_use', '--disable computer_use', '--disable multi_agent', '--disable image_generation']) expect(a).toContain(flag);
  expect(a).not.toContain('danger');
  // The prompt goes through stdin: the instruction is also written first, the JSON format is repeated at the end
  expect(call!.prompt).toBe(composePrompt('Return JSON only.', '--leading dashes request', true));
  expect(call!.prompt).toMatch(/^INSTRUCTION \(follow strictly\):\nReturn JSON only\.\n\nINPUT:\n--leading dashes request\n\nRESPONSE FORMAT: Write only a single valid JSON object\./);
  expect(call!.prompt).toContain('Write ALL of the fields');
  expect(JSON.stringify(call!.env)).not.toContain('very-secret-value');
  expect(call!.envKeys).not.toContain('ARNEX_MASTER_KEY');
  expect(call!.env.CODEX_HOME).toBe(home);
  // Runs in an empty per-call folder, which is deleted afterwards
  expect(call!.cwd.startsWith(path.join(home, 'brain'))).toBe(true);
  expect(fs.readdirSync(path.join(home, 'brain'))).toEqual([]);
  // If no model is chosen the subscription default is used: no -m; an invalid effort falls back to low
  await codexChat(cli, { model: CHATGPT_AUTO, messages: [{ role: 'user', content: 'x' }], effort: 'medium' });
  await codexChat(cli, { messages: [{ role: 'user', content: 'x' }], effort: '"; rm -rf /' });
  const [, second, third] = calls();
  expect(second!.args).not.toContain('-m');
  expect(second!.args.join(' ')).toContain('model_reasoning_effort="medium"');
  expect(second!.prompt).toBe('x');
  expect(third!.args.join(' ')).toContain('model_reasoning_effort="low"');
});

it('the model list comes from the Codex catalog: only those shown in the picker, in priority order; large output is not truncated', async () => {
  expect(await codexModels(cli)).toEqual([
    { id: 'gpt-test-sol', name: 'GPT-Test-Sol', description: 'Workhorse model.', effort: 'low' },
    { id: 'gpt-test-luna', name: 'GPT-Test-Luna', description: 'Fast and affordable model.', effort: 'medium' },
  ]);
  fake({ modelsFail: true });
  await expect(codexModels(cli)).rejects.toThrow(/Could not fetch the model list: .*could not refresh catalog/);
  await expect(codexModels(new CodexCli({ bin: path.join(dir, 'missing'), home }))).rejects.toThrow(ChatGptError);
});

it('usage windows are read from the Codex app-server interface; null when not logged in or when no reply comes', async () => {
  const reset = Math.floor(Date.now() / 1000) + 7200;
  fake({ rate: { primary: { used_percent: 37, window_minutes: 300, resets_at: reset }, secondary: { used_percent: 12, window_minutes: 10080 } } });
  // Not logged in: the interface returns an error
  expect(await codexRateLimits(cli)).toBeNull();
  login();
  const q = await codexRateLimits(cli);
  expect(q).toMatchObject({ primary: { percent: 37, windowMin: 300, resetsAt: new Date(reset * 1000).toISOString() }, secondary: { percent: 12, windowMin: 10080 } });
  expect(q!.secondary).not.toHaveProperty('resetsAt');
  expect(calls().at(-1)).toMatchObject({ cmd: 'app-server', args: expect.arrayContaining(['app-server', 'cli_auth_credentials_store="file"']) });
  // A reply without window info and a process that never replies (timeout): null, the process is killed
  fake({});
  expect(await codexRateLimits(cli)).toBeNull();
  fake({ appServerSilent: true });
  const started = Date.now();
  expect(await codexRateLimits(cli, 300)).toBeNull();
  expect(Date.now() - started).toBeLessThan(3000);
  expect(await codexRateLimits(new CodexCli({ bin: path.join(dir, 'missing'), home }))).toBeNull();
});

it('the reply shape summary carries no content: field names, types and whether the confidence is zero', () => {
  const reply = JSON.stringify({ actions: [{ action: 'create', key: 'secret-key-name', text: 'A very private fact text', tags: ['a'], confidence: 0, reason: null }, { action: 'noop' }], review: [] });
  const shape = jsonShape(reply)!;
  expect(shape).toBe('{actions:[2]{action:string,key:string,text:string,tags:[1],confidence:0,reason:null},review:[0]}');
  expect(shape).not.toContain('private');
  expect(jsonShape('```json\n{"a":{"confidence":0.93},"b":{"confidence":95}}\n```')).toBe('{a:{confidence:number},b:{confidence:>1}}');
  expect(jsonShape('plain text')).toBeNull();
});

it('without the -o file, the reply is read from the last agent message in the JSONL stream', async () => {
  fake({ last: '{"source":"stream"}', noLastFile: true });
  expect((await codexChat(cli, { messages: [{ role: 'user', content: 'x' }] })).text).toBe('{"source":"stream"}');
});

it('a transient reconnect event does not turn a successful reply into an error; if the turn fails the last error text is returned', async () => {
  // Real CLI output: {"type":"error","message":"Reconnecting... 2/5 (...)"} may be followed by a completed turn
  fake({ last: '{"ok":true}', reconnects: true });
  expect((await codexChat(cli, { messages: [{ role: 'user', content: 'x' }] })).text).toBe('{"ok":true}');
  fake({ reconnects: true, fail: 'Reconnecting... 5/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)' });
  const err = await codexChat(cli, { messages: [{ role: 'user', content: 'x' }] }).then(() => null, (e: Error) => e);
  expect(err).toBeInstanceOf(ChatGptError);
  expect(errorStatus(err!.message)).toBe(401);
});

it('CLI errors are mapped to the HTTP status the brain understands; the process is killed on timeout', async () => {
  expect(errorStatus("You've hit your usage limit. Try again later.")).toBe(429);
  expect(errorStatus('Not logged in')).toBe(401);
  expect(errorStatus('401 Unauthorized: refresh token expired')).toBe(401);
  expect(errorStatus('Could not run Codex: ENOENT, not installed on the server')).toBe(503);
  expect(errorStatus('stream disconnected before completion')).toBe(502);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const warn = vi.mocked(console.warn);
  const quotas: unknown[] = [];
  const transport = codexFetch(cli, { onQuota: (q) => quotas.push(q) });
  const msg = { model: CHATGPT_AUTO, messages: [{ role: 'user', content: 'x' }] };
  const call = (body: unknown, signal?: AbortSignal) => transport(CHATGPT_ENDPOINT, { method: 'POST', body: JSON.stringify(body), signal });
  fake({ fail: "You've hit your usage limit. Upgrade to Pro or try again in 3 hours." });
  const limited = await call(msg);
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('5');
  expect(((await limited.json()) as { error: string }).error).toContain('usage limit');
  fake({ stderrFail: 'ERROR: Not logged in. Run codex login.' });
  expect((await call(msg)).status).toBe(401);
  fake({ last: '' });
  expect((await call(msg)).status).toBe(502);
  expect((await call({ messages: [] })).status).toBe(400);
  expect((await codexFetch(new CodexCli({ bin: path.join(dir, 'missing'), home }))(CHATGPT_ENDPOINT, { body: JSON.stringify(msg) })).status).toBe(503);
  await expect(codexChat(new CodexCli({ bin: path.join(dir, 'missing'), home }), { messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(ChatGptError);

  fake({ last: '{"a":1}', rate: { primary: { used_percent: 55, window_minutes: 300 } } });
  const ok = await call(msg);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ choices: [{ finish_reason: 'stop', message: { content: '{"a":1}' } }], usage: { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 20 } } });
  expect(quotas).toHaveLength(1);

  // The shape of a non-JSON reply is logged (for production diagnosis); at most one line a minute, only the head and tail pieces
  warn.mockClear();
  const long = `Sure! Here is the result: ${'one two three '.repeat(500)}done`;
  fake({ last: long });
  await call(msg);
  await call(msg);
  expect(warn).toHaveBeenCalledTimes(1);
  const line = String(warn.mock.calls[0]![0]);
  expect(line).toContain(`[chatgpt] reply is not a single JSON object: length=${long.length} head="Sure! Here is the result: one two three`);
  expect(line.endsWith('three done"')).toBe(true);
  expect(line.length).toBeLessThan(500);

  fake({ sleepMs: 30_000 });
  const started = Date.now();
  await expect(call(msg, AbortSignal.timeout(300))).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(Date.now() - started).toBeLessThan(5000);
});

it('the brain works with the ChatGPT provider without a Vault key or HTTP; a destructive proposal goes to the review queue', async () => {
  const store = new SqliteStore(path.join(dir, 'store.db')); await store.init();
  const memory = new MemoryService(store);
  // No OpenCode key in the Vault: not needed for ChatGPT
  const control = new MemoryAiControl(store, memory, new VaultService(store));
  const http = vi.fn(async () => { throw new Error('No HTTP call should be made'); });
  vi.stubGlobal('fetch', http);
  const base = await control.settings.get();
  // Switching to ChatGPT is not possible while the CLI is not attached and no one is logged in
  await expect(control.save({ ...base, provider: 'chatgpt' })).rejects.toThrow(/not configured/);
  control.attachChatGpt(account);
  await expect(control.save({ ...base, provider: 'chatgpt' })).rejects.toThrow(/Sign in with your ChatGPT account first/);
  login();
  fake({ apiKeyLogin: true });
  await expect(control.save({ ...base, provider: 'chatgpt' })).rejects.toThrow(/signed in with another method/);
  expect((await control.settings.get()).provider).toBe('opencode');
  fake({});
  const saved = await control.save({ ...base, provider: 'chatgpt', chatgptModel: 'gpt-test', maxCallsPerHour: 12, maxCallsPerDay: 100 });
  expect(saved).toMatchObject({ provider: 'chatgpt', chatgptModel: 'gpt-test', chatgptHeavyModel: '' });
  await expect(control.save({ ...saved, chatgptModel: 'bad model; rm -rf' })).rejects.toThrow();
  await expect(control.save({ ...saved, provider: 'other' })).rejects.toThrow();

  const view = await control.view();
  expect(view.brain.chatgpt).toMatchObject({ status: { installed: true, loggedIn: true, method: 'chatgpt' }, usage: { windows: [], over: null } });
  expect(view.brain.approval).toMatchObject({ cross: false, routine: { model: 'gpt-test', family: 'openai' } });
  expect(view.brain.pace).toMatchObject({ source: 'fixed', perHour: 12 });
  expect(JSON.stringify(view)).not.toContain('secret-access-token');
  expect(await control.models()).toEqual(['gpt-test-sol', 'gpt-test-luna']);
  // The catalog stays cached for an hour; a refresh reads it again
  await control.chatGptModels();
  expect(calls().filter((c) => c.cmd === 'models')).toHaveLength(1);
  await control.chatGptModels(true);
  expect(calls().filter((c) => c.cmd === 'models')).toHaveLength(2);
  await expect(control.runModelBench(false)).rejects.toThrow();

  expect((await control.test()).message).toContain('ChatGPT connection OK');
  fake({ fail: "You've hit your usage limit." });
  await expect(control.test()).rejects.toThrow(/usage limit/);

  await memory.save({ key: 'alpha', text: 'Deployment of the Alpha project is done by hand.', category: 'project' });
  fake({ last: JSON.stringify({ actions: [{ action: 'update', targetKey: 'alpha', text: 'Deployment of the Alpha project is automated.', category: 'project', confidence: 1 }] }) });
  const result = await control.organize();
  expect(result.model).toBe('gpt-test');
  expect(calls().at(-1)!.prompt).toContain('Deployment of the Alpha project is done by hand.');
  // With a single provider there is no approver from another family: a proposal that changes the text is not applied, it waits for the owner
  expect((await memory.get('alpha'))!.text).toBe('Deployment of the Alpha project is done by hand.');
  expect((await control.reviews.list()).map((i) => i.action)).toMatchObject([{ action: 'update', targetKey: 'alpha' }]);
  expect(http).not.toHaveBeenCalled();

  // The Codex CLI is not started while a backup is running
  const execs = () => calls().filter((c) => c.cmd === 'exec').length;
  const before = execs();
  control.cliHold = () => 'backup in progress';
  await memory.save({ key: 'beta', text: 'The Beta project has just started.', category: 'project' });
  await control.organize().catch(() => undefined);
  expect(execs()).toBe(before);
  control.cliHold = null;

  // When the ChatGPT session is closed the brain falls back to OpenCode Go
  expect(await control.leaveChatGpt()).toBe(true);
  expect((await control.settings.get()).provider).toBe('opencode');
  expect(await control.leaveChatGpt()).toBe(false);
});

it('background work stops when the usage window exceeds the share in settings; an expired window is not counted', async () => {
  const store = new SqliteStore(path.join(dir, 'store.db')); await store.init();
  const memory = new MemoryService(store);
  const control = new MemoryAiControl(store, memory, new VaultService(store));
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('No HTTP call should be made'); }));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  control.attachChatGpt(account);
  login();
  await control.save({ ...(await control.settings.get()), provider: 'chatgpt', enabled: true, automatic: true, targetUsage: 40 });
  const future = Math.floor(Date.now() / 1000) + 3600;
  fake({ rate: { primary: { used_percent: 62, window_minutes: 300, resets_at: future }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: future } } });
  // Without a model call: windows are read from Codex (the `codex exec` output does not carry this info)
  expect((await control.chatGptView(true))!.usage).toMatchObject({ windows: [{ name: '5 hours', percent: 62 }, { name: 'week', percent: 20 }], over: expect.stringContaining('5 hours window 62% full') });
  expect(calls().filter((c) => c.cmd === 'exec')).toHaveLength(0);
  // Reading happens at most once every 10 minutes: repeated polling does not start a new process
  const reads = () => calls().filter((c) => c.cmd === 'app-server').length;
  const readsBefore = reads();
  await control.chatGptView();
  await control.chatGptView();
  expect(reads()).toBe(readsBefore);
  await memory.save({ key: 'alpha', text: 'Deployment of the Alpha project is done by hand.', category: 'project' });
  const execs = () => calls().filter((c) => c.cmd === 'exec').length;
  const before = execs();
  await control.tick();
  expect(execs()).toBe(before);
  // The block lifts when the share is raised
  await control.save({ ...(await control.settings.get()), targetUsage: 80 });
  expect((await control.chatGptView())!.usage.over).toBeNull();
  // The measurement is written to a record shared with the image skill; when the brain has no measurement (after a restart) it is read from there
  const stored: unknown[] = [];
  const rate = { primary: { used_percent: 62, window_minutes: 300, resets_at: future }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: future } };
  control.quotaStore = { read: async () => ({ primary: { percent: 70, windowMin: 300 }, at: new Date().toISOString() }), write: async (q) => { stored.push(q); } };
  await control.test();
  expect(stored).toHaveLength(1);
  // When it cannot be read from Codex (no window info comes back) the last measurement in the persistent record is used
  fake({});
  const restarted = new MemoryAiControl(store, memory, new VaultService(store));
  restarted.attachChatGpt(account);
  restarted.quotaStore = control.quotaStore;
  expect((await restarted.chatGptView())!.usage).toMatchObject({ windows: [{ name: '5 hours', percent: 70 }], over: null });
  // A value measured earlier than the window itself is not valid (5-hour window, measurement 6 hours old)
  const old = new MemoryAiControl(store, memory, new VaultService(store));
  old.attachChatGpt(account);
  old.quotaStore = { read: async () => ({ primary: { percent: 99, windowMin: 300 }, secondary: { percent: 30, windowMin: 10080 }, at: new Date(Date.now() - 6 * 3_600_000).toISOString() }), write: async () => undefined };
  expect((await old.chatGptView())!.usage).toMatchObject({ windows: [{ name: 'week', percent: 30 }], over: null });
  expect(rate.primary.used_percent).toBe(62);
  // A window whose reset time has passed is not counted
  fake({ rate: { primary: { used_percent: 99, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) - 60 } } });
  await control.test();
  expect((await control.chatGptView())!.usage).toMatchObject({ windows: [], over: null });
});

it('the ChatGPT endpoints require a panel session', async () => {
  const store = new SqliteStore(path.join(dir, 'store.db')); await store.init();
  const memory = new MemoryService(store);
  const control = new MemoryAiControl(store, memory, new VaultService(store));
  control.attachChatGpt(account);
  const app = memoryRoutes({ store, memory, memoryAiControl: control });
  expect((await app.request('/api/memory/ai/chatgpt')).status).toBe(401);
  expect((await app.request('/api/memory/ai/chatgpt/models')).status).toBe(401);
  expect(calls()).toEqual([]);
});
