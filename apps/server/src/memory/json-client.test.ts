import { afterEach, expect, it, vi } from 'vitest';
import { beforeEach } from 'vitest';
import { TIME_BUDGET, fitTokens, parseModelObject, requestModelJson, resetModelBudgets, type ModelConfig } from './json-client.js';

beforeEach(() => resetModelBudgets());
afterEach(() => vi.restoreAllMocks());

const config = {apiKey: 'test-only', endpoint: 'https://example.test/v1/chat/completions', model: 'glm-5.3-flash'};
const messages = [{role: 'user', content: 'Return JSON {"actions":[]}'}];
const reply = (content: unknown, finish_reason = 'stop') => new Response(JSON.stringify({choices: [{finish_reason, message: {content}}]}));
const body = (mock: ReturnType<typeof vi.fn>, i: number) => JSON.parse(mock.mock.calls[i]![1].body);
const ROUTINE_FIT = fitTokens(TIME_BUDGET.routine.attemptMs);
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

it('handles fenced JSON, escaped braces and complete thought blocks', () => {
  expect(parseModelObject('<think>irrelevant {data}</think>\n```json\n{"answer":"a } brace and \\"quote\\""}\n```')).toEqual({answer: 'a } brace and "quote"'});
});

it('rejects partial, ambiguous, array and unfinished-thinking responses', () => {
  for (const text of ['{"actions":[{"action":"delete"}', '{"actions":[]} {"actions":[]}', '[{"actions":[]}]', '<think>{"actions":[]}']) expect(() => parseModelObject(text)).toThrow();
});

it('retries once without replaying malformed provider text', async () => {
  const mock = vi.fn().mockResolvedValueOnce(reply('not JSON')).mockResolvedValueOnce(reply([{type: 'text', text: '{"actions":[]}'}]));
  expect(await requestModelJson(config, messages, mock as typeof fetch, v => Array.isArray(v.actions))).toEqual({actions: []});
  expect(mock).toHaveBeenCalledTimes(2);
  expect(body(mock, 0).max_tokens).toBe(6144);
  // The retry asks for more but never beyond what fits the routine time budget
  expect(body(mock, 1).max_tokens).toBe(ROUTINE_FIT);
  expect(body(mock, 1).messages.some((m: {content: string}) => m.content === 'not JSON')).toBe(false);
});

it('does not apply apparently valid JSON when finish_reason says length', async () => {
  const mock = vi.fn().mockResolvedValueOnce(reply('{"actions":[{"action":"delete"}]}', 'length')).mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(config, messages, mock as typeof fetch)).toEqual({actions: []});
});

it('stops after two invalid responses and validates required fields', async () => {
  const mock = vi.fn().mockImplementation(async () => reply('{"unexpected":true}'));
  await expect(requestModelJson(config, messages, mock as typeof fetch, v => Array.isArray(v.actions))).rejects.toThrow('the limited retry failed as well');
  expect(mock).toHaveBeenCalledTimes(2);
});

it('retries 429 and 5xx once; a refusal and any other 4xx are not retried', async () => {
  const limited = vi.fn().mockResolvedValue(new Response('', {status: 429, headers: {'retry-after': '0'}}));
  await expect(requestModelJson(config, messages, limited as typeof fetch)).rejects.toThrow('429');
  expect(limited).toHaveBeenCalledTimes(2);
  const flaky = vi.fn().mockResolvedValueOnce(new Response('', {status: 503})).mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(config, messages, flaky as typeof fetch)).toEqual({actions: []});
  expect(flaky).toHaveBeenCalledTimes(2);
  const denied = vi.fn().mockResolvedValue(new Response('', {status: 401}));
  await expect(requestModelJson(config, messages, denied as typeof fetch)).rejects.toThrow('401');
  expect(denied).toHaveBeenCalledOnce();
  const refusal = vi.fn().mockResolvedValue(reply(null, 'content_filter'));
  await expect(requestModelJson(config, messages, refusal as typeof fetch)).rejects.toThrow('refused');
  expect(refusal).toHaveBeenCalledOnce();
});

it('retries a connection error and a broken provider body once', async () => {
  const network = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(config, messages, network as typeof fetch)).toEqual({actions: []});
  expect(network).toHaveBeenCalledTimes(2);
  const down = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
  await expect(requestModelJson(config, messages, down as typeof fetch)).rejects.toThrow('fetch failed');
  expect(down).toHaveBeenCalledTimes(2);
  const html = vi.fn().mockResolvedValueOnce(new Response('<html>502</html>')).mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(config, messages, html as typeof fetch)).toEqual({actions: []});
  expect(html).toHaveBeenCalledTimes(2);
});

it('preserves the configured model and shares only the retry session', async () => {
  const go: ModelConfig = {...config, endpoint: 'https://opencode.ai/zen/go/v1/chat/completions'};
  const mock = vi.fn().mockResolvedValueOnce(reply('', 'length')).mockResolvedValueOnce(reply('{"actions":[]}'));
  await requestModelJson(go, messages, mock as typeof fetch);
  const second = body(mock, 1);
  expect(second.model).toBe('glm-5.3-flash');
  expect(second.messages.filter((m: {role: string}) => m.role === 'user')).toHaveLength(1);
  // After a truncated answer the retry asks for twice as much, limited to what fits the routine time budget
  expect(second.max_tokens).toBe(Math.min(ROUTINE_FIT, 12288));
  expect(mock.mock.calls[0]![1].headers['x-opencode-session']).toBe(mock.mock.calls[1]![1].headers['x-opencode-session']);
  expect(go.actualModel).toBe('glm-5.3-flash');
  expect(go.attempts?.map(a => a.finishReason)).toEqual(['length', 'stop']);
});

it('the job-type session is stable across calls; different types use different sessions', async () => {
  const mock = vi.fn().mockImplementation(async () => reply('{"actions":[]}'));
  await requestModelJson({...config, session: 'theme'}, messages, mock as typeof fetch);
  await requestModelJson({...config, session: 'theme'}, messages, mock as typeof fetch);
  await requestModelJson({...config, session: 'bridge'}, messages, mock as typeof fetch);
  await requestModelJson(config, messages, mock as typeof fetch);
  const sessions = mock.mock.calls.map((c) => c[1].headers['x-opencode-session']);
  expect(sessions).toEqual(['arnexbrain-memory-theme', 'arnexbrain-memory-theme', 'arnexbrain-memory-bridge', 'arnexbrain-memory-general']);
});

it('sends low effort to a thinking model; learns the limit after a truncation and stops sending the parameter once it is rejected', async () => {
  const ds: ModelConfig = {...config, model: 'deepseek-v4.1-flash'};
  const mock = vi.fn()
    .mockResolvedValueOnce(reply('', 'length'))
    .mockResolvedValueOnce(reply('{"actions":[]}'))
    .mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(ds, messages, mock as typeof fetch)).toEqual({actions: []});
  const [a, b] = [body(mock, 0), body(mock, 1)];
  expect(a.reasoning_effort).toBe('low');
  expect(a.max_tokens).toBe(6144);
  expect(b.max_tokens).toBe(ROUTINE_FIT);
  // The next call starts with the learned limit (as far as the time budget allows)
  await requestModelJson(ds, messages, mock as typeof fetch);
  expect(body(mock, 2).max_tokens).toBe(ROUTINE_FIT);

  const rejecting = vi.fn()
    .mockResolvedValueOnce(new Response('unknown parameter', {status: 400}))
    .mockImplementation(async () => reply('{"actions":[]}'));
  expect(await requestModelJson({...config, model: 'kimi-k3'}, messages, rejecting as typeof fetch)).toEqual({actions: []});
  expect(body(rejecting, 1).reasoning_effort).toBeUndefined();
  await requestModelJson({...config, model: 'kimi-k3'}, messages, rejecting as typeof fetch);
  expect(body(rejecting, 2).reasoning_effort).toBeUndefined();
  expect(rejecting).toHaveBeenCalledTimes(3);
});

it('every thinking family gets low effort on the first attempt; a non-thinking model does not', async () => {
  const mock = vi.fn().mockImplementation(async () => reply('{"actions":[]}'));
  const families = ['glm-5.2', 'glm-5.3-flash', 'mimo-v2.6-flash', 'mimo-v2.6-pro', 'deepseek-v4-pro', 'kimi-k3', 'qwen3.8-max', 'minimax-m3'];
  for (const model of families) await requestModelJson({...config, model}, messages, mock as typeof fetch);
  expect(mock.mock.calls.map((_c, i) => body(mock, i).reasoning_effort)).toEqual(families.map(() => 'low'));
  await requestModelJson({...config, model: 'plain-chat-1'}, messages, mock as typeof fetch);
  expect(body(mock, families.length).reasoning_effort).toBeUndefined();
});

it('tier time budget: routine 60 s, heavy 180 s; on a heavy job the wide limit fits the time', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const mock = vi.fn().mockResolvedValueOnce(reply('', 'length')).mockResolvedValueOnce(reply('{"name":"t"}'));
  await requestModelJson({...config, tier: 'heavy'}, messages, mock as typeof fetch);
  expect(timeout.mock.calls[0]![0]).toBe(180_000);
  // On the heavy tier a truncated answer really is retried with twice the limit
  expect(body(mock, 1).max_tokens).toBe(12288);
  timeout.mockClear();
  await requestModelJson(config, messages, vi.fn().mockResolvedValue(reply('{"a":1}')) as typeof fetch);
  expect(timeout.mock.calls[0]![0]).toBe(60_000);
  expect(TIME_BUDGET.heavy.deadlineMs).toBeGreaterThan(TIME_BUDGET.routine.deadlineMs);
});

it('the total time limit (maxMs) shortens the tier budget: attempt and retry together stay within the limit', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  // Heavy tier 180 s / 300 s; 60 s in total for an approval
  await requestModelJson({...config, tier: 'heavy', maxMs: 60_000}, messages, vi.fn().mockResolvedValue(reply('{"a":1}')) as typeof fetch);
  expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(60_000);
  expect(timeout.mock.calls[0]![0]).toBeGreaterThan(55_000);
  // Real time: with a provider that does not answer, the call ends at about the limit and no time is left for a second attempt
  timeout.mockRestore();
  const hang = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(timeoutError()))));
  const started = Date.now();
  await expect(requestModelJson({...config, tier: 'heavy', maxMs: 1_500}, messages, hang as unknown as typeof fetch)).rejects.toThrow('timeout');
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(hang).toHaveBeenCalledTimes(1);
});

it('retries once after a timeout, with a smaller limit and low effort', async () => {
  const plain: ModelConfig = {...config, model: 'plain-chat-1'};
  const mock = vi.fn().mockRejectedValueOnce(timeoutError()).mockResolvedValueOnce(reply('{"actions":[]}'));
  expect(await requestModelJson(plain, messages, mock as typeof fetch)).toEqual({actions: []});
  expect(body(mock, 0).reasoning_effort).toBeUndefined();
  expect(body(mock, 1).max_tokens).toBe(Math.floor(body(mock, 0).max_tokens / 2));
  expect(body(mock, 1).reasoning_effort).toBe('low');
  expect(plain.attempts?.map((a) => a.finishReason)).toEqual(['timeout', 'stop']);
  // If it is too slow twice, the error message names the timeout (the brain counts it as a provider problem)
  const slow = vi.fn().mockRejectedValue(timeoutError());
  await expect(requestModelJson(config, messages, slow as typeof fetch)).rejects.toThrow('timeout');
  expect(slow).toHaveBeenCalledTimes(2);
});

it('the limit learned from truncated answers never exceeds the time budget', async () => {
  const cut = vi.fn().mockImplementation(async () => reply('', 'length'));
  for (let i = 0; i < 4; i++) await requestModelJson(config, messages, cut as typeof fetch).catch(() => undefined);
  for (let i = 0; i < cut.mock.calls.length; i++) expect(body(cut, i).max_tokens).toBeLessThanOrEqual(ROUTINE_FIT);
  expect(body(cut, cut.mock.calls.length - 1).max_tokens).toBe(ROUTINE_FIT);
});
