import { config } from '../config.js';

/**
 * Appwrite 1.9 REST client — independent of SDK version drift, only the endpoints we need.
 * TablesDB (row-based database) + Account (session verification).
 */

export class AppwriteError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

/** Appwrite 400: invalid id parameter (e.g. `Invalid \`rowId\` param: … at most 36 chars`) */
export function isInvalidId(err: AppwriteError): boolean {
  return err.status === 400 && (/argument_invalid/i.test(err.type) || /rowId|documentId|\bid\b.*param|param.*\bid\b/i.test(err.message));
}

export type Query = { method: string; attribute?: string; values?: unknown[] };

export const Q = {
  equal: (attribute: string, ...values: unknown[]): Query => ({ method: 'equal', attribute, values }),
  notEqual: (attribute: string, value: unknown): Query => ({ method: 'notEqual', attribute, values: [value] }),
  greaterThan: (attribute: string, value: unknown): Query => ({ method: 'greaterThan', attribute, values: [value] }),
  greaterThanEqual: (attribute: string, value: unknown): Query => ({ method: 'greaterThanEqual', attribute, values: [value] }),
  lessThan: (attribute: string, value: unknown): Query => ({ method: 'lessThan', attribute, values: [value] }),
  lessThanEqual: (attribute: string, value: unknown): Query => ({ method: 'lessThanEqual', attribute, values: [value] }),
  isNull: (attribute: string): Query => ({ method: 'isNull', attribute }),
  isNotNull: (attribute: string): Query => ({ method: 'isNotNull', attribute }),
  select: (attributes: string[]): Query => ({ method: 'select', values: attributes }),
  limit: (n: number): Query => ({ method: 'limit', values: [n] }),
  offset: (n: number): Query => ({ method: 'offset', values: [n] }),
  orderDesc: (attribute: string): Query => ({ method: 'orderDesc', attribute }),
  orderAsc: (attribute: string): Query => ({ method: 'orderAsc', attribute }),
  cursorAfter: (id: string): Query => ({ method: 'cursorAfter', values: [id] }),
};

/**
 * In Appwrite 1.9 PATCH/PUT, a string value that is a JSON object with a top-level "method" key is
 * mistaken for an operator (increment, stringConcat, arrayAppend …) and applied (Databases/Action.php parseOperators).
 * A memory text, skill_defs.manifest, oauth_clients.metadata or a job payload can be such a string.
 * Such strings (and ones that already start with the mark) get an invisible mark prepended on write,
 * which is removed on read. The transformation is lossless; a marked string does not parse as JSON, so it is not an operator.
 */
export const OPERATOR_MARK = '\uE000';

export function operatorLike(value: string): boolean {
  const s = value.trim();
  if (!s.startsWith('{')) return false;
  try {
    const o = JSON.parse(s) as unknown;
    return !!o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, 'method');
  } catch {
    return false;
  }
}

export const guardValue = (v: unknown): unknown => (typeof v === 'string' && (v.startsWith(OPERATOR_MARK) || operatorLike(v)) ? OPERATOR_MARK + v : v);
export const unguardValue = (v: unknown): unknown => (typeof v === 'string' && v.startsWith(OPERATOR_MARK) ? v.slice(OPERATOR_MARK.length) : v);

function guardData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) out[k] = k.startsWith('$') ? v : guardValue(v);
  return out;
}

function unguardRow<T>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const r = row as Record<string, unknown>;
  for (const [k, v] of Object.entries(r)) if (typeof v === 'string' && v.startsWith(OPERATOR_MARK)) r[k] = unguardValue(v);
  return row;
}

export interface AppwriteRow {
  $id: string;
  $createdAt: string;
  $updatedAt: string;
  [key: string]: unknown;
}

interface RequestOptions {
  /** send the request with a user session instead of X-Appwrite-Key */
  session?: string;
  /** do not send the API key (e.g. when signing in with email) */
  noKey?: boolean;
  /** Extra headers (e.g. X-Appwrite-Timestamp) */
  headers?: Record<string, string>;
}

/** Conditional write: if the row changed after this $updatedAt, Appwrite returns 409 row_update_conflict */
export interface CasOptions {
  ifUnmodifiedSince?: string;
}

export class AppwriteRest {
  constructor(
    private readonly endpoint = config.appwrite.endpoint,
    private readonly project = config.appwrite.project,
    private readonly apiKey = config.appwrite.apiKey,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
    readonly database = config.appwrite.database,
  ) {}

  async request<T = unknown>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      'X-Appwrite-Project': this.project,
      Accept: 'application/json',
    };
    if (opts.session) headers['X-Appwrite-Session'] = opts.session;
    else if (!opts.noKey && this.apiKey) headers['X-Appwrite-Key'] = this.apiKey;
    Object.assign(headers, opts.headers ?? {});
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await this.fetcher(`${this.endpoint}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { message: text };
    }
    if (!res.ok) {
      const err = (json ?? {}) as { message?: string; type?: string };
      throw new AppwriteError(res.status, err.type ?? 'unknown', err.message ?? `Appwrite ${res.status}`);
    }
    return json as T;
  }

  private static qs(queries: Query[]): string {
    return queries.map((q) => `queries[]=${encodeURIComponent(JSON.stringify(q))}`).join('&');
  }

  /** Raw call that does not throw (schema setup: 404/409 are normal) */
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    try {
      return { status: 200, json: (await this.request<Record<string, unknown>>(method, path, body)) ?? {} };
    } catch (err) {
      if (err instanceof AppwriteError) return { status: err.status, json: { type: err.type, message: err.message } };
      throw err;
    }
  }

  // ---- TablesDB ----
  private table(tableId: string): string {
    return `/tablesdb/${encodeURIComponent(this.database)}/tables/${encodeURIComponent(tableId)}`;
  }

  /** `total: false`: Appwrite does not count the total (no 5000 cap and no cost); used for paged reads */
  async listRows<T extends AppwriteRow>(tableId: string, queries: Query[] = [], opts: { total?: boolean } = {}): Promise<{ total: number; rows: T[] }> {
    const parts = [...(queries.length ? [AppwriteRest.qs(queries)] : []), ...(opts.total === false ? ['total=false'] : [])];
    const out = await this.request<{ total: number; rows: T[] }>(`GET`, `${this.table(tableId)}/rows${parts.length ? `?${parts.join('&')}` : ''}`);
    for (const r of out?.rows ?? []) unguardRow(r);
    return out;
  }

  /** Walks all pages with a cursor (100 at a time, total not counted) */
  async allRows<T extends AppwriteRow>(tableId: string, queries: Query[] = []): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listRows<T>(tableId, [...queries, Q.limit(100), ...(cursor ? [Q.cursorAfter(cursor)] : [])], { total: false });
      out.push(...page.rows);
      if (page.rows.length < 100) break;
      cursor = page.rows[page.rows.length - 1]!.$id;
    }
    return out;
  }

  /**
   * Reads the row; null if it does not exist. An invalid id (longer than 36 characters, illegal character)
   * returns 400 from Appwrite: such a row cannot exist, so this also counts as "missing" and no error is thrown.
   */
  async getRow<T extends AppwriteRow>(tableId: string, rowId: string, select?: string[]): Promise<T | null> {
    try {
      const qs = select?.length ? `?${AppwriteRest.qs([Q.select(select)])}` : '';
      return unguardRow(await this.request<T>('GET', `${this.table(tableId)}/rows/${encodeURIComponent(rowId)}${qs}`));
    } catch (err) {
      if (err instanceof AppwriteError && (err.status === 404 || isInvalidId(err))) return null;
      throw err;
    }
  }

  async createRow<T extends AppwriteRow>(tableId: string, rowId: string, data: Record<string, unknown>): Promise<T> {
    return unguardRow(await this.request<T>('POST', `${this.table(tableId)}/rows`, { rowId, data: guardData(data) }));
  }

  /** Updates if it exists, creates otherwise (unconditional; no CAS) */
  async upsertRow<T extends AppwriteRow>(tableId: string, rowId: string, data: Record<string, unknown>): Promise<T> {
    return unguardRow(await this.request<T>('PUT', `${this.table(tableId)}/rows/${encodeURIComponent(rowId)}`, { data: guardData(data) }));
  }

  async updateRow<T extends AppwriteRow>(tableId: string, rowId: string, data: Record<string, unknown>, opts: CasOptions = {}): Promise<T> {
    const headers = opts.ifUnmodifiedSince ? { 'X-Appwrite-Timestamp': opts.ifUnmodifiedSince } : undefined;
    return unguardRow(await this.request<T>('PATCH', `${this.table(tableId)}/rows/${encodeURIComponent(rowId)}`, { data: guardData(data) }, { headers }));
  }

  /** Deletes the row; returns false if it is already gone (for single-use codes) */
  async deleteRow(tableId: string, rowId: string, opts: CasOptions = {}): Promise<boolean> {
    const headers = opts.ifUnmodifiedSince ? { 'X-Appwrite-Timestamp': opts.ifUnmodifiedSince } : undefined;
    try {
      await this.request('DELETE', `${this.table(tableId)}/rows/${encodeURIComponent(rowId)}`, undefined, { headers });
      return true;
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 404) return false;
      throw err;
    }
  }

  /** Bulk insert: at most 100 rows (each with `$id`); one call is one SQL transaction, any conflict makes the whole call 409 */
  async createRows(tableId: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<AppwriteRow[]> {
    if (rows.length > 100) throw new AppwriteError(400, 'general_argument_invalid', 'createRows takes at most 100 rows');
    const out = await this.request<{ rows?: AppwriteRow[] }>('POST', `${this.table(tableId)}/rows`, { rows: rows.map(guardData) });
    return (out?.rows ?? []).map(unguardRow);
  }

  /** Bulk upsert: at most 100 rows, atomic per call (no CAS) */
  async upsertRows(tableId: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<AppwriteRow[]> {
    if (rows.length > 100) throw new AppwriteError(400, 'general_argument_invalid', 'upsertRows takes at most 100 rows');
    const out = await this.request<{ rows?: AppwriteRow[] }>('PUT', `${this.table(tableId)}/rows`, { rows: rows.map(guardData) });
    return (out?.rows ?? []).map(unguardRow);
  }

  /**
   * Updates the rows that match the query. A call without a query is rejected because it would update the whole table;
   * bulk delete (DELETE /rows) deliberately does not exist: without a query it empties the table.
   */
  async updateRows(tableId: string, data: Record<string, unknown>, queries: Query[]): Promise<AppwriteRow[]> {
    if (!queries.some((q) => ['equal', 'lessThan', 'greaterThan', 'lessThanEqual', 'greaterThanEqual', 'notEqual', 'isNull', 'isNotNull'].includes(q.method))) {
      throw new AppwriteError(400, 'general_argument_invalid', 'updateRows cannot be called without a filter');
    }
    const out = await this.request<{ rows?: AppwriteRow[] }>('PATCH', `${this.table(tableId)}/rows`, { data: guardData(data), queries: queries.map((q) => JSON.stringify(q)) });
    return (out?.rows ?? []).map(unguardRow);
  }

  // ---- schema (additive only; no delete or change) ----
  async getTable(tableId: string): Promise<{ columns: Array<Record<string, unknown>>; indexes: Array<Record<string, unknown>> } | null> {
    const r = await this.call('GET', this.table(tableId));
    if (r.status === 404) return null;
    if (r.status >= 300) throw new AppwriteError(r.status, String(r.json.type ?? 'unknown'), String(r.json.message ?? ''));
    return { columns: (r.json.columns as Array<Record<string, unknown>>) ?? [], indexes: (r.json.indexes as Array<Record<string, unknown>>) ?? [] };
  }

  // ---- Account (user session) ----
  async createEmailSession(email: string, password: string): Promise<{ $id: string; userId: string; secret: string; expire: string }> {
    // When called with an API key, Appwrite returns the session.secret field (server-side flow)
    return this.request('POST', '/account/sessions/email', { email, password });
  }

  async getAccount(session: string): Promise<{ $id: string; email: string; name: string; status: boolean }> {
    return this.request('GET', '/account', undefined, { session });
  }

  async deleteSession(session: string): Promise<void> {
    try {
      await this.request('DELETE', '/account/sessions/current', undefined, { session });
    } catch {
      /* the session may already have ended */
    }
  }
}
