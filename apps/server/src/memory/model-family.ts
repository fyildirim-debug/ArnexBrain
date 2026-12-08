/**
 * Model family (vendor). In cross-family approval the model that makes a destructive proposal and the
 * model that approves it cannot be of the same family: models of one vendor are trained on similar
 * data and approve each other's mistakes.
 *
 * Family tokens are searched ANYWHERE in the id (provider prefix included: `us.anthropic.claude-…`,
 * `zai-glm-4.6`, `openrouter/z-ai/…`, `chatglm3`, `codex-mini`). Long, distinctive names match as a
 * substring, short tokens (o1/o3/o4, hy, zai, jev, nova …) only at a word boundary. An id that fits no
 * family becomes `unknown` and is never "different" from any model; an id that fits several families
 * (e.g. `deepseek-r1-distill-qwen`) counts as each of them. Both fail closed: no approver is found and
 * the proposal goes to the review queue.
 */
const W = (token: string) => new RegExp(`(^|[^a-z0-9])${token}(?![a-z])`);
const FAMILIES: Array<[RegExp[], string]> = [
  [[/mimo/, /xiaomi/], 'xiaomi'],
  [[/glm/, /zhipu/, W('z-?ai')], 'zhipu'],
  [[/deepseek/], 'deepseek'],
  [[/kimi/, /moonshot/], 'moonshot'],
  [[/qwen/, /qwq/, /alibaba/, /tongyi/], 'alibaba'],
  [[/minimax/, W('abab')], 'minimax'],
  [[/longcat/, /meituan/], 'meituan'],
  // `hy3`, `hy-t1` are tencent; `hyperclova` is not
  [[/hunyuan/, /tencent/, W('hy')], 'tencent'],
  [[/gpt/, /codex/, /openai/, W('o[134](?![0-9])')], 'openai'],
  [[/claude/, /anthropic/], 'anthropic'],
  [[/gemini/, /gemma/, /google/], 'google'],
  [[/grok/, W('x-?ai')], 'xai'],
  // `ollama/…` is a local runner, it does not count as meta
  [[/(?<!o)llama/, W('muse')], 'meta'],
  [[/mistral/, /mixtral/, /codestral/, /devstral/, /magistral/, /ministral/, /pixtral/], 'mistral'],
  [[/ernie/, /baidu/], 'baidu'],
  [[/doubao/, /bytedance/], 'bytedance'],
  [[W('nova'), /amazon/], 'amazon'],
  [[W('phi-?\\d'), /microsoft/], 'microsoft'],
  [[/nemotron/, /nvidia/], 'nvidia'],
  [[/cohere/, W('command-r'), W('command-a')], 'cohere'],
  [[W('jev')], 'typesafe'],
];

/** Family of an unrecognised id: it is never different from any model */
export const UNKNOWN_FAMILY = 'unknown';

/** Known families that occur in the id (ordered; empty when it is not recognised) */
export function modelFamilies(id: string): string[] {
  const name = String(id ?? '').trim().toLowerCase();
  if (!name) return [];
  return FAMILIES.filter(([patterns]) => patterns.some((p) => p.test(name))).map(([, family]) => family);
}

/** Family name for display and storage: a single family, `a+b` for several, `unknown` when not recognised */
export function modelFamily(id: string): string {
  const families = modelFamilies(id);
  return families.length ? families.join('+') : UNKNOWN_FAMILY;
}

/**
 * Are two models definitely of different families: the family of both must be known and they must share
 * none. False whenever this is not certain (it does not count as an approver).
 */
export function differentFamily(a: string, b: string): boolean {
  const fa = modelFamilies(a);
  const fb = new Set(modelFamilies(b));
  return fa.length > 0 && fb.size > 0 && !fa.some((f) => fb.has(f));
}
