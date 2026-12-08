import { z } from 'zod';
import type { ParamDef, ToolDef } from './manifest.js';

/**
 * Zod schemas built from manifest parameter definitions. MCP registration (skills/mcp.ts) and
 * runner validation (skills/runner.ts) use the same conversion, so brain_route,
 * the panel test run and the memory probe follow the same rules as a direct MCP call.
 */

function itemToZod(items: ParamDef['items']): z.ZodTypeAny {
  switch (items) {
    case 'integer':
      return z.number().int();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'object':
      return z.record(z.string(), z.unknown());
    default:
      return z.string();
  }
}

export function paramToZod(p: ParamDef): z.ZodTypeAny {
  let s: z.ZodTypeAny;
  switch (p.type) {
    case 'string':
      s = p.enum ? z.enum(p.enum as [string, ...string[]]) : z.string();
      break;
    case 'integer':
      s = z.number().int();
      break;
    case 'number':
      s = z.number();
      break;
    case 'boolean':
      s = z.boolean();
      break;
    case 'array':
      s = z.array(itemToZod(p.items));
      break;
    case 'object':
      s = z.record(z.string(), z.unknown());
      break;
  }
  s = s.describe(p.description);
  if (!p.required) s = s.optional();
  return s;
}

/** Raw shape of the tool parameters (a plain z.object over it would silently drop unknown keys) */
export function paramShape(tool: ToolDef): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [k, p] of Object.entries(tool.params)) shape[k] = paramToZod(p);
  return shape;
}

// The tool definition is the same object until it is reloaded; the schema is built once
const strictCache = new WeakMap<ToolDef, z.ZodTypeAny>();

/** Strict input schema that also rejects unknown keys */
export function toolInputSchema(tool: ToolDef): z.ZodTypeAny {
  let s = strictCache.get(tool);
  if (!s) {
    s = z.strictObject(paramShape(tool));
    strictCache.set(tool, s);
  }
  return s;
}

const TYPE_LABEL: Record<string, string> = {
  string: 'a string',
  int: 'an integer',
  integer: 'an integer',
  number: 'a number',
  boolean: 'true/false',
  array: 'an array',
  object: 'an object',
  record: 'an object',
};

function pathLabel(path: PropertyKey[]): string {
  let out = '';
  for (const seg of path) out += typeof seg === 'number' ? `[${seg}]` : out ? `.${String(seg)}` : String(seg);
  return out || '(root)';
}

/**
 * Validates tool input against the manifest parameters. Returns the parsed value when
 * valid, otherwise the error text to show to the model or user.
 */
export function validateToolInput(
  tool: ToolDef,
  input: unknown,
): { ok: true; data: Record<string, unknown> } | { ok: false; message: string } {
  const parsed = toolInputSchema(tool).safeParse(input ?? {});
  if (parsed.success) return { ok: true, data: parsed.data as Record<string, unknown> };
  const given = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const known = Object.keys(tool.params);
  const lines: string[] = [];
  for (const issue of parsed.error.issues) {
    const label = pathLabel(issue.path);
    const top = issue.path[0];
    const missing = issue.path.length === 1 && typeof top === 'string' && given[top] === undefined;
    if (issue.code === 'unrecognized_keys') {
      lines.push(`unknown parameter: ${issue.keys.join(', ')} (valid: ${known.join(', ') || 'takes no parameters'})`);
    } else if (missing) {
      lines.push(`'${label}' is required`);
    } else if (issue.code === 'invalid_value' && 'values' in issue) {
      lines.push(`'${label}' must be one of: ${(issue.values as unknown[]).map(String).join(', ')}`);
    } else if (issue.code === 'invalid_type' && issue.path.length === 0) {
      lines.push('arguments must be an object');
    } else if (issue.code === 'invalid_type') {
      lines.push(`'${label}' must be ${TYPE_LABEL[String(issue.expected)] ?? String(issue.expected)}`);
    } else {
      lines.push(`'${label}': ${issue.message}`);
    }
  }
  return { ok: false, message: lines.join('; ') };
}
