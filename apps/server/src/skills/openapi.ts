import type { ParamDef, RequestDef, SkillManifest, ToolDef } from './manifest.js';

/**
 * OpenAPI 3.x (JSON) → draft http skill manifest.
 * The goal is not a perfect mapping but a good starting point to edit in the panel:
 * operationId → tool name, parameters → params (path/query), requestBody (json) → body params.
 */

interface OpenApiDoc {
  info?: { title?: string; description?: string };
  servers?: { url: string }[];
  paths?: Record<string, Record<string, OpenApiOp | unknown>>;
  components?: { schemas?: Record<string, JsonSchema>; securitySchemes?: Record<string, { type: string; scheme?: string; in?: string; name?: string }> };
}
interface OpenApiOp {
  operationId?: string;
  summary?: string;
  description?: string;
  deprecated?: boolean;
  parameters?: OpenApiParam[];
  requestBody?: { content?: Record<string, { schema?: JsonSchema }> };
}
interface OpenApiParam {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  schema?: JsonSchema;
  $ref?: string;
}
interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  $ref?: string;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export interface ImportOptions {
  name: string;
  title?: string;
  baseUrl?: string;
  /** Maximum number of tools (for large specs) */
  maxTools?: number;
  /** Only paths with this prefix (e.g. /zones) */
  pathPrefix?: string;
}

export function manifestFromOpenApi(doc: OpenApiDoc, opts: ImportOptions): { manifest: SkillManifest; skipped: string[] } {
  const resolve = (s: JsonSchema | undefined): JsonSchema | undefined => {
    let cur = s;
    for (let i = 0; cur?.$ref && i < 5; i++) {
      const key = cur.$ref.replace(/^#\/components\/schemas\//, '');
      cur = doc.components?.schemas?.[key];
    }
    if (cur?.allOf?.length) {
      const merged: JsonSchema = { type: 'object', properties: {}, required: [] };
      for (const part of cur.allOf) {
        const r = resolve(part);
        Object.assign(merged.properties!, r?.properties ?? {});
        merged.required!.push(...(r?.required ?? []));
      }
      return merged;
    }
    return cur;
  };
  const toParamType = (s: JsonSchema | undefined): ParamDef['type'] => {
    const t = Array.isArray(s?.type) ? s!.type.find((x) => x !== 'null') : s?.type;
    switch (t) {
      case 'integer':
        return 'integer';
      case 'number':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'array':
        return 'array';
      case 'object':
        return 'object';
      default:
        return 'string';
    }
  };
  /** Array element type; types that cannot be represented, such as a nested array, fall back to string as before */
  const toItems = (s: JsonSchema | undefined): ParamDef['items'] => {
    const t = toParamType(resolve(s?.items));
    return t === 'array' ? 'string' : t;
  };
  /** Parameter definition: carries the element type for arrays and the enum for strings */
  const toParam = (s: JsonSchema | undefined, description: string, required: boolean): ParamDef => {
    const type = toParamType(s);
    const items = type === 'array' ? toItems(s) : undefined;
    return {
      type,
      description,
      required,
      ...(items && items !== 'string' ? { items } : {}),
      ...(s?.enum ? { enum: s.enum.map(String) } : {}),
    };
  };
  const safeName = (s: string) =>
    s
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/^_+|_+$/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 40) || 'op';

  const tools: ToolDef[] = [];
  const skipped: string[] = [];
  const used = new Set<string>();
  const max = opts.maxTools ?? 80;

  for (const [rawPath, item] of Object.entries(doc.paths ?? {})) {
    if (opts.pathPrefix && !rawPath.startsWith(opts.pathPrefix)) continue;
    const pathLevelParams = (item as { parameters?: OpenApiParam[] }).parameters ?? [];
    for (const method of METHODS) {
      const op = item[method] as OpenApiOp | undefined;
      if (!op || typeof op !== 'object') continue;
      if (op.deprecated) {
        skipped.push(`${method.toUpperCase()} ${rawPath} (deprecated)`);
        continue;
      }
      if (tools.length >= max) {
        skipped.push(`${method.toUpperCase()} ${rawPath} (limit ${max})`);
        continue;
      }
      let name = safeName(op.operationId ?? `${method}_${rawPath.replace(/\{[^}]+\}/g, 'by')}`);
      let n = 2;
      while (used.has(name)) name = `${name.slice(0, 36)}_${n++}`;
      used.add(name);

      const params: Record<string, ParamDef> = {};
      const request: RequestDef = { method: method.toUpperCase() as RequestDef['method'], path: rawPath, query: [], body: [], headers: {}, encoding: 'json' };
      for (const p of [...pathLevelParams, ...(op.parameters ?? [])]) {
        if (!p?.name || p.in === 'cookie' || p.in === 'header') continue;
        const schema = resolve(p.schema);
        params[p.name] = toParam(schema, p.description ?? schema?.description ?? `${p.in} parameter`, p.in === 'path' ? true : !!p.required);
        if (p.in === 'query') request.query.push(p.name);
      }
      // add path placeholders even if they are not defined in parameters
      for (const m of rawPath.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        if (!params[m[1]!]) params[m[1]!] = { type: 'string', description: 'path parameter', required: true };
      }
      const jsonBody = op.requestBody?.content?.['application/json']?.schema ?? op.requestBody?.content?.['*/*']?.schema;
      const formBody = op.requestBody?.content?.['application/x-www-form-urlencoded']?.schema;
      const bodySchema = resolve(jsonBody ?? formBody);
      if (bodySchema?.properties) {
        if (formBody && !jsonBody) request.encoding = 'form';
        for (const [k, s] of Object.entries(bodySchema.properties)) {
          if (params[k]) continue;
          const rs = resolve(s);
          params[k] = toParam(rs, rs?.description ?? s.description ?? 'body field', (bodySchema.required ?? []).includes(k));
          request.body.push(k);
        }
      } else if (bodySchema) {
        params.body = { type: 'object', description: bodySchema.description ?? 'JSON body', required: true };
        request.rawBody = 'body';
      }
      const readOnly = method === 'get';
      tools.push({
        name,
        description: (op.summary ?? op.description ?? `${method.toUpperCase()} ${rawPath}`).trim().slice(0, 500),
        params,
        request,
        readOnly,
        destructive: method === 'delete',
      });
    }
  }
  if (tools.length === 0) throw new Error('No usable operation found in the spec');

  const secrets: SkillManifest['secrets'] = [];
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  const sec = Object.values(doc.components?.securitySchemes ?? {})[0];
  if (sec?.type === 'http' && sec.scheme === 'bearer') {
    secrets.push({ key: 'API_TOKEN', label: 'API token', required: true, secret: true, multiline: false });
    headers.Authorization = 'Bearer ${API_TOKEN}';
  } else if (sec?.type === 'apiKey' && sec.name) {
    secrets.push({ key: 'API_KEY', label: 'API key', required: true, secret: true, multiline: false });
    if (sec.in === 'query') query[sec.name] = '${API_KEY}';
    else headers[sec.name] = '${API_KEY}';
  } else {
    secrets.push({ key: 'API_TOKEN', label: 'API token', description: 'Sent as an Authorization: Bearer header; leave empty if not needed', required: false, secret: true, multiline: false });
    headers.Authorization = 'Bearer ${API_TOKEN}';
  }

  const manifest: SkillManifest = {
    name: opts.name,
    title: opts.title ?? doc.info?.title ?? opts.name,
    description: (doc.info?.description ?? `${doc.info?.title ?? opts.name} API`).trim().slice(0, 600),
    kind: 'http',
    instructions: '',
    http: { baseUrl: opts.baseUrl ?? doc.servers?.[0]?.url ?? 'https://example.com', headers, query },
    secrets,
    tools,
    links: {},
  };
  return { manifest, skipped };
}
