import { describe, expect, it } from 'vitest';
import { toolSchema } from './manifest.js';
import { paramToZod, validateToolInput } from './params.js';

const tool = toolSchema.parse({
  name: 'sample',
  description: 'test',
  params: {
    domain: { type: 'string', description: 'domain name', required: true },
    state: { type: 'string', description: 'state', enum: ['on', 'off'] },
    limit: { type: 'integer', description: 'count' },
    rules: { type: 'array', items: 'object', description: 'rule objects' },
    flags: { type: 'array', items: 'boolean', description: 'flags' },
    ids: { type: 'array', items: 'integer', description: 'ids' },
    data: { type: 'object', description: 'body' },
  },
  args: ['x'],
});

describe('parameter schema', () => {
  it('carries objects and booleans as array elements', () => {
    const rules = paramToZod(tool.params.rules!);
    expect(rules.safeParse([{ string_to_replace: 'ACME', alias: 'ay ex see' }]).success).toBe(true);
    expect(rules.safeParse(['metin']).success).toBe(false);
    const flags = paramToZod(tool.params.flags!);
    expect(flags.safeParse([true, false]).success).toBe(true);
    expect(flags.safeParse(['true']).success).toBe(false);
  });

  it('returns valid input unchanged', () => {
    const input = { domain: 'example.com', state: 'on', limit: 5, rules: [{ a: 1 }], data: { k: 'v' } };
    const r = validateToolInput(tool, input);
    expect(r).toEqual({ ok: true, data: input });
  });

  it('rejects an unknown key and lists the valid names', () => {
    const r = validateToolInput(tool, { domain: 'example.com', zone: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain('unknown parameter: zone');
      expect(r.message).toContain('valid: domain');
    }
  });

  it('explains a missing required value, a wrong type and an out-of-enum value', () => {
    const r = validateToolInput(tool, { state: 'maybe', limit: 1.5, ids: [1, 'two'], data: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("'domain' is required");
      expect(r.message).toContain("'state' must be one of: on, off");
      expect(r.message).toContain("'limit' must be an integer");
      expect(r.message).toContain("'ids[1]' must be a number");
      expect(r.message).toContain("'data' must be an object");
    }
  });

  it('rejects non-object arguments and null values', () => {
    expect(validateToolInput(tool, [] as unknown as Record<string, unknown>).ok).toBe(false);
    expect(validateToolInput(tool, { domain: null }).ok).toBe(false);
  });
});
