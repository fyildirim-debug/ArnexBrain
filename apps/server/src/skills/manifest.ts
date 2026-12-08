import { z } from 'zod';

/**
 * skill.json: the manifest that turns a skill package into a set of MCP tools.
 * There is no SKILL.md: everything the model needs to know is in the tool names,
 * descriptions, parameter schemas and the short `instructions` text.
 *
 * Two kinds of skill:
 *  - kind: "script" → tools are passed to the Python entry file as argv (packages in the repo)
 *  - kind: "http"   → tools turn directly into HTTP requests (APIs added from the panel)
 */

export const identifier = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, 'lowercase letters, digits and underscores');

export const paramSchema = z.object({
  type: z.enum(['string', 'integer', 'number', 'boolean', 'array', 'object']),
  description: z.string().min(1),
  required: z.boolean().default(false),
  enum: z.array(z.string()).optional(),
  default: z.unknown().optional(),
  /** Element type for arrays (default string); object → {key: value} objects */
  items: z.enum(['string', 'integer', 'number', 'boolean', 'object']).optional(),
});

/** End-of-options separator: argparse treats everything after it as positional, so a value starting with '-' is not mistaken for a flag */
export const END_OF_OPTIONS = '--';

/**
 * Command-line argument parts, joined in order.
 * The branches are strict (strictObject): a plain object silently drops unknown keys, so a
 * {flag, param} part would fall into the {param} branch and lose its flag.
 */
export const argPartSchema = z.union([
  // fixed text
  z.string(),
  // --flag <value>; both are skipped when the parameter is absent
  z.strictObject({ flag: z.string(), param: z.string(), json: z.boolean().optional() }),
  // --flag when the boolean is true
  z.strictObject({ flagIf: z.string(), param: z.string() }),
  // array: --flag <element> for each element
  z.strictObject({ repeat: z.string(), param: z.string() }),
  // array: elements as separate arguments (no flag)
  z.strictObject({ spread: z.string() }),
  // object: --<key> <value> for each key
  z.strictObject({ kv: z.string() }),
  // the parameter value; skipped when absent
  z.strictObject({ param: z.string(), json: z.boolean().optional() }),
]);

export const httpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** HTTP tool: parameters are distributed over path, query, body and headers */
export const requestSchema = z.object({
  method: httpMethod,
  /** "/zones/{zone}/dns_records/{id}" — {param} placeholders are filled in URL-encoded */
  path: z.string().min(1),
  /** Names of the parameters that go into the query string (skipped when empty) */
  query: z.array(z.string()).default([]),
  /** Names of the parameters that go into the JSON body → {name: value} */
  body: z.array(z.string()).default([]),
  /** A single object-typed parameter is sent as the whole body (not combined with body) */
  rawBody: z.string().optional(),
  /** Extra fixed headers; ${SECRET} placeholders are resolved */
  headers: z.record(z.string(), z.string()).default({}),
  /** Body encoding */
  encoding: z.enum(['json', 'form']).default('json'),
});

export const toolSchema = z.object({
  name: identifier,
  title: z.string().optional(),
  description: z.string().min(1),
  params: z.record(z.string(), paramSchema).default({}),
  /** kind=script: argv template */
  args: z.array(argPartSchema).optional(),
  /** kind=http: request template */
  request: requestSchema.optional(),
  /** Default: skill.entry */
  entry: z.string().optional(),
  readOnly: z.boolean().default(false),
  destructive: z.boolean().default(false),
  /**
   * Search hints for the tool finder (brain_route): phrases the user uses when asking for this job
   * (everyday language, synonyms, other languages). Not shown to the client; only used for ranking.
   */
  keywords: z.array(z.string().min(1).max(80)).max(30).optional(),
  idempotent: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const secretSchema = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]{1,60}$/, 'ENV_VARIABLE format'),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().default(true),
  /** When false the panel shows it as plain text (URL, e-mail and the like); it is still stored encrypted */
  secret: z.boolean().default(true),
  default: z.string().optional(),
  /** Multi-line / JSON value */
  multiline: z.boolean().default(false),
});

export const httpConfigSchema = z.object({
  /** "https://api.example.com/v1"; ${SECRET} placeholders are resolved */
  baseUrl: z.string().url(),
  /** Headers added to every request, e.g. {"Authorization": "Bearer ${API_KEY}"} */
  headers: z.record(z.string(), z.string()).default({}),
  /** Query parameters added to every request, e.g. {"key": "${API_KEY}"} */
  query: z.record(z.string(), z.string()).default({}),
});

export const manifestSchema = z
  .object({
    name: identifier,
    title: z.string().min(1),
    description: z.string().min(1),
    kind: z.enum(['script', 'http', 'builtin']).default('script'),
    /** MCP initialize → instructions; short and operational */
    instructions: z.string().default(''),
    /** kind=script: Python entry file, relative to the skill directory */
    entry: z.string().optional(),
    /** kind=http: API root and auth headers */
    http: httpConfigSchema.optional(),
    secrets: z.array(secretSchema).default([]),
    /** File generated from the secrets and written to the working directory (e.g. scripts/config.json) */
    configFile: z
      .object({
        path: z.string(),
        /** "${SECRET_KEY}" placeholders; "${KEY:json}" embeds the value as JSON */
        template: z.unknown(),
      })
      .optional(),
    tools: z.array(toolSchema).min(1),
    /** Extra links shown in the panel */
    links: z.record(z.string(), z.string()).default({}),
  })
  .superRefine((m, ctx) => {
    if (m.kind === 'script' && !m.entry) ctx.addIssue({ code: 'custom', path: ['entry'], message: 'entry is required for kind=script' });
    if (m.kind === 'http' && !m.http) ctx.addIssue({ code: 'custom', path: ['http'], message: 'http.baseUrl is required for kind=http' });
    const names = new Set<string>();
    m.tools.forEach((t, i) => {
      if (names.has(t.name)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'name'], message: `tool '${t.name}' is defined twice` });
      names.add(t.name);
      if (m.kind === 'script' && !t.args) ctx.addIssue({ code: 'custom', path: ['tools', i, 'args'], message: 'args is required for a script tool' });
      if (m.kind === 'http' && !t.request) ctx.addIssue({ code: 'custom', path: ['tools', i, 'request'], message: 'request is required for an http tool' });
      // A flag after '--' also counts as a positional value: only {param}, {spread} and fixed text may follow it
      const sep = (t.args ?? []).indexOf(END_OF_OPTIONS);
      if (sep >= 0) {
        (t.args ?? []).slice(sep + 1).forEach((p, j) => {
          const positional = typeof p === 'string' ? !p.startsWith('-') : 'spread' in p || ('param' in p && !('flag' in p) && !('flagIf' in p) && !('repeat' in p));
          if (!positional) ctx.addIssue({ code: 'custom', path: ['tools', i, 'args', sep + 1 + j], message: `a flagged part cannot follow the '--' separator` });
        });
      }
      if (t.request) {
        const known = new Set(Object.keys(t.params));
        for (const p of [...t.request.query, ...t.request.body, ...(t.request.rawBody ? [t.request.rawBody] : [])]) {
          if (!known.has(p)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'request'], message: `'${p}' is not defined in params` });
        }
        for (const m2 of t.request.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
          if (!known.has(m2[1]!)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'request', 'path'], message: `path placeholder '${m2[1]}' is not in params` });
        }
      }
    });
  });

export type SkillManifest = z.infer<typeof manifestSchema>;
export type ToolDef = z.infer<typeof toolSchema>;
export type ParamDef = z.infer<typeof paramSchema>;
export type SecretDef = z.infer<typeof secretSchema>;
export type ArgPart = z.infer<typeof argPartSchema>;
export type RequestDef = z.infer<typeof requestSchema>;

/** Turns Zod errors into lines that can be shown in the panel */
export function formatIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}
