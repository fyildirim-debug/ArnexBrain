import fs from 'node:fs/promises';
import path from 'node:path';
import { MemTables } from './memtables.js';
import { RowConflict, RowStoreError, assertId, type Filter, type RowQuery, type RowStore, type SchemaReport, type StoredRow } from './rows.js';
import { MEMORIES_LEGACY, type ColumnSpec, type TableSpec } from './schema.js';
import { ensureSchemaVia } from './schema-ensure.js';
import type { AuditEntry, KnowledgeRow, MemoryRow, OAuthClient, OAuthCode, OAuthToken, SecretRow, SkillDef, Store, VaultRow } from './types.js';

/** Same column limits as the Appwrite schema (scripts/setup-appwrite.ts) */
const SOURCE_MAX = 16;
export const SECRET_VALUE_MAX = 16384;

interface FileData {
  secrets: SecretRow[];
  clients: OAuthClient[];
  codes: OAuthCode[];
  tokens: OAuthToken[];
  audit: AuditEntry[];
  skillDefs: SkillDef[];
  vault: VaultRow[];
  knowledge: KnowledgeRow[];
  memories: MemoryRow[];
  /** Storage v3 tables (after ensureSchema) */
  tables?: Record<string, StoredRow[]>;
  schema?: Record<string, TableSpec>;
  /**
   * memories.versionId / contentHash: kept separately, not on the row. An older version (rollback)
   * reading the file sees no foreign fields in the records; it writes an unknown top-level key back unchanged.
   */
  memoryHeads?: Record<string, { versionId: string | null; contentHash: string | null }>;
}

/** Makes a rename durable; some platforms and file systems cannot open a directory, which is not an error */
async function syncDir(dir: string): Promise<void> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(dir, 'r');
    await fh.sync();
  } catch {
    // best effort
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Table engine error → RowConflict (409), or passed through unchanged */
function mapped(err: unknown, table: string, id: string): unknown {
  if (err instanceof RowStoreError && err.status === 409) return new RowConflict(err.type === 'row_update_conflict' ? 'modified' : 'exists', table, id);
  return err;
}

/** The file store's row store: in-memory engine + atomic write to store.json on every write */
class FileRowStore implements RowStore {
  constructor(private readonly owner: FileStore) {}

  private get mem(): MemTables {
    return this.owner.tablesEngine();
  }

  async ensureSchema(tables: TableSpec[], extra: Array<{ table: string; columns: ColumnSpec[] }> = []): Promise<SchemaReport> {
    // the memories table lives in a separate array in the file; the schema entry is only for column compatibility
    if (extra.some((e) => e.table === MEMORIES_LEGACY.id)) this.mem.specs[MEMORIES_LEGACY.id] ??= structuredClone(MEMORIES_LEGACY);
    const report = await ensureSchemaVia((m, p, b) => this.mem.schemaCall(m, p, b), 'file', tables, extra, { pollMs: 0, sleep: async () => undefined });
    await this.owner.persist();
    return report;
  }

  async get(table: string, id: string, select?: string[]): Promise<StoredRow | null> {
    assertId(id);
    if (!this.mem.hasTable(table)) return null;
    const row = this.mem.get(table, id);
    if (!row || !select?.length) return row;
    const keep = new Set(['$id', '$sequence', '$createdAt', '$updatedAt', ...select]);
    return Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k))) as StoredRow;
  }

  async create(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    assertId(id);
    try {
      const row = this.mem.create(table, id, data);
      await this.owner.persist();
      return row;
    } catch (err) {
      throw mapped(err, table, id);
    }
  }

  async createMany(table: string, rows: Array<Record<string, unknown> & { $id: string }>): Promise<void> {
    if (!rows.length) return;
    for (const r of rows) assertId(r.$id);
    try {
      this.mem.createMany(table, rows);
    } catch (err) {
      throw mapped(err, table, rows[0]!.$id);
    }
    await this.owner.persist();
  }

  async upsert(table: string, id: string, data: Record<string, unknown>): Promise<StoredRow> {
    assertId(id);
    const row = this.mem.upsert(table, id, data);
    await this.owner.persist();
    return row;
  }

  async update(table: string, id: string, data: Record<string, unknown>, ifUnmodifiedSince?: string): Promise<StoredRow> {
    assertId(id);
    try {
      const row = this.mem.update(table, id, data, ifUnmodifiedSince);
      await this.owner.persist();
      return row;
    } catch (err) {
      if (err instanceof RowStoreError && err.status === 404 && err.type === 'row_not_found') throw new RowConflict('missing', table, id);
      throw mapped(err, table, id);
    }
  }

  async updateMany(table: string, ids: string[], data: Record<string, unknown>): Promise<number> {
    if (!ids.length) return 0;
    if (ids.length > 100) throw new RowStoreError(400, 'general_argument_invalid', 'updateMany takes at most 100 ids');
    for (const id of ids) assertId(id);
    const n = this.mem.updateWhere(table, data, [{ op: 'equal', col: '$id', values: ids }]).length;
    await this.owner.persist();
    return n;
  }

  async remove(table: string, id: string, ifUnmodifiedSince?: string): Promise<boolean> {
    assertId(id);
    try {
      this.mem.remove(table, id, ifUnmodifiedSince);
    } catch (err) {
      if (err instanceof RowStoreError && err.status === 404) return false;
      throw mapped(err, table, id);
    }
    await this.owner.persist();
    return true;
  }

  async list(table: string, q: RowQuery): Promise<StoredRow[]> {
    return this.mem.list(table, q, { total: false }).rows;
  }

  async count(table: string, where: Filter[]): Promise<number> {
    return this.mem.list(table, { where, limit: 1 }).total;
  }

  async scan(table: string, q: Omit<RowQuery, 'cursorAfter' | 'order'>, onPage: (rows: StoredRow[]) => Promise<void> | void): Promise<void> {
    let cursor: string | undefined;
    const limit = Math.max(1, Math.min(q.limit || 100, 100));
    for (;;) {
      const rows = this.mem.list(table, { ...q, order: [['$sequence', 'asc']], limit, cursorAfter: cursor }, { total: false }).rows;
      if (rows.length) await onPage(rows);
      if (rows.length < limit) return;
      cursor = rows[rows.length - 1]!.$id;
    }
  }
}

/**
 * JSON file store for development and single-machine setups. Appwrite is the other backend;
 * this class is the reference implementation of the Store interface and runs in tests.
 */
export class FileStore implements Store {
  private data: FileData = { secrets: [], clients: [], codes: [], tokens: [], audit: [], skillDefs: [], vault: [], knowledge: [], memories: [] };
  private writing: Promise<void> = Promise.resolve();
  /** The write that has been scheduled but has not started yet (shared by the calls that arrive meanwhile) */
  private queued: Promise<void> | null = null;
  private mem = new MemTables();
  /** CAS stamp of memories rows (equivalent of Appwrite $updatedAt; in-process) */
  private readonly stamps = new Map<string, string>();
  readonly rows: RowStore = new FileRowStore(this);

  constructor(private readonly file: string) {}

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      this.data = { ...this.data, ...(JSON.parse(raw) as Partial<FileData>) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    this.mem = new MemTables(this.data.tables ?? {}, this.data.schema ?? {});
  }

  /** @internal for FileRowStore */
  tablesEngine(): MemTables {
    return this.mem;
  }

  /** @internal write to the file after a table write */
  persist(): Promise<void> {
    if (Object.keys(this.mem.specs).length) {
      this.data.tables = this.mem.rows;
      this.data.schema = this.mem.specs;
    }
    return this.flush();
  }

  private stampOf(id: string): string {
    let s = this.stamps.get(id);
    if (!s) {
      s = this.mem.now();
      this.stamps.set(id, s);
    }
    return s;
  }

  private withHead(row: MemoryRow): MemoryRow {
    const head = this.data.memoryHeads?.[row.id];
    return head ? { ...row, versionId: head.versionId, contentHash: head.contentHash } : { ...row };
  }

  /** Writes the row without its internal fields; if versionId is not given the old one is kept (like Appwrite PUT) */
  private writeMemory(row: MemoryRow): void {
    const { versionId, contentHash, stamp: _stamp, ...plain } = row;
    const clean: MemoryRow = { ...plain, source: plain.source.slice(0, SOURCE_MAX) };
    const i = this.data.memories.findIndex((r) => r.id === clean.id);
    if (i >= 0) this.data.memories[i] = clean;
    else this.data.memories.push(clean);
    if (versionId !== undefined || contentHash !== undefined) {
      const heads = (this.data.memoryHeads ??= {});
      const cur = heads[clean.id];
      heads[clean.id] = { versionId: versionId !== undefined ? versionId : cur?.versionId ?? null, contentHash: contentHash !== undefined ? contentHash : cur?.contentHash ?? null };
    }
    this.stamps.set(clean.id, this.mem.now());
  }

  /**
   * Writes the whole store to disk. Calls that arrive while a write is still waiting to start share that
   * write: it serialises the data as it is when it starts, so a burst of changes costs one write, and a
   * change made after it started gets the next one. Compact JSON (no indentation) keeps large stores small;
   * older indented files are read the same way.
   * The chain does not get stuck on an error; the error only reaches the callers waiting for that write,
   * and the data stays in memory for the next write.
   */
  private flush(): Promise<void> {
    if (this.queued) return this.queued;
    const job = this.writing.catch(() => undefined).then(() => {
      this.queued = null;
      return this.writeAtomic(JSON.stringify(this.data));
    });
    this.queued = job;
    this.writing = job;
    return job;
  }

  /**
   * Temp file + fsync + rename + directory fsync: after a crash or power loss store.json is either the
   * old or the new version, never empty or half written.
   */
  private async writeAtomic(text: string): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, this.file);
    await syncDir(path.dirname(this.file));
  }

  async listMemories(): Promise<MemoryRow[]> {
    return this.data.memoryHeads ? this.data.memories.map((r) => this.withHead(r)) : [...this.data.memories];
  }
  async getMemory(id: string): Promise<MemoryRow | null> {
    const row = this.data.memories.find((r) => r.id === id);
    return row ? { ...this.withHead(row), stamp: this.stampOf(id) } : null;
  }
  async putMemory(row: MemoryRow): Promise<void> {
    this.writeMemory(row);
    await this.flush();
  }
  async deleteMemory(id: string): Promise<void> {
    this.data.memories = this.data.memories.filter((r) => r.id !== id);
    if (this.data.memoryHeads?.[id]) delete this.data.memoryHeads[id];
    this.stamps.delete(id);
    await this.flush();
  }
  async createMemory(row: MemoryRow): Promise<void> {
    if (this.data.memories.some((r) => r.id.toLowerCase() === row.id.toLowerCase())) throw new RowConflict('exists', 'memories', row.id);
    this.writeMemory(row);
    await this.flush();
  }
  async updateMemoryIf(row: MemoryRow, stamp: string): Promise<void> {
    if (!this.data.memories.some((r) => r.id === row.id)) throw new RowConflict('missing', 'memories', row.id);
    if (Date.parse(this.stampOf(row.id)) > Date.parse(stamp)) throw new RowConflict('modified', 'memories', row.id);
    this.writeMemory(row);
    await this.flush();
  }
  async deleteMemoryIf(id: string, stamp: string): Promise<boolean> {
    if (!this.data.memories.some((r) => r.id === id)) return false;
    if (Date.parse(this.stampOf(id)) > Date.parse(stamp)) throw new RowConflict('modified', 'memories', id);
    await this.deleteMemory(id);
    return true;
  }

  async listKnowledge(): Promise<KnowledgeRow[]> {
    return [...this.data.knowledge];
  }
  async getKnowledge(slug: string): Promise<KnowledgeRow | null> {
    return this.data.knowledge.find((r) => r.slug === slug) ?? null;
  }
  async putKnowledge(row: KnowledgeRow): Promise<void> {
    row = { ...row, source: row.source.slice(0, SOURCE_MAX) };
    const i = this.data.knowledge.findIndex((r) => r.slug === row.slug);
    if (i >= 0) this.data.knowledge[i] = row;
    else this.data.knowledge.push(row);
    await this.flush();
  }
  async deleteKnowledge(slug: string): Promise<void> {
    this.data.knowledge = this.data.knowledge.filter((r) => r.slug !== slug);
    await this.flush();
  }

  async listVaultRows(): Promise<VaultRow[]> {
    return [...this.data.vault];
  }
  async getVaultRow(id: string): Promise<VaultRow | null> {
    return this.data.vault.find((r) => r.id === id) ?? null;
  }
  async putVaultRow(row: VaultRow): Promise<void> {
    const i = this.data.vault.findIndex((r) => r.id === row.id);
    if (i >= 0) this.data.vault[i] = row;
    else this.data.vault.push(row);
    await this.flush();
  }
  async deleteVaultRow(id: string): Promise<void> {
    this.data.vault = this.data.vault.filter((r) => r.id !== id);
    await this.flush();
  }
  async markVaultRevealed(id: string, at: string): Promise<void> {
    const row = this.data.vault.find((r) => r.id === id);
    if (!row) return;
    row.lastRevealedAt = at;
    await this.flush();
  }

  async listSkillDefs(): Promise<SkillDef[]> {
    return [...this.data.skillDefs];
  }
  async getSkillDef(name: string): Promise<SkillDef | null> {
    return this.data.skillDefs.find((d) => d.name === name) ?? null;
  }
  async putSkillDef(def: SkillDef): Promise<void> {
    const i = this.data.skillDefs.findIndex((d) => d.name === def.name);
    if (i >= 0) this.data.skillDefs[i] = def;
    else this.data.skillDefs.push(def);
    await this.flush();
  }
  async deleteSkillDef(name: string): Promise<void> {
    this.data.skillDefs = this.data.skillDefs.filter((d) => d.name !== name);
    await this.flush();
  }

  async listSecrets(skill?: string): Promise<SecretRow[]> {
    return this.data.secrets.filter((s) => !skill || s.skill === skill);
  }
  async getSecret(skill: string, key: string): Promise<SecretRow | null> {
    return this.data.secrets.find((s) => s.skill === skill && s.key === key) ?? null;
  }
  async putSecret(skill: string, key: string, value: string): Promise<void> {
    // Same limit as the Appwrite secrets.value column, so tests catch the overflow production would hit
    if (value.length > SECRET_VALUE_MAX) throw new Error(`secrets.value exceeds ${SECRET_VALUE_MAX} characters (${skill}/${key})`);
    const row: SecretRow = { skill, key, value, updatedAt: new Date().toISOString() };
    const i = this.data.secrets.findIndex((s) => s.skill === skill && s.key === key);
    if (i >= 0) this.data.secrets[i] = row;
    else this.data.secrets.push(row);
    await this.flush();
  }
  async deleteSecret(skill: string, key: string): Promise<void> {
    this.data.secrets = this.data.secrets.filter((s) => !(s.skill === skill && s.key === key));
    await this.flush();
  }

  async getClient(clientId: string): Promise<OAuthClient | null> {
    return this.data.clients.find((c) => c.clientId === clientId) ?? null;
  }
  async putClient(client: OAuthClient): Promise<void> {
    const i = this.data.clients.findIndex((c) => c.clientId === client.clientId);
    if (i >= 0) this.data.clients[i] = client;
    else this.data.clients.push(client);
    await this.flush();
  }
  async listClients(): Promise<OAuthClient[]> {
    return [...this.data.clients];
  }
  async deleteClient(clientId: string): Promise<void> {
    this.data.clients = this.data.clients.filter((c) => c.clientId !== clientId);
    await this.flush();
  }

  async putCode(code: OAuthCode): Promise<void> {
    this.data.codes.push(code);
    await this.flush();
  }
  async takeCode(codeHash: string): Promise<OAuthCode | null> {
    const i = this.data.codes.findIndex((c) => c.codeHash === codeHash);
    if (i < 0) return null;
    const [code] = this.data.codes.splice(i, 1);
    await this.flush();
    return code ?? null;
  }

  async putToken(token: OAuthToken): Promise<void> {
    this.data.tokens.push(token);
    await this.flush();
  }
  async getToken(tokenHash: string): Promise<OAuthToken | null> {
    return this.data.tokens.find((t) => t.tokenHash === tokenHash) ?? null;
  }
  async touchToken(tokenHash: string): Promise<void> {
    const t = this.data.tokens.find((x) => x.tokenHash === tokenHash);
    if (t) {
      t.lastUsedAt = new Date().toISOString();
      await this.flush();
    }
  }
  async consumeToken(tokenHash: string): Promise<OAuthToken | null> {
    const t = this.data.tokens.find((x) => x.tokenHash === tokenHash);
    if (!t || t.revokedAt) return null;
    // No await between the check and the mark: this step cannot be interleaved within a single process
    t.revokedAt = new Date().toISOString();
    await this.flush();
    return { ...t };
  }
  async revokeToken(tokenHash: string): Promise<void> {
    const t = this.data.tokens.find((x) => x.tokenHash === tokenHash);
    if (t && !t.revokedAt) {
      t.revokedAt = new Date().toISOString();
      await this.flush();
    }
  }
  async revokeFamily(family: string): Promise<void> {
    const now = new Date().toISOString();
    for (const t of this.data.tokens) if (t.family === family && !t.revokedAt) t.revokedAt = now;
    await this.flush();
  }
  async setTokenScope(tokenHash: string, scope: string): Promise<void> {
    const t = this.data.tokens.find((x) => x.tokenHash === tokenHash);
    if (t) {
      t.scope = scope;
      await this.flush();
    }
  }
  async revokeClientTokens(clientId: string): Promise<void> {
    const now = new Date().toISOString();
    for (const t of this.data.tokens) if (t.clientId === clientId && !t.revokedAt) t.revokedAt = now;
    await this.flush();
  }
  async listTokens(): Promise<OAuthToken[]> {
    return [...this.data.tokens];
  }
  async purgeExpired(): Promise<number> {
    const now = Date.now();
    const before = this.data.tokens.length + this.data.codes.length;
    this.data.tokens = this.data.tokens.filter((t) => Date.parse(t.expiresAt) > now);
    this.data.codes = this.data.codes.filter((c) => Date.parse(c.expiresAt) > now);
    const removed = before - this.data.tokens.length - this.data.codes.length;
    if (removed) await this.flush();
    return removed;
  }

  async addAudit(entry: AuditEntry): Promise<void> {
    this.data.audit.unshift({ ...entry, id: entry.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
    if (this.data.audit.length > 2000) this.data.audit.length = 2000;
    await this.flush();
  }
  async listAudit(limit: number): Promise<AuditEntry[]> {
    return this.data.audit.slice(0, limit);
  }
}
