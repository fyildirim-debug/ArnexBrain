import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HEAVY, PRICES, benchModels, latencyLimit, poolMultiplier } from './model-bench.js';
import { resetModelBudgets } from './json-client.js';

beforeEach(() => resetModelBudgets());
afterEach(() => vi.restoreAllMocks());

const ok = { status: 'conflict', confidence: 0.9, reason: 'The domain cannot be resolved' };
const theme = { name: 'Dokploy deploy flow', summary: 'ArnexBrain runs on Dokploy and changes merged into the main branch are deployed automatically.', links: [], conflicts: [] };
const retire = { actions: [{ action: 'delete', targetKey: 'myserver-ip-old', replacementKey: 'myserver-ip', confidence: 0.98, reason: 'new IP' }] };
const wrong = { actions: [{ action: 'link', targetKey: 'myserver-ip-old', sourceKeys: ['acme-flutter'], confidence: 0.9, reason: 'unrelated' }] };
const base = { apiKey: 'k', endpoint: 'https://example.test/v1/chat/completions' };

/** Fake provider: the `wrongOn` models decide wrongly on the old-information task; `onCall` simulates time */
function provider(opts: { wrongOn?: string[]; truncated?: string[]; onCall?: (model: string) => void }, called = new Set<string>()) {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ content: string }> };
    called.add(body.model);
    opts.onCall?.(body.model);
    const system = body.messages[0]!.content;
    const task = system.includes('common meaning') ? 'theme' : system.includes('observations') ? 'verify' : 'organize';
    if (opts.truncated?.includes(body.model)) return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] }));
    const content = task === 'theme' ? theme : task === 'verify' ? ok : opts.wrongOn?.includes(body.model) ? wrong : retire;
    return new Response(JSON.stringify({ usage: { prompt_tokens: 900, completion_tokens: 200 }, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] }));
  }) as typeof fetch;
}

it('benchmarks models on real tasks; does not try deprecated or data-retaining models, glm-5.3-flash first for heavy', async () => {
  const called = new Set<string>();
  const r = await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'glm-5.2', 'mimo-v2.6-pro', 'kimi-k3', 'grok-4.7', 'space-bunny-free', 'gpt-5.6-luna', 'muse-spark-1'], provider({ truncated: ['deepseek-v4.1-flash'] }, called));
  for (const m of ['glm-5.2', 'grok-4.7', 'space-bunny-free', 'gpt-5.6-luna', 'muse-spark-1']) expect(called.has(m)).toBe(false);
  expect(r.routine).toBe('mimo-v2.6-flash');
  // As accurate as the routine model and pool multiplier 1: the first in the candidate order for heavy jobs
  expect(r.heavy).toBe('glm-5.3-flash');
  // Every model is benchmarked once (even when it is in both lists)
  expect(r.rows.filter((x) => x.model === 'glm-5.3-flash')).toHaveLength(1);
  expect(r.rows.find((x) => x.model === 'deepseek-v4.1-flash')!.valid).toBe(0);
  const mimo = r.rows.find((x) => x.model === 'mimo-v2.6-flash')!;
  expect(mimo.costPerTask).toBeGreaterThan(0);
  expect(mimo.maxMs).toBeGreaterThanOrEqual(0);
  expect(r.rows.find((x) => x.model === 'mimo-v2.6-pro')!.multiplier).toBe(4);
  expect(r.reason).toContain('mimo-v2.6-flash');
});

it('upgrades the heavy job when glm-5.3-flash falls short; picks an equally accurate candidate from a different family over one from the routine model\'s family', async () => {
  const r = await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash', 'mimo-v2.6-pro', 'kimi-k3'], provider({ wrongOn: ['mimo-v2.6-flash', 'glm-5.3-flash'] }));
  expect(r.routine).toBe('mimo-v2.6-flash');
  expect(r.rows.find((x) => x.model === 'glm-5.3-flash')!.correct).toBe(2);
  // mimo-v2.6-pro and kimi-k3 are equally accurate; the candidate order would pick mimo-v2.6-pro, but it is of the same
  // family as the routine model (xiaomi): kimi-k3 (moonshot) from a different family is picked so that destructive proposals can be approved
  expect(r.heavy).toBe('kimi-k3');
  expect(r.reason).toContain('× 4 pool');
  expect(r.reason).toContain('xiaomi → moonshot');
});

it('even when no separate heavy model is needed, a candidate from another family that is as accurate as the routine model becomes the heavy model; otherwise it warns', async () => {
  // All fully correct: no separate model used to be picked for heavy (the routine mimo stayed alone and there was no approver)
  const r = await benchModels(base, ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'deepseek-v4.1-flash'], provider({}));
  expect(r.routine).toBe('mimo-v2.6-flash');
  expect(r.heavy).toBe('deepseek-v4.1-flash');
  // A candidate from a different family that is less accurate than the routine model is not picked; the reason warns
  const w = await benchModels(base, ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'deepseek-v4.1-flash'], provider({ wrongOn: ['deepseek-v4.1-flash'] }));
  expect(w.routine).toBe('mimo-v2.6-flash');
  expect(w.heavy).toBeNull();
  expect(w.reason).toContain('destructive proposals stay unapproved');
});

it('does not pick a model that does not fit the heavy tier time budget', async () => {
  let clock = 1_900_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  // kimi-k3 takes 100 s on every task: the heavy limit (180 s × 0.4 = 72 s) is exceeded
  const slow = provider({ wrongOn: ['glm-5.3-flash', 'mimo-v2.6-flash'], onCall: (m) => { clock += m === 'kimi-k3' ? 100_000 : 2_000; } });
  const r = await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash', 'kimi-k3'], slow, 1);
  const kimi = r.rows.find((x) => x.model === 'kimi-k3')!;
  expect(kimi.correct).toBe(3);
  expect(kimi.maxMs).toBeGreaterThan(latencyLimit('heavy'));
  expect(kimi.errors.some((e) => e.startsWith('time:'))).toBe(true);
  expect(r.heavy).not.toBe('kimi-k3');
  // glm-5.3-flash fits the time, is as accurate as the routine model (mimo, xiaomi) and is from a different family: it becomes the heavy model for approval
  expect(r.routine).toBe('mimo-v2.6-flash');
  expect(r.heavy).toBe('glm-5.3-flash');
});

it('pool multiplier: 4× for models with a $15 limit, 2× for a $30 limit; the prices are current', () => {
  for (const m of ['gpt-6-luna', 'gpt-5.6-luna', 'mimo-v2.6-pro', 'kimi-k3', 'glm-5.3', 'deepseek-v4-pro']) expect(poolMultiplier(m)).toBe(4);
  expect(poolMultiplier('qwen3.8-flash')).toBe(2);
  expect(poolMultiplier('glm-5.3-flash')).toBe(1);
  expect(PRICES['mimo-v2.6-pro']).toEqual({ input: 0.435, output: 0.87, monthly: 15 });
  expect(HEAVY[0]).toBe('glm-5.3-flash');
  expect(HEAVY).not.toContain('glm-5.2');
});

it('selects nothing when no candidate is valid', async () => {
  const fetcher = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
  const r = await benchModels(base, ['mimo-v2.6-flash', 'mimo-v2.6-pro'], fetcher);
  expect(r.routine).toBeNull();
  expect(r.heavy).toBeNull();
});

it('repair: the model of the healthy tier is kept if it passes the benchmark; it is benchmarked even when it is not in the candidate list', async () => {
  const all = ['mimo-v2.6-flash', 'glm-5.3-flash', 'qwen3.8-flash', 'kimi-k3', 'minimax-m3'];
  // Usual selection: the cheapest mimo for routine, glm for heavy
  expect(await benchModels(base, all, provider({}))).toMatchObject({ routine: 'mimo-v2.6-flash', heavy: 'glm-5.3-flash' });
  // The routine qwen works: it does not change even though there is a cheaper candidate
  expect(await benchModels(base, all, provider({}), 4, { keep: { routine: 'qwen3.8-flash' } })).toMatchObject({ routine: 'qwen3.8-flash', heavy: 'glm-5.3-flash' });
  // A heavy model that was chosen by hand and is not in the candidate list is benchmarked too and stays if it passes
  const called = new Set<string>();
  expect(await benchModels(base, all, provider({}, called), 4, { keep: { heavy: 'minimax-m3' } })).toMatchObject({ routine: 'mimo-v2.6-flash', heavy: 'minimax-m3' });
  expect(called.has('minimax-m3')).toBe(true);
  // If the kept model does not pass the benchmark (its answer is truncated) the usual selection is made
  expect(await benchModels(base, all, provider({ truncated: ['qwen3.8-flash'] }), 4, { keep: { routine: 'qwen3.8-flash' } })).toMatchObject({ routine: 'mimo-v2.6-flash' });
  // If the kept heavy model stays in the routine model's family, a candidate from a different family is picked for approval
  expect((await benchModels(base, ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'kimi-k3'], provider({}), 4, { keep: { heavy: 'mimo-v2.6-pro' } })).heavy).toBe('kimi-k3');
});

it('repair: a model that fails on real jobs is picked only when no other candidate passes', async () => {
  // glm-5.3-flash passes the small benchmark but times out on real heavy jobs: the next one,
  // mimo-v2.6-pro, is of the routine model's family, so kimi-k3 from a different family is picked
  const r = await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash', 'mimo-v2.6-pro', 'kimi-k3'], provider({}), 4, { keep: { routine: 'mimo-v2.6-flash' }, avoid: ['glm-5.3-flash'] });
  expect(r).toMatchObject({ routine: 'mimo-v2.6-flash', heavy: 'kimi-k3' });
  // Without another candidate the avoided model is picked after all (better than having no model)
  expect((await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash'], provider({}), 4, { keep: { routine: 'mimo-v2.6-flash' }, avoid: ['glm-5.3-flash'] })).heavy).toBe('glm-5.3-flash');
  // If the routine model fails, the next routine candidate takes over
  expect((await benchModels(base, ['mimo-v2.6-flash', 'glm-5.3-flash', 'qwen3.8-flash'], provider({}), 4, { avoid: ['mimo-v2.6-flash'] })).routine).toBe('glm-5.3-flash');
});
