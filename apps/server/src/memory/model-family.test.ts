import { describe, expect, it } from 'vitest';
import { differentFamily, modelFamilies, modelFamily } from './model-family.js';

describe('model family', () => {
  it('maps known prefixes to the vendor', () => {
    const cases: Array<[string, string]> = [
      ['mimo-v2-flash', 'xiaomi'], ['glm-5.3-flash', 'zhipu'], ['GLM-4.6', 'zhipu'], ['deepseek-v3.2', 'deepseek'],
      ['kimi-k2-thinking', 'moonshot'], ['qwen3-coder', 'alibaba'], ['minimax-m2', 'minimax'], ['longcat-flash-chat', 'meituan'],
      ['hy3-preview', 'tencent'], ['hunyuan-t1', 'tencent'], ['gpt-5.1-codex', 'openai'], ['o1', 'openai'], ['o3-mini', 'openai'], ['o4-mini', 'openai'],
      ['claude-sonnet-4-5', 'anthropic'], ['gemini-3-pro', 'google'], ['gemma-3-27b', 'google'], ['grok-4', 'xai'],
      ['llama-4-maverick', 'meta'], ['muse-spark', 'meta'], ['mistral-large', 'mistral'], ['codestral-2508', 'mistral'],
      ['devstral-medium', 'mistral'], ['magistral-small', 'mistral'], ['jev-1', 'typesafe'],
    ];
    for (const [id, family] of cases) expect(modelFamily(id), id).toBe(family);
  });

  it('drops the provider prefix and ignores letter case', () => {
    expect(modelFamily('openrouter/anthropic/Claude-3.5-Haiku')).toBe('anthropic');
    expect(modelFamily('zai-org/GLM-4.5')).toBe('zhipu');
    expect(modelFamily('  opencode/kimi-k2  ')).toBe('moonshot');
  });

  it('searches the family token anywhere in the id', () => {
    const cases: Array<[string, string]> = [
      ['us.anthropic.claude-3-5-sonnet', 'anthropic'], ['anthropic.claude-v2', 'anthropic'], ['openrouter/z-ai/glm-4.6', 'zhipu'],
      ['zai-glm-4.6', 'zhipu'], ['z-ai-glm', 'zhipu'], ['chatglm3', 'zhipu'], ['codex-mini-latest', 'openai'], ['gpt-oss-120b', 'openai'],
      ['accounts/fireworks/models/kimi-k2', 'moonshot'], ['moonshot-v1-8k', 'moonshot'], ['qwen3-coder:free', 'alibaba'], ['grok-code-fast-1', 'xai'],
      ['ernie-4.5', 'baidu'], ['doubao-seed', 'bytedance'], ['ollama/qwen3:8b', 'alibaba'],
    ];
    for (const [id, family] of cases) expect(modelFamily(id), id).toBe(family);
  });

  it('an unrecognised id becomes "unknown"; short tokens do not match inside a word', () => {
    for (const id of ['big-pickle', 'hyperclova-x', 'o1x-trial', 'sonoma-sky-alpha', 'code-supernova', 'custom-model', '']) expect(modelFamily(id), id).toBe('unknown');
    expect(modelFamilies('big-pickle')).toEqual([]);
  });

  it('fails closed: an unknown or multi-family id does not count as different', () => {
    expect(differentFamily('glm-5.3-flash', 'kimi-k3')).toBe(true);
    expect(differentFamily('glm-5.3-flash', 'glm-4.6')).toBe(false);
    // "big" and "zai" used to count as separate families, so an approver was picked
    expect(differentFamily('glm-5.3-flash', 'big-pickle')).toBe(false);
    expect(differentFamily('big-pickle', 'glm-5.3-flash')).toBe(false);
    expect(differentFamily('big-pickle', 'another-unknown')).toBe(false);
    expect(differentFamily('glm-5.3-flash', 'zai-glm-4.6')).toBe(false);
    expect(differentFamily('claude-sonnet-4-5', 'us.anthropic.claude-3-5-sonnet')).toBe(false);
    expect(differentFamily('gpt-5', 'codex-mini-latest')).toBe(false);
    expect(differentFamily('', 'kimi-k3')).toBe(false);
    // A distilled model counts as both families
    expect(modelFamily('deepseek-r1-distill-qwen-32b')).toBe('deepseek+alibaba');
    expect(differentFamily('deepseek-r1-distill-qwen-32b', 'qwen3-coder')).toBe(false);
    expect(differentFamily('deepseek-r1-distill-qwen-32b', 'deepseek-v3.2')).toBe(false);
    expect(differentFamily('deepseek-r1-distill-qwen-32b', 'kimi-k3')).toBe(true);
  });
});
