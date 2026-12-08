import type { RowStore } from './rows.js';

export interface SecretRow {
  skill: string;
  key: string;
  /** encrypted (crypto.encrypt output) */
  value: string;
  updatedAt: string;
}

export interface OAuthClient {
  clientId: string;
  clientSecretHash: string | null;
  name: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  grantTypes: string[];
  createdAt: string;
  /** raw metadata from the DCR request (client_uri, logo_uri, software_id ...) */
  metadata: Record<string, unknown>;
}

export interface OAuthCode {
  codeHash: string;
  clientId: string;
  userId: string;
  userEmail: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string | null;
  expiresAt: string;
}

export interface OAuthToken {
  tokenHash: string;
  kind: 'access' | 'refresh';
  clientId: string;
  userId: string;
  userEmail: string;
  scope: string;
  resource: string | null;
  /** access+refresh chain derived from the same authorization */
  family: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface AuditEntry {
  id?: string;
  ts: string;
  skill: string;
  tool: string;
  clientId: string;
  userId: string;
  ok: boolean;
  ms: number;
  argsPreview: string;
  resultPreview: string;
}

export interface SkillDef {
  name: string;
  /** JSON validated with manifestSchema */
  manifest: unknown;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VaultRow {
  id: string;
  type: string;
  title: string;
  /** JSON string[] */
  tags: string;
  /** project name (plaintext, searchable) */
  project: string | null;
  /** category (plaintext, searchable) */
  category: string | null;
  url: string | null;
  favorite: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRevealedAt: string | null;
  /** encrypted JSON: {fields, notes} */
  secret: string;
}

/**
 * Persistent memory entry: a single fact collected automatically from conversations.
 * Separate from documents (KnowledgeRow): documents hold rules, these hold facts.
 * `key` is the dedup key: when the same topic comes up again it updates the row instead of adding a new one.
 */
export interface MemoryRow {
  id: string;
  /** dedup key; kebab-case topic */
  key: string;
  /** one-sentence fact */
  text: string;
  category: string;
  project: string | null;
  /** JSON string[] */
  tags: string;
  /** always included in the instructions of every session */
  pinned: boolean;
  /** mcp | panel | seed */
  source: string;
  /** how many times it was confirmed/overwritten */
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Storage v3 (internal): the fact_versions row the head points to */
  versionId?: string | null;
  /** Storage v3 (internal): digest of the head content (same formula as snapshotHash) */
  contentHash?: string | null;
  /** Read-only: the row's `$updatedAt` value (for CAS); not a column, never written */
  stamp?: string;
}

export type KnowledgeKind = 'memory' | 'skill' | 'note';

/** Knowledge document: memory (short, every session), skill (long, on demand), note (project information) */
export interface KnowledgeRow {
  /** identity; kebab-case */
  slug: string;
  title: string;
  kind: KnowledgeKind;
  /** prompt/source description and the SKILL.md description field */
  description: string;
  /** markdown body */
  body: string;
  /** JSON [{path, body}] — extra files shipped next to SKILL.md (such as references/*.md) */
  files: string;
  /** JSON string[] */
  tags: string;
  project: string | null;
  enabled: boolean;
  /** compiled into the MCP initialize → instructions field (meaningful for memory only) */
  toInstructions: boolean;
  /** included as a file in the Claude Code install plan */
  toFile: boolean;
  /** increments whenever the body/files change */
  version: number;
  /** sha256(body + files) */
  checksum: string;
  /** panel | mcp | seed */
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface Store {
  init(): Promise<void>;

  /** Storage v3 tables (episodes, fact_versions, aliases, edges, summaries, jobs, model_ledger) */
  readonly rows: RowStore;

  listMemories(): Promise<MemoryRow[]>;
  getMemory(id: string): Promise<MemoryRow | null>;
  putMemory(row: MemoryRow): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  /** Create only (POST); RowConflict('exists') if the id exists */
  createMemory(row: MemoryRow): Promise<void>;
  /** Conditional update: RowConflict('modified') if the row changed after `stamp`, RowConflict('missing') if it does not exist */
  updateMemoryIf(row: MemoryRow, stamp: string): Promise<void>;
  /** Conditional delete: false if the row does not exist; RowConflict('modified') if it changed after `stamp` */
  deleteMemoryIf(id: string, stamp: string): Promise<boolean>;

  listKnowledge(): Promise<KnowledgeRow[]>;
  getKnowledge(slug: string): Promise<KnowledgeRow | null>;
  putKnowledge(row: KnowledgeRow): Promise<void>;
  deleteKnowledge(slug: string): Promise<void>;

  listVaultRows(): Promise<VaultRow[]>;
  getVaultRow(id: string): Promise<VaultRow | null>;
  putVaultRow(row: VaultRow): Promise<void>;
  deleteVaultRow(id: string): Promise<void>;
  /** Updates only lastRevealedAt (does not rewrite the encrypted body) */
  markVaultRevealed(id: string, at: string): Promise<void>;

  listSkillDefs(): Promise<SkillDef[]>;
  getSkillDef(name: string): Promise<SkillDef | null>;
  putSkillDef(def: SkillDef): Promise<void>;
  deleteSkillDef(name: string): Promise<void>;

  listSecrets(skill?: string): Promise<SecretRow[]>;
  getSecret(skill: string, key: string): Promise<SecretRow | null>;
  putSecret(skill: string, key: string, value: string): Promise<void>;
  deleteSecret(skill: string, key: string): Promise<void>;

  getClient(clientId: string): Promise<OAuthClient | null>;
  putClient(client: OAuthClient): Promise<void>;
  listClients(): Promise<OAuthClient[]>;
  deleteClient(clientId: string): Promise<void>;

  putCode(code: OAuthCode): Promise<void>;
  /** Returns and deletes the code (single use) */
  takeCode(codeHash: string): Promise<OAuthCode | null>;

  putToken(token: OAuthToken): Promise<void>;
  getToken(tokenHash: string): Promise<OAuthToken | null>;
  touchToken(tokenHash: string): Promise<void>;
  /**
   * Consumes an active (non-revoked) token exactly once: of concurrent calls only one
   * gets the row, the others get null. The row is not deleted; it stays revoked (reuse detection).
   */
  consumeToken(tokenHash: string): Promise<OAuthToken | null>;
  revokeToken(tokenHash: string): Promise<void>;
  revokeFamily(family: string): Promise<void>;
  revokeClientTokens(clientId: string): Promise<void>;
  /** Changes the scope of an active token (panel: adding a new skill to a connection) */
  setTokenScope(tokenHash: string, scope: string): Promise<void>;
  listTokens(): Promise<OAuthToken[]>;
  purgeExpired(): Promise<number>;

  addAudit(entry: AuditEntry): Promise<void>;
  listAudit(limit: number): Promise<AuditEntry[]>;
}
