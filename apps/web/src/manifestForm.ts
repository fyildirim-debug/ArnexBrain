import type { HttpMethod, Manifest, ParamDef, RequestDef, SecretDef, ToolManifest } from './api';

/**
 * Form ⇄ manifest conversion of the API editor (pure, no DOM).
 *
 * The form shows only part of the manifest. On save the manifest is not built from scratch:
 * the original manifest is the base and the fields the form edits are written over it. This keeps
 * what the form does not have: extra secrets, http/tool headers, timeoutMs, the tool title, parameter
 * default/items, links and secret descriptions. Tools and parameters are matched by their
 * original names (orig); even when renamed they do not lose their extra fields.
 */

/** "none": the parameter is defined but not sent with the request (when the original manifest binds it nowhere) */
export type ParamIn = 'path' | 'query' | 'body' | 'raw' | 'none';
export interface ParamRow {
  /** Its name in the original manifest; absent on a new row */
  orig?: string;
  name: string;
  type: ParamDef['type'];
  in: ParamIn;
  required: boolean;
  description: string;
  enum: string;
}
export interface ToolRow {
  /** Its name in the original manifest; absent on a new row */
  orig?: string;
  name: string;
  description: string;
  method: HttpMethod;
  path: string;
  encoding: 'json' | 'form';
  readOnly: boolean;
  destructive: boolean;
  params: ParamRow[];
}
export type AuthMode = 'bearer' | 'header' | 'query' | 'none';
export interface FormState {
  name: string;
  title: string;
  description: string;
  instructions: string;
  baseUrl: string;
  auth: AuthMode;
  secretKey: string;
  headerName: string;
  tools: ToolRow[];
}

export const emptyTool = (): ToolRow => ({ name: '', description: '', method: 'GET', path: '/', encoding: 'json', readOnly: true, destructive: false, params: [] });
export const emptyParam = (): ParamRow => ({ name: '', type: 'string', in: 'query', required: false, description: '', enum: '' });
export const blankForm = (): FormState => ({ name: '', title: '', description: '', instructions: '', baseUrl: 'https://', auth: 'bearer', secretKey: 'API_TOKEN', headerName: 'X-API-Key', tools: [emptyTool()] });

interface AuthInfo {
  auth: AuthMode;
  secretKey: string;
  headerName: string;
  /** The http.headers (bearer/header) or http.query (query) key that holds the auth value */
  entry: string | null;
}

const PLACEHOLDER = /^\$\{[A-Z0-9_]+\}$/;

/** Detects the auth style of the manifest: a Bearer header, a plain ${SECRET} header or a query parameter */
export function detectAuth(m: Manifest | undefined): AuthInfo {
  const headers = m?.http?.headers ?? {};
  const query = m?.http?.query ?? {};
  const fallbackKey = m?.secrets?.[0]?.key ?? 'API_TOKEN';
  const keyOf = (v: string) => /\$\{([A-Z0-9_]+)\}/.exec(v)?.[1] ?? fallbackKey;
  const bearer = Object.entries(headers).find(([k, v]) => k.toLowerCase() === 'authorization' && /^Bearer \$\{/.test(v));
  if (bearer) return { auth: 'bearer', secretKey: keyOf(bearer[1]), headerName: 'X-API-Key', entry: bearer[0] };
  const hdr = Object.entries(headers).find(([, v]) => PLACEHOLDER.test(v));
  if (hdr) return { auth: 'header', secretKey: keyOf(hdr[1]), headerName: hdr[0], entry: hdr[0] };
  const qry = Object.entries(query).find(([, v]) => PLACEHOLDER.test(v));
  if (qry) return { auth: 'query', secretKey: keyOf(qry[1]), headerName: qry[0], entry: qry[0] };
  return { auth: 'none', secretKey: fallbackKey, headerName: 'X-API-Key', entry: null };
}

export function fromManifest(m: Manifest): FormState {
  const a = detectAuth(m);
  const tools: ToolRow[] = (m.tools ?? []).map((t) => {
    const r: Partial<RequestDef> = t.request ?? {};
    const path = r.path ?? '/';
    const query = r.query ?? [];
    const body = r.body ?? [];
    const pathParams = new Set([...path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((x) => x[1]!));
    return {
      orig: t.name,
      name: t.name,
      description: t.description ?? '',
      method: r.method ?? 'GET',
      path,
      encoding: r.encoding ?? 'json',
      readOnly: !!t.readOnly,
      destructive: !!t.destructive,
      params: Object.entries(t.params ?? {}).map(([name, p]): ParamRow => ({
        orig: name,
        name,
        type: p.type,
        in: pathParams.has(name) ? 'path' : r.rawBody === name ? 'raw' : body.includes(name) ? 'body' : query.includes(name) ? 'query' : 'none',
        required: !!p.required,
        description: p.description ?? '',
        enum: (p.enum ?? []).join(', '),
      })),
    };
  });
  return { name: m.name ?? '', title: m.title ?? '', description: m.description ?? '', instructions: m.instructions ?? '', baseUrl: m.http?.baseUrl ?? '', auth: a.auth, secretKey: a.secretKey, headerName: a.headerName, tools };
}

function toolFromRow(row: ToolRow, prev: ToolManifest | undefined): ToolManifest {
  const params: Record<string, ParamDef> = {};
  const query: string[] = [];
  const body: string[] = [];
  let rawBody: string | undefined;
  for (const p of row.params) {
    if (!p.name) continue;
    const old = p.orig !== undefined ? prev?.params?.[p.orig] : undefined;
    const def: ParamDef = { ...old, type: p.type, description: p.description || p.name, required: p.in === 'path' ? true : p.required };
    // If the enum text did not change the original array stays: values containing a comma must not be split
    if (old?.enum && p.enum === old.enum.join(', ')) def.enum = old.enum;
    else if (p.enum.trim()) def.enum = p.enum.split(',').map((x) => x.trim()).filter(Boolean);
    else delete def.enum;
    if (def.type !== 'array') delete def.items;
    params[p.name] = def;
    if (p.in === 'query') query.push(p.name);
    else if (p.in === 'body') body.push(p.name);
    else if (p.in === 'raw') rawBody = p.name;
  }
  const request: RequestDef = { ...prev?.request, method: row.method, path: row.path, query, body, headers: { ...prev?.request?.headers }, encoding: row.encoding };
  if (rawBody) request.rawBody = rawBody;
  else delete request.rawBody;
  return { ...prev, name: row.name, description: row.description, params, request, readOnly: row.readOnly, destructive: row.destructive };
}

/** Whether the ${KEY} or ${KEY:json} placeholder appears on the request side of the manifest (http, tools, configFile) */
function referencesSecret(m: Pick<Manifest, 'http' | 'tools' | 'configFile'>, key: string): boolean {
  const text = JSON.stringify({ http: m.http, tools: m.tools, configFile: m.configFile });
  return new RegExp(`\\$\\{${key}(?::[a-z]+)?\\}`).test(text);
}

/**
 * Converts the form to a manifest. If `base` is given (edit, import, coming back from JSON) the form
 * is laid over it; otherwise the manifest is built from the form alone.
 */
export function toManifest(f: FormState, base?: Manifest): Manifest {
  const orig = detectAuth(base);
  const headers: Record<string, string> = { ...base?.http?.headers };
  const query: Record<string, string> = { ...base?.http?.query };
  const custom = f.auth === 'header' || f.auth === 'query';
  const authChanged = f.auth !== orig.auth || (f.auth !== 'none' && f.secretKey !== orig.secretKey) || (custom && f.headerName !== orig.headerName);
  if (authChanged) {
    // Only the old auth entry changes; the other fixed header and query values stay as they are
    if (orig.entry !== null) {
      if (orig.auth === 'query') delete query[orig.entry];
      else delete headers[orig.entry];
    }
    if (f.auth === 'bearer') headers[orig.auth === 'bearer' && orig.entry ? orig.entry : 'Authorization'] = `Bearer \${${f.secretKey}}`;
    else if (f.auth === 'header') headers[f.headerName] = `\${${f.secretKey}}`;
    else if (f.auth === 'query') query[f.headerName] = `\${${f.secretKey}}`;
  }

  const prevTools = new Map((base?.tools ?? []).map((t) => [t.name, t]));
  const tools = f.tools.map((row) => toolFromRow(row, row.orig !== undefined ? prevTools.get(row.orig) : undefined));
  const http = { ...base?.http, baseUrl: f.baseUrl, headers, query };

  let secrets: SecretDef[] = (base?.secrets ?? []).map((s) => ({ ...s }));
  if (authChanged) {
    const oldKey = orig.auth !== 'none' ? orig.secretKey : null;
    const oldLeft = !!oldKey && (f.auth === 'none' || oldKey !== f.secretKey);
    // If auth no longer uses it and it appears nowhere else, the old secret definition is dropped (the saved value is not deleted)
    const dropOld = oldLeft && !referencesSecret({ http, tools, configFile: base?.configFile }, oldKey);
    if (f.auth !== 'none' && !secrets.some((s) => s.key === f.secretKey)) {
      const prev = oldLeft ? secrets.find((s) => s.key === oldKey) : undefined;
      if (prev && dropOld) {
        // The key was renamed: label, description and the required flag carry over unchanged
        secrets = secrets.map((s) => (s === prev ? { ...s, key: f.secretKey } : s));
      } else {
        secrets.push(prev ? { ...prev, key: f.secretKey } : { key: f.secretKey, label: f.auth === 'bearer' ? 'API token' : 'API key', required: true, secret: true, multiline: false });
      }
    }
    if (dropOld) secrets = secrets.filter((s) => s.key !== oldKey);
  }

  return { ...base, name: f.name, title: f.title, description: f.description, kind: 'http', instructions: f.instructions, http, secrets, tools, links: base?.links ?? {} };
}
