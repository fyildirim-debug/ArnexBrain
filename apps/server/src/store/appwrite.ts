import { rowId } from '../crypto.js';
import { AppwriteError, AppwriteRest, Q, type AppwriteRow } from '../appwrite/rest.js';
import { AppwriteRowStore } from './appwrite-rows.js';
import { RowConflict, type RowStore } from './rows.js';
import type { EnsureOptions } from './schema-ensure.js';
import type { AuditEntry, KnowledgeRow, MemoryRow, OAuthClient, OAuthCode, OAuthToken, SecretRow, SkillDef, Store, VaultRow } from './types.js';

/** Table names — must match scripts/setup-appwrite.ts */
export const TABLES = {
  secrets: 'secrets',
  clients: 'oauth_clients',
  codes: 'oauth_codes',
  tokens: 'oauth_tokens',
  audit: 'audit',
  skillDefs: 'skill_defs',
  vault: 'vault_items',
  knowledge: 'knowledge_docs',
  memories: 'memories',
} as const;

type Row<T> = AppwriteRow & T;

/** the memories.source and knowledge_docs.source columns are 16 characters */
const SOURCE_MAX = 16;
const clampSource = (source: string) => String(source ?? '').slice(0, SOURCE_MAX);
/** the oauth_clients.metadata column is 4096 characters; truncated JSON would make the row unreadable */
const METADATA_MAX = 4000;

function parseJson<T>(raw: unknown, fallback: T): T {
  try {
    return JSON.parse(String(raw ?? '')) as T;
  } catch {
    return fallback;
  }
}

const strip = <T>(row: AppwriteRow): T => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (!k.startsWith('$')) out[k] = v;
  return out as unknown as T;
};

/**
 * Store on top of Appwrite TablesDB. Secret values arrive here encrypted only;
 * tokens and codes are kept only as hashes.
 */
export class AppwriteStore implements Store {
  readonly rows: RowStore;

  constructor(private readonly api = new AppwriteRest(), ensureOpts: EnsureOptions = {}) {
    this.rows = new AppwriteRowStore(api, ensureOpts);
  }

  async init(): Promise<void> {
    // Connection + schema check: give a clear error if a table is missing
    for (const t of Object.values(TABLES)) {
      await this.api.listRows(t, [Q.limit(1)]).catch((err: Error) => {
        throw new Error(`Appwrite table '${t}' is not accessible (${err.message}). Did you run "pnpm setup:appwrite"?`);
      });
    }
  }

  // ---- persistent memory ----
  private static memoryFromRow(r: AppwriteRow): MemoryRow {
    const d = strip<Record<string, unknown>>(r);
    return {
      id: String(d.id ?? r.$id),
      key: String(d.key ?? ''),
      text: String(d.text ?? ''),
      category: String(d.category ?? 'fact'),
      project: (d.project as string | null) ?? null,
      tags: String(d.tags ?? '[]'),
      pinned: d.pinned === true,
      source: String(d.source ?? 'mcp'),
      revision: Number(d.revision ?? 1),
      createdAt: String(d.createdAt ?? r.$createdAt),
      updatedAt: String(d.updatedAt ?? r.$updatedAt),
      // v3 columns only when the table has them (the row lacks them before the schema is set up)
      ...(d.versionId !== undefined ? { versionId: (d.versionId as string | null) ?? null } : {}),
      ...(d.contentHash !== undefined ? { contentHash: (d.contentHash as string | null) ?? null } : {}),
    };
  }
  /**
   * Columns to write: `stamp` is not a column and is not sent. versionId/contentHash are sent only
   * when defined, so Appwrite does not report an "unknown column" in the window before schema v3 is set up.
   * An optional column that is not sent in a PUT keeps its old value.
   */
  private static memoryData(row: MemoryRow): Record<string, unknown> {
    const { stamp: _stamp, versionId, contentHash, ...plain } = row;
    return { ...plain, source: clampSource(row.source), ...(versionId !== undefined ? { versionId } : {}), ...(contentHash !== undefined ? { contentHash } : {}) };
  }
  async listMemories(): Promise<MemoryRow[]> {
    const rows = await this.api.allRows(TABLES.memories, [Q.orderDesc('updatedAt')]);
    return rows.map(AppwriteStore.memoryFromRow);
  }
  async getMemory(id: string): Promise<MemoryRow | null> {
    const r = await this.api.getRow(TABLES.memories, id);
    return r ? { ...AppwriteStore.memoryFromRow(r), stamp: r.$updatedAt } : null;
  }
  async putMemory(row: MemoryRow): Promise<void> {
    await this.api.upsertRow(TABLES.memories, row.id, AppwriteStore.memoryData(row));
  }
  async deleteMemory(id: string): Promise<void> {
    await this.api.deleteRow(TABLES.memories, id);
  }
  async createMemory(row: MemoryRow): Promise<void> {
    try {
      await this.api.createRow(TABLES.memories, row.id, AppwriteStore.memoryData(row));
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 409) throw new RowConflict('exists', TABLES.memories, row.id);
      throw err;
    }
  }
  async updateMemoryIf(row: MemoryRow, stamp: string): Promise<void> {
    try {
      await this.api.updateRow(TABLES.memories, row.id, AppwriteStore.memoryData(row), { ifUnmodifiedSince: stamp });
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 409) throw new RowConflict('modified', TABLES.memories, row.id);
      if (err instanceof AppwriteError && err.status === 404) throw new RowConflict('missing', TABLES.memories, row.id);
      throw err;
    }
  }
  async deleteMemoryIf(id: string, stamp: string): Promise<boolean> {
    try {
      return await this.api.deleteRow(TABLES.memories, id, { ifUnmodifiedSince: stamp });
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 409) throw new RowConflict('modified', TABLES.memories, id);
      throw err;
    }
  }

  // ---- knowledge documents ----
  private static knowledgeFromRow(r: AppwriteRow): KnowledgeRow {
    const d = strip<Record<string, unknown>>(r);
    return {
      slug: String(d.slug ?? r.$id),
      title: String(d.title ?? ''),
      kind: (d.kind as KnowledgeRow['kind']) ?? 'note',
      description: String(d.description ?? ''),
      body: String(d.body ?? ''),
      files: String(d.files ?? '[]'),
      tags: String(d.tags ?? '[]'),
      project: (d.project as string | null) ?? null,
      enabled: d.enabled !== false,
      toInstructions: d.toInstructions === true,
      toFile: d.toFile === true,
      version: Number(d.version ?? 1),
      checksum: String(d.checksum ?? ''),
      source: String(d.source ?? 'panel'),
      createdAt: String(d.createdAt ?? r.$createdAt),
      updatedAt: String(d.updatedAt ?? r.$updatedAt),
    };
  }
  async listKnowledge(): Promise<KnowledgeRow[]> {
    const rows = await this.api.allRows(TABLES.knowledge, [Q.orderAsc('title')]);
    return rows.map(AppwriteStore.knowledgeFromRow);
  }
  async getKnowledge(slug: string): Promise<KnowledgeRow | null> {
    const r = await this.api.getRow(TABLES.knowledge, slug);
    return r ? AppwriteStore.knowledgeFromRow(r) : null;
  }
  async putKnowledge(row: KnowledgeRow): Promise<void> {
    await this.api.upsertRow(TABLES.knowledge, row.slug, { ...row, source: clampSource(row.source) });
  }
  async deleteKnowledge(slug: string): Promise<void> {
    await this.api.deleteRow(TABLES.knowledge, slug);
  }

  // ---- vault ----
  private static vaultFromRow(r: AppwriteRow): VaultRow {
    const d = strip<Record<string, unknown>>(r);
    return {
      id: String(d.id ?? r.$id),
      type: String(d.type),
      title: String(d.title ?? ''),
      tags: String(d.tags ?? '[]'),
      project: (d.project as string | null) ?? null,
      category: (d.category as string | null) ?? null,
      url: (d.url as string | null) ?? null,
      favorite: d.favorite === true,
      expiresAt: (d.expiresAt as string | null) ?? null,
      createdAt: String(d.createdAt ?? r.$createdAt),
      updatedAt: String(d.updatedAt ?? r.$updatedAt),
      lastRevealedAt: (d.lastRevealedAt as string | null) ?? null,
      secret: String(d.secret ?? ''),
    };
  }
  async listVaultRows(): Promise<VaultRow[]> {
    const rows = await this.api.allRows(TABLES.vault, [Q.orderDesc('updatedAt')]);
    return rows.map(AppwriteStore.vaultFromRow);
  }
  async getVaultRow(id: string): Promise<VaultRow | null> {
    const r = await this.api.getRow(TABLES.vault, id);
    return r ? AppwriteStore.vaultFromRow(r) : null;
  }
  async putVaultRow(row: VaultRow): Promise<void> {
    await this.api.upsertRow(TABLES.vault, row.id, { ...row });
  }
  async deleteVaultRow(id: string): Promise<void> {
    await this.api.deleteRow(TABLES.vault, id);
  }
  async markVaultRevealed(id: string, at: string): Promise<void> {
    // Timestamp only: does not touch the encrypted body and does not overwrite a concurrent edit
    await this.api.updateRow(TABLES.vault, id, { lastRevealedAt: at });
  }

  // ---- skill definitions (http skills added from the panel) ----
  private static skillDefFromRow(r: AppwriteRow): SkillDef {
    const d = strip<Record<string, unknown>>(r);
    return {
      name: String(d.name),
      manifest: JSON.parse(String(d.manifest ?? '{}')) as unknown,
      enabled: d.enabled !== false,
      createdAt: String(d.createdAt ?? r.$createdAt),
      updatedAt: String(d.updatedAt ?? r.$updatedAt),
    };
  }
  async listSkillDefs(): Promise<SkillDef[]> {
    const rows = await this.api.allRows(TABLES.skillDefs, [Q.orderAsc('name')]);
    return rows.map(AppwriteStore.skillDefFromRow);
  }
  async getSkillDef(name: string): Promise<SkillDef | null> {
    const r = await this.api.getRow(TABLES.skillDefs, name);
    return r ? AppwriteStore.skillDefFromRow(r) : null;
  }
  async putSkillDef(def: SkillDef): Promise<void> {
    await this.api.upsertRow(TABLES.skillDefs, def.name, {
      name: def.name,
      manifest: JSON.stringify(def.manifest),
      enabled: def.enabled,
      createdAt: def.createdAt,
      updatedAt: def.updatedAt,
    });
  }
  async deleteSkillDef(name: string): Promise<void> {
    await this.api.deleteRow(TABLES.skillDefs, name);
  }

  // ---- secrets ----
  async listSecrets(skill?: string): Promise<SecretRow[]> {
    const rows = await this.api.allRows<Row<SecretRow>>(TABLES.secrets, skill ? [Q.equal('skill', skill)] : []);
    return rows.map((r) => strip<SecretRow>(r));
  }
  async getSecret(skill: string, key: string): Promise<SecretRow | null> {
    const r = await this.api.getRow(TABLES.secrets, rowId('secret', skill, key));
    return r ? strip<SecretRow>(r) : null;
  }
  async putSecret(skill: string, key: string, value: string): Promise<void> {
    await this.api.upsertRow(TABLES.secrets, rowId('secret', skill, key), {
      skill,
      key,
      value,
      updatedAt: new Date().toISOString(),
    });
  }
  async deleteSecret(skill: string, key: string): Promise<void> {
    await this.api.deleteRow(TABLES.secrets, rowId('secret', skill, key));
  }

  // ---- clients ----
  private static clientFromRow(r: AppwriteRow): OAuthClient {
    const d = strip<Record<string, unknown>>(r);
    return {
      clientId: String(d.clientId),
      clientSecretHash: (d.clientSecretHash as string | null) ?? null,
      name: String(d.name ?? ''),
      redirectUris: parseJson<string[]>(d.redirectUris ?? '[]', []),
      tokenEndpointAuthMethod: d.tokenEndpointAuthMethod as OAuthClient['tokenEndpointAuthMethod'],
      grantTypes: parseJson<string[]>(d.grantTypes ?? '[]', ['authorization_code', 'refresh_token']),
      createdAt: String(d.createdAt),
      metadata: parseJson<Record<string, unknown>>(d.metadata ?? '{}', {}),
    };
  }
  async getClient(clientId: string): Promise<OAuthClient | null> {
    const r = await this.api.getRow(TABLES.clients, clientId);
    return r ? AppwriteStore.clientFromRow(r) : null;
  }
  async putClient(c: OAuthClient): Promise<void> {
    await this.api.upsertRow(TABLES.clients, c.clientId, {
      clientId: c.clientId,
      clientSecretHash: c.clientSecretHash,
      name: c.name,
      redirectUris: JSON.stringify(c.redirectUris),
      tokenEndpointAuthMethod: c.tokenEndpointAuthMethod,
      grantTypes: JSON.stringify(c.grantTypes),
      createdAt: c.createdAt,
      metadata: (() => {
        const json = JSON.stringify(c.metadata ?? {});
        return json.length <= METADATA_MAX ? json : '{}';
      })(),
    });
  }
  async listClients(): Promise<OAuthClient[]> {
    const rows = await this.api.allRows(TABLES.clients, [Q.orderDesc('$createdAt')]);
    return rows.map(AppwriteStore.clientFromRow);
  }
  async deleteClient(clientId: string): Promise<void> {
    await this.api.deleteRow(TABLES.clients, clientId);
  }

  // ---- codes ----
  async putCode(c: OAuthCode): Promise<void> {
    await this.api.createRow(TABLES.codes, c.codeHash.slice(0, 36), { ...c });
  }
  async takeCode(codeHash: string): Promise<OAuthCode | null> {
    const id = codeHash.slice(0, 36);
    const r = await this.api.getRow(TABLES.codes, id);
    if (!r) return null;
    // Two concurrent exchanges: only the one whose delete succeeds can use the code
    if (!(await this.api.deleteRow(TABLES.codes, id))) return null;
    return strip<OAuthCode>(r);
  }

  // ---- tokens ----
  async putToken(t: OAuthToken): Promise<void> {
    await this.api.createRow(TABLES.tokens, t.tokenHash.slice(0, 36), { ...t });
  }
  async getToken(tokenHash: string): Promise<OAuthToken | null> {
    const r = await this.api.getRow(TABLES.tokens, tokenHash.slice(0, 36));
    return r ? strip<OAuthToken>(r) : null;
  }
  async touchToken(tokenHash: string): Promise<void> {
    await this.api.updateRow(TABLES.tokens, tokenHash.slice(0, 36), { lastUsedAt: new Date().toISOString() }).catch(() => undefined);
  }
  async consumeToken(tokenHash: string): Promise<OAuthToken | null> {
    const id = tokenHash.slice(0, 36);
    const r = await this.api.getRow(TABLES.tokens, id);
    if (!r || r.revokedAt) return null;
    const t = strip<OAuthToken>(r);
    const now = new Date().toISOString();
    // Write a "consumed" marker row with a deterministic id: a second createRow with the same id returns
    // 409, so only one request wins (the counterpart of the delete in takeCode). Appwrite 1.9 also has
    // conditional update with X-Appwrite-Timestamp; the marker row stays for compatibility with older versions.
    // The marker row counts as revoked and purgeExpired deletes it once it expires.
    try {
      await this.api.createRow(TABLES.tokens, rowId('consumed', tokenHash), { ...t, tokenHash: `used:${tokenHash}`, revokedAt: now, lastUsedAt: null });
    } catch (err) {
      if (err instanceof AppwriteError && err.status === 409) return null;
      throw err;
    }
    // The original row stays revoked: a later reuse causes the whole chain to be revoked
    await this.api.updateRow(TABLES.tokens, id, { revokedAt: now });
    return { ...t, revokedAt: now };
  }
  async revokeToken(tokenHash: string): Promise<void> {
    try {
      await this.api.updateRow(TABLES.tokens, tokenHash.slice(0, 36), { revokedAt: new Date().toISOString() });
    } catch (err) {
      // Revoking a token that does not exist is not an error; other errors (network, permissions) are not swallowed
      if (err instanceof AppwriteError && err.status === 404) return;
      throw err;
    }
  }
  private async revokeWhere(queries: ReturnType<typeof Q.equal>[]): Promise<void> {
    const rows = await this.api.allRows(TABLES.tokens, [...queries, Q.isNull('revokedAt')]);
    const now = new Date().toISOString();
    await Promise.all(rows.map((r) => this.api.updateRow(TABLES.tokens, r.$id, { revokedAt: now })));
  }
  async revokeFamily(family: string): Promise<void> {
    await this.revokeWhere([Q.equal('family', family)]);
  }
  async revokeClientTokens(clientId: string): Promise<void> {
    await this.revokeWhere([Q.equal('clientId', clientId)]);
  }
  async setTokenScope(tokenHash: string, scope: string): Promise<void> {
    await this.api.updateRow(TABLES.tokens, tokenHash.slice(0, 36), { scope });
  }
  async listTokens(): Promise<OAuthToken[]> {
    const rows = await this.api.allRows(TABLES.tokens, [Q.orderDesc('$createdAt')]);
    return rows.map((r) => strip<OAuthToken>(r));
  }
  async purgeExpired(): Promise<number> {
    const now = new Date().toISOString();
    let n = 0;
    for (const t of [TABLES.tokens, TABLES.codes]) {
      const rows = await this.api.allRows(t, [Q.lessThan('expiresAt', now)]);
      await Promise.all(rows.map((r) => this.api.deleteRow(t, r.$id)));
      n += rows.length;
    }
    return n;
  }

  // ---- audit ----
  async addAudit(e: AuditEntry): Promise<void> {
    const { id: _ignored, ...data } = e;
    await this.api.createRow(TABLES.audit, 'unique()', data);
  }
  /** An Appwrite page holds at most 100 rows: it pages with a cursor up to the requested count (the backup asks for 2,000 rows) */
  async listAudit(limit: number): Promise<AuditEntry[]> {
    const out: AuditEntry[] = [];
    let cursor: string | undefined;
    while (out.length < limit) {
      const size = Math.min(limit - out.length, 100);
      const page = await this.api.listRows(TABLES.audit, [Q.orderDesc('ts'), Q.limit(size), ...(cursor ? [Q.cursorAfter(cursor)] : [])], { total: false });
      out.push(...page.rows.map((r) => ({ ...strip<AuditEntry>(r), id: r.$id })));
      if (page.rows.length < size) break;
      cursor = page.rows[page.rows.length - 1]!.$id;
    }
    return out;
  }
}
