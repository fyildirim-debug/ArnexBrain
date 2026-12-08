import { AppwriteRest } from '../appwrite/rest.js';
import { MemTables } from '../store/memtables.js';
import { RowStoreError, type Filter, type RowQuery } from '../store/rows.js';
import { MEMORIES_LEGACY } from '../store/schema.js';
import { AppwriteStore } from '../store/appwrite.js';

/**
 * Fake Appwrite 1.9 REST server for tests (at the fetch level): AppwriteRest's real request
 * code (query strings, headers, bodies) runs unchanged. Rows live in the MemTables engine that the
 * file store uses. Mimicked: query JSON, X-Appwrite-Timestamp CAS, 400 for ids longer than 36
 * characters, the `total` cap of 5000 (0 with total=false), default limit 25,
 * asynchronous column setup (processing → available, failed on request) and parsing of a string
 * value as an operator on PATCH/PUT (Databases/Action.php parseOperators).
 */

export interface FakeAppwriteOptions {
  /** how many table reads until a new column/index is ready */
  columnDelay?: number;
  /** all requests return 401 (the API key lacks permissions) */
  unauthorized?: boolean;
}

const LEGACY_LENIENT = ['secrets', 'oauth_clients', 'oauth_codes', 'oauth_tokens', 'audit', 'skill_defs', 'vault_items', 'knowledge_docs'];
/** Operator names Appwrite recognizes (Operator::isMethod) */
const OPERATORS = new Set(['increment', 'decrement', 'multiply', 'divide', 'modulo', 'power', 'stringConcat', 'stringReplace', 'arrayAppend', 'arrayPrepend', 'arrayInsert', 'arrayRemove', 'arrayUnique', 'arrayIntersect', 'arrayDiff', 'arrayFilter', 'toggle', 'dateAddDays', 'dateSubDays', 'dateSetNow']);

export interface FakeCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function toQuery(raw: string[]): Partial<RowQuery> & { total?: boolean } {
  const q: Partial<RowQuery> = { where: [], order: [] };
  for (const s of raw) {
    const x = JSON.parse(s) as { method: string; attribute?: string; values?: unknown[] };
    const v = x.values ?? [];
    switch (x.method) {
      case 'limit':
        q.limit = Number(v[0]);
        break;
      case 'offset':
        throw new RowStoreError(400, 'general_query_invalid', 'offset is not supported by the fake server');
      case 'cursorAfter':
        q.cursorAfter = String(v[0]);
        break;
      case 'orderAsc':
      case 'orderDesc':
        q.order!.push([x.attribute!, x.method === 'orderAsc' ? 'asc' : 'desc']);
        break;
      case 'select':
        q.select = v.map(String);
        break;
      default:
        q.where!.push({ op: x.method as Filter['op'], col: x.attribute!, values: v });
    }
  }
  return q;
}

export function fakeAppwrite(opts: FakeAppwriteOptions = {}) {
  const mem = new MemTables({}, { [MEMORIES_LEGACY.id]: structuredClone(MEMORIES_LEGACY) }, { lenientTables: LEGACY_LENIENT, columnDelay: opts.columnDelay ?? 0 });
  const calls: FakeCall[] = [];
  const reply = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fail = (err: unknown) => {
    if (err instanceof RowStoreError) return reply(err.status, { message: err.message, type: err.type, code: err.status });
    return reply(500, { message: (err as Error).message, type: 'general_server_error', code: 500 });
  };

  /** PATCH/PUT: if operator JSON arrives as a string value, Appwrite applies it */
  const parseOperators = (table: string, id: string | null, data: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const current = id ? (mem.hasTable(table) ? mem.get(table, id) : null) : null;
    for (const [k, v] of Object.entries(data)) {
      out[k] = v;
      if (typeof v !== 'string') continue;
      let op: { method?: unknown; values?: unknown[] } | null = null;
      try {
        op = JSON.parse(v) as { method?: unknown; values?: unknown[] };
      } catch {
        continue;
      }
      if (!op || typeof op !== 'object' || Array.isArray(op) || typeof op.method !== 'string' || !OPERATORS.has(op.method)) continue;
      const prev = current?.[k];
      if (op.method === 'stringConcat' && typeof prev === 'string') out[k] = prev + String(op.values?.[0] ?? '');
      else if ((op.method === 'increment' || op.method === 'decrement') && typeof prev === 'number') out[k] = prev + (op.method === 'increment' ? 1 : -1) * Number(op.values?.[0] ?? 1);
      else throw new RowStoreError(400, 'general_bad_request', `Invalid operator for attribute "${k}"`);
    }
    return out;
  };

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const path = url.pathname.replace(/^\/v1/, '');
    calls.push({ method, path: `${path}${url.search}`, headers, body });
    if (opts.unauthorized) return reply(401, { message: 'The current user or API key does not have the required scopes to access the requested resource.', type: 'general_unauthorized_scope', code: 401 });
    try {
      if (path === '/health/version') return reply(200, { version: '1.9.6' });
      if (path === '/tablesdb' && method === 'POST') return reply(409, { message: 'Database already exists', type: 'database_already_exists', code: 409 });
      const rows = /^\/tablesdb\/[^/]+\/tables\/([^/]+)\/rows(?:\/([^/]+))?$/.exec(path);
      if (!rows) {
        const r = await mem.schemaCall(method, path, body);
        return reply(r.status, r.json);
      }
      const table = decodeURIComponent(rows[1]!);
      const id = rows[2] !== undefined ? decodeURIComponent(rows[2]) : null;
      const cas = headers['X-Appwrite-Timestamp'];
      if (id === null) {
        if (method === 'GET') {
          const q = toQuery(url.searchParams.getAll('queries[]'));
          return reply(200, mem.list(table, q, { total: url.searchParams.get('total') !== 'false' }));
        }
        if (method === 'POST' && Array.isArray(body?.rows)) return reply(201, { total: (body!.rows as unknown[]).length, rows: mem.createMany(table, body!.rows as Array<Record<string, unknown> & { $id: string }>) });
        if (method === 'POST') return reply(201, mem.create(table, String(body?.rowId), (body?.data ?? {}) as Record<string, unknown>));
        if (method === 'PUT' && Array.isArray(body?.rows)) {
          const out = (body!.rows as Array<Record<string, unknown> & { $id: string }>).map(({ $id, ...data }) => mem.upsert(table, $id, parseOperators(table, $id, data)));
          return reply(200, { total: out.length, rows: out });
        }
        if (method === 'PATCH') {
          const q = toQuery(((body?.queries ?? []) as string[]));
          if (!q.where?.length) throw new RowStoreError(400, 'general_argument_invalid', 'bulk update without a query');
          const out = mem.updateWhere(table, parseOperators(table, null, (body?.data ?? {}) as Record<string, unknown>), q.where);
          return reply(200, { total: out.length, rows: out });
        }
        return reply(405, { message: 'method', type: 'general_not_implemented' });
      }
      if (method === 'GET') {
        const row = mem.get(table, id);
        if (!row) return reply(404, { message: 'Row with the requested ID could not be found.', type: 'row_not_found', code: 404 });
        const select = toQuery(url.searchParams.getAll('queries[]')).select;
        return reply(200, select ? Object.fromEntries(Object.entries(row).filter(([k]) => k === '$id' || select.includes(k))) : row);
      }
      if (method === 'PUT') return reply(200, mem.upsert(table, id, parseOperators(table, id, (body?.data ?? {}) as Record<string, unknown>)));
      if (method === 'PATCH') return reply(200, mem.update(table, id, parseOperators(table, id, (body?.data ?? {}) as Record<string, unknown>), cas));
      if (method === 'DELETE') {
        mem.remove(table, id, cas);
        return reply(204, undefined);
      }
      return reply(405, { message: 'method', type: 'general_not_implemented' });
    } catch (err) {
      return fail(err);
    }
  };

  const api = new AppwriteRest('https://aw.test/v1', 'project', 'key', fetcher as typeof fetch, 'arnexbrain');
  return { mem, api, calls, fetch: fetcher, store: () => new AppwriteStore(api, { pollMs: 0, sleep: async () => undefined }) };
}
