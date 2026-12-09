export interface User {
  id: string;
  email: string;
  name: string;
}

export interface ParamDef {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required: boolean;
  enum?: string[];
  default?: unknown;
  /** element type for an array */
  items?: 'string' | 'integer' | 'number' | 'boolean' | 'object';
}

export interface ToolInfo {
  name: string;
  fullName: string;
  title: string | null;
  description: string;
  params: Record<string, ParamDef>;
  readOnly: boolean;
  destructive: boolean;
}

export interface SecretInfo {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  secret: boolean;
  default?: string;
  multiline: boolean;
  set: boolean;
  preview: string | null;
  updatedAt: string | null;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestDef {
  method: HttpMethod;
  path: string;
  query: string[];
  body: string[];
  rawBody?: string;
  headers: Record<string, string>;
  encoding: 'json' | 'form';
}

export interface ToolManifest {
  name: string;
  title?: string;
  description: string;
  params: Record<string, ParamDef>;
  request?: RequestDef;
  readOnly: boolean;
  destructive: boolean;
  idempotent?: boolean;
  timeoutMs?: number;
}

export interface SecretDef {
  key: string;
  label: string;
  description?: string;
  required: boolean;
  secret: boolean;
  default?: string;
  multiline: boolean;
}

export interface Manifest {
  name: string;
  title: string;
  description: string;
  kind: 'script' | 'http';
  instructions: string;
  entry?: string;
  http?: { baseUrl: string; headers: Record<string, string>; query: Record<string, string> };
  configFile?: { path: string; template: unknown };
  secrets: SecretDef[];
  tools: ToolManifest[];
  links: Record<string, string>;
}

export interface SkillInfo {
  name: string;
  title: string;
  description: string;
  instructions: string;
  kind: 'script' | 'http';
  source: 'repo' | 'db';
  manifest?: Manifest;
  entry: string;
  links: Record<string, string>;
  endpoint: string;
  tools: ToolInfo[];
  secrets: SecretInfo[];
  missing: string[];
}

export interface Connection {
  clientId: string;
  name: string;
  createdAt: string;
  redirectUris: string[];
  authMethod: string;
  users: string[];
  activeAccess: number;
  activeRefresh: number;
  lastUsedAt: string | null;
  skills: string[];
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

export interface RunResult {
  ok: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  ms: number;
  truncated?: boolean;
  timedOut?: boolean;
  argv?: string[];
  error?: string;
}

export interface Info {
  publicUrl: string;
  store: string;
  mcpEndpoint: string;
  version: string;
  /** Optional parts of this install (ARNEX_DISABLED_SKILLS, ARNEX_API_EDITOR) */
  features?: { image: boolean; web: boolean; router: boolean; apiEditor: boolean };
  /** Set on a read-only demo (ARNEX_DEMO=on): the public login of that demo */
  demo?: { email: string; password: string };
}

export type FieldKind = 'text' | 'secret' | 'multiline' | 'secret_multiline' | 'url' | 'email' | 'phone' | 'date' | 'number' | 'totp';
export interface VaultFieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  required?: boolean;
  hint?: string;
}
export interface VaultType {
  key: string;
  label: string;
  description: string;
  subtitle?: string;
  fields: VaultFieldDef[];
}
export interface VaultItem {
  id: string;
  type: string;
  typeLabel: string;
  subtitle: string | null;
  title: string;
  tags: string[];
  project: string | null;
  category: string | null;
  url: string | null;
  favorite: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRevealedAt: string | null;
  trashedAt?: string | null;
  broken?: boolean;
  fields: Record<string, { value: string | null; masked: boolean; kind: string; label: string }>;
  notes: string | null;
  hasNotes: boolean;
}
export interface VaultFacets {
  projects: { name: string; count: number }[];
  categories: { name: string; count: number }[];
  types: { type: string; count: number }[];
}
export interface VaultInput {
  type: string;
  title: string;
  tags?: string[];
  project?: string | null;
  category?: string | null;
  url?: string | null;
  favorite?: boolean;
  expiresAt?: string | null;
  fields?: Record<string, string>;
  notes?: string;
}

export type KnowledgeKind = 'memory' | 'skill' | 'note';
export interface KnowledgeFile {
  path: string;
  body: string;
}
export interface KnowledgeSummary {
  slug: string;
  title: string;
  kind: KnowledgeKind;
  description: string;
  tags: string[];
  project: string | null;
  enabled: boolean;
  toInstructions: boolean;
  toFile: boolean;
  version: number;
  checksum: string;
  source: string;
  createdAt: string;
  updatedAt: string;
  bytes: number;
  fileCount: number;
}
export interface KnowledgeDoc extends Omit<KnowledgeSummary, 'bytes' | 'fileCount'> {
  body: string;
  files: KnowledgeFile[];
}
export interface KnowledgeInput {
  slug?: string;
  title: string;
  kind: KnowledgeKind;
  description?: string;
  body: string;
  files?: KnowledgeFile[];
  tags?: string[];
  project?: string | null;
  enabled?: boolean;
  toInstructions?: boolean;
  toFile?: boolean;
}
export interface KnowledgeFacets {
  kinds: { kind: KnowledgeKind; count: number }[];
  projects: { name: string; count: number }[];
  tags: { name: string; count: number }[];
}
export interface MemoryEntry {
  id: string;
  key: string;
  text: string;
  category: string;
  project: string | null;
  tags: string[];
  pinned: boolean;
  source: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface MemoryInput {
  text: string;
  key?: string;
  category?: string;
  project?: string | null;
  tags?: string[];
  pinned?: boolean;
}
/** Review queue: a destructive brain proposal that got no cross-family approval (entries wait unchanged) */
export interface MemoryReviewItem {
  id: string;
  at: string;
  mode: string;
  action: { action: string; targetKey?: string; sourceKeys?: string[]; replacementKey?: string; key?: string; text?: string; category?: string; project?: string | null; reason?: string; confidence?: number };
  proposer: { model: string; family: string };
  verdict: { model: string | null; family: string | null; approve: boolean; lossless: boolean; confidence: number; reason: string } | null;
  reason: string;
  involved: Array<{ id: string; key: string; revision: number; updatedAt?: string; hash?: string; text: string; category: string; project: string | null }>;
}
/** Result of the owner's approval: a partially applied proposal and a proposal row that could not be deleted are reported separately */
export interface MemoryReviewApplyResult { ok: boolean; partial?: boolean; message?: string; warning?: string; result: Record<string, unknown> }
export interface MemoryStats {
  total: number;
  pinned: number;
  categories: { category: string; count: number }[];
  projects: { name: string; count: number }[];
  updatedAt: string | null;
}
export interface GalaxyNode {
  id: string;
  kind: 'memory' | 'vault' | 'doc';
  key: string;
  label: string;
  text: string;
  category: string | null;
  project: string | null;
  pinned: boolean;
  passive?: boolean;
  uses: number;
  lastUsedAt: string | null;
  updatedAt: string | null;
  cluster: number;
  x: number;
  y: number;
  degree: number;
}
export interface GalaxyEdge {
  source: string;
  target: string;
  kind: 'related' | 'semantic' | 'project' | 'keyword' | 'shared' | 'vault' | 'doc';
  weight: number;
  /** Typed relation (related only): the source stands in this relation to the target */
  rel?: 'depends_on' | 'part_of' | 'cause_of' | 'related';
}
export interface GalaxyCluster {
  id: number;
  x: number;
  y: number;
  radius: number;
  size: number;
  name: string;
  summary: string | null;
  keywords: string[];
  anchor: string;
  themeId: string | null;
  updatedAt: string | null;
  conflicts: Array<{ a: string; b: string; reason: string }>;
  area: number | null;
}

export interface GalaxyArea {
  id: number;
  name: string;
  summary: string | null;
  clusters: number[];
  x: number;
  y: number;
  anchor: string;
  updatedAt: string | null;
}
export interface Galaxy {
  semantic: boolean;
  generatedAt: string;
  nodes: GalaxyNode[];
  edges: GalaxyEdge[];
  clusters: GalaxyCluster[];
  areas: GalaxyArea[];
}

export interface MemoryGraph {
  nodes: { id: string; key: string; label: string; text: string; category: string; project: string | null; pinned: boolean }[];
  edges: { source: string; target: string; kind: 'related' | 'project' }[];
}

export interface InstallPlanPreview {
  plan: {
    target: 'auto' | 'claude' | 'codex';
    generatedAt: string;
    root: string;
    files: { path: string; op: 'write' | 'delete'; slug?: string; version?: number; bytes: number }[];
    steps: string[];
    unchanged: string[];
    instructionFile: { path: string; content: string };
    manifest: { path: string; op: 'write'; content: string };
  };
  claudeMd: string;
  instructions: string;
  instructionsBytes: number;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
    credentials: 'same-origin',
  });
  // The session expired: go back to the login screen. Only the session probe (/api/me) and the login
  // endpoints are excluded; a prefix comparison also swallowed the 401s of /api/memory*. Must work even if the body is not JSON.
  if (res.status === 401 && path !== '/api/me' && !path.startsWith('/api/auth/')) {
    window.dispatchEvent(new CustomEvent('arnex:unauthorized'));
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // If the proxy/server returned an HTML error page (502, 504…), give a readable message
    if (!res.ok) throw new ApiError(res.status, `The server did not respond (HTTP ${res.status}). Try again in a moment.`);
    throw new ApiError(res.status, 'Unexpected response from the server');
  }
  if (!res.ok) {
    const issues = Array.isArray(body.issues) ? `: ${(body.issues as string[]).join(' · ')}` : '';
    throw new ApiError(res.status, String(body.message ?? body.error_description ?? body.error ?? `HTTP ${res.status}`) + issues);
  }
  return body as T;
}

/** Appends the query string; URLSearchParams.size is missing before Safari 17, toString() works everywhere */
const withQuery = (path: string, qs: URLSearchParams): string => {
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
};

export const api = {
  info: () => req<Info>('/api/info'),
  me: () => req<{ user: User }>('/api/me'),
  login: (email: string, password: string) => req<{ user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => req<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  skills: () => req<{ skills: SkillInfo[] }>('/api/skills'),
  saveSecrets: (skill: string, values: Record<string, string>) =>
    req<{ ok: true; changed: string[] }>(`/api/skills/${skill}/secrets`, { method: 'PUT', body: JSON.stringify({ values }) }),
  runTool: (skill: string, tool: string, input: Record<string, unknown>) =>
    req<RunResult>(`/api/skills/${skill}/tools/${tool}/run`, { method: 'POST', body: JSON.stringify({ input }) }),
  validateManifest: (manifest: unknown) => req<{ ok: boolean; issues: string[]; tools?: number }>('/api/skills/validate', { method: 'POST', body: JSON.stringify({ manifest }) }),
  importOpenApi: (input: { url?: string; spec?: unknown; name: string; title?: string; baseUrl?: string; pathPrefix?: string; maxTools?: number }) =>
    req<{ manifest: Manifest; skipped: string[] }>('/api/skills/import-openapi', { method: 'POST', body: JSON.stringify(input) }),
  createSkill: (manifest: Manifest) => req<{ ok: true; name: string }>('/api/skills', { method: 'POST', body: JSON.stringify({ manifest }) }),
  updateSkill: (name: string, manifest: Manifest) => req<{ ok: true }>(`/api/skills/${name}`, { method: 'PUT', body: JSON.stringify({ manifest }) }),
  deleteSkill: (name: string) => req<{ ok: true }>(`/api/skills/${name}`, { method: 'DELETE' }),
  vaultTypes: () => req<{ types: VaultType[] }>('/api/vault/types'),
  vaultFacets: () => req<VaultFacets>('/api/vault/facets'),
  vaultTrash: () => req<{ items: VaultItem[] }>('/api/vault?trashed=1'),
  vaultRestore: (id: string) => req<{ item: VaultItem }>(`/api/vault/${id}/restore`, { method: 'POST' }),
  vaultPurge: (id: string) => req<{ ok: true }>(`/api/vault/${id}/purge`, { method: 'DELETE' }),
  knowledgeTrash: () => req<{ docs: Array<KnowledgeSummary & { trashedAt: string }> }>('/api/knowledge/trash'),
  knowledgeRestore: (slug: string) => req<{ doc: KnowledgeSummary }>(`/api/knowledge/${slug}/restore`, { method: 'POST' }),
  knowledgePurge: (slug: string) => req<{ ok: true }>(`/api/knowledge/${slug}/purge`, { method: 'DELETE' }),
  vaultList: (p: { q?: string; type?: string; tag?: string; favorite?: boolean; project?: string; category?: string } = {}) => {
    const qs = new URLSearchParams();
    if (p.q) qs.set('q', p.q);
    if (p.type) qs.set('type', p.type);
    if (p.tag) qs.set('tag', p.tag);
    if (p.favorite) qs.set('favorite', '1');
    if (p.project) qs.set('project', p.project);
    if (p.category) qs.set('category', p.category);
    return req<{ items: VaultItem[] }>(withQuery('/api/vault', qs));
  },
  vaultReveal: (id: string) => req<{ item: VaultItem }>(`/api/vault/${id}/reveal`, { method: 'POST' }),
  vaultCreate: (input: VaultInput) => req<{ item: VaultItem }>('/api/vault', { method: 'POST', body: JSON.stringify(input) }),
  vaultUpdate: (id: string, patch: Partial<VaultInput>) => req<{ item: VaultItem }>(`/api/vault/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  vaultDelete: (id: string) => req<{ ok: true }>(`/api/vault/${id}`, { method: 'DELETE' }),
  knowledgeKinds: () => req<{ kinds: { key: KnowledgeKind; label: string; description: string }[] }>('/api/knowledge/kinds'),
  knowledgeFacets: () => req<KnowledgeFacets>('/api/knowledge/facets'),
  knowledgeList: (p: { q?: string; kind?: string; project?: string; tag?: string } = {}) => {
    const qs = new URLSearchParams();
    if (p.q) qs.set('q', p.q);
    if (p.kind) qs.set('kind', p.kind);
    if (p.project) qs.set('project', p.project);
    if (p.tag) qs.set('tag', p.tag);
    return req<{ docs: KnowledgeSummary[] }>(withQuery('/api/knowledge', qs));
  },
  knowledgeGet: (slug: string) => req<{ doc: KnowledgeDoc }>(`/api/knowledge/${slug}`),
  knowledgeCreate: (input: KnowledgeInput) => req<{ doc: KnowledgeDoc }>('/api/knowledge', { method: 'POST', body: JSON.stringify(input) }),
  knowledgeUpdate: (slug: string, patch: Partial<KnowledgeInput>) => req<{ doc: KnowledgeDoc }>(`/api/knowledge/${slug}`, { method: 'PUT', body: JSON.stringify(patch) }),
  knowledgeDelete: (slug: string) => req<{ ok: true }>(`/api/knowledge/${slug}`, { method: 'DELETE' }),
  knowledgeInstallPlan: (client: 'auto' | 'claude' | 'codex' = 'auto') => req<InstallPlanPreview>(`/api/knowledge/install-plan?client=${client}`),
  /** Document from a file: PDF, DOCX, HTML, MD, TXT (at most 10 MB); the server converts it to Markdown */
  knowledgeImport: (input: { filename: string; data: string; title?: string; project?: string | null }) =>
    req<{ doc: { slug: string; title: string }; format: string; pages: number | null; redacted: number; warnings: string[] }>('/api/knowledge/import', { method: 'POST', body: JSON.stringify(input) }),
  knowledgeSeed: (force = false) => req<{ imported: string[]; updated: string[]; skipped: string[] }>('/api/knowledge/seed', { method: 'POST', body: JSON.stringify({ force }) }),
  /** Claude/ChatGPT chat export (conversations.json or zip, at most 50 MB): spread over the queue and processed */
  memoryImportChats: (input: { filename: string; data: string }) =>
    req<{ source: 'claude' | 'chatgpt'; conversations: number; queuedConversations: number; queuedChunks: number; skippedDuplicate: number; skippedShort: number; skippedCap: number; lastAt: string | null; monthlyUsed: number; monthlyMax: number }>('/api/memory/import-chats', { method: 'POST', body: JSON.stringify(input) }),
  memoryCategories: () => req<{ categories: { key: string; label: string; description: string }[] }>('/api/memory/categories'),
  memoryStats: () => req<MemoryStats>('/api/memory/stats'),
  memoryGraph: () => req<MemoryGraph>('/api/memory/graph'),
  memoryGalaxy: () => req<Galaxy>('/api/memory/galaxy'),
  memoryEvalRun: () => req<{ valid: number; recall5: number; inContext: number; mrr: number }>('/api/memory/ai/eval/run', { method: 'POST' }),
  memoryEvalAdd: (question: string, keys: string[]) => req<{ added: unknown[] }>('/api/memory/ai/eval/cases', { method: 'POST', body: JSON.stringify({ question, keys }) }),
  memoryEvalRemove: (id: string) => req<{ ok: boolean }>(`/api/memory/ai/eval/cases/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  memoryBench: () => req<{ started: boolean }>('/api/memory/ai/models/bench', { method: 'POST', body: JSON.stringify({ apply: true }) }),
  memoryReflect: () => req<{ ok: boolean; digest: string; saved: string[]; note?: string }>('/api/memory/ai/reflect', { method: 'POST' }),
  memoryReviews: () => req<{ items: MemoryReviewItem[] }>('/api/memory/ai/reviews'),
  memoryReviewApply: (id: string) => req<MemoryReviewApplyResult>(`/api/memory/ai/reviews/${encodeURIComponent(id)}/apply`, { method: 'POST' }),
  memoryReviewDiscard: (id: string) => req<{ ok: boolean; warning?: string }>(`/api/memory/ai/reviews/${encodeURIComponent(id)}/discard`, { method: 'POST' }),
  memorySummarize: (anchor: string) => req<{ name: string; summary: string; links: number }>('/api/memory/galaxy/summarize', { method: 'POST', body: JSON.stringify({ anchor }) }),
  memoryInstructions: () => req<{ text: string; bytes: number }>('/api/memory/instructions'),
  memoryList: (p: { archived?: string; passive?: string; q?: string; category?: string; project?: string; tag?: string } = {}) => {
    const qs = new URLSearchParams();
    if (p.q) qs.set('q', p.q);
    if (p.category) qs.set('category', p.category);
    if (p.project) qs.set('project', p.project);
    if (p.tag) qs.set('tag', p.tag);
    if (p.archived) qs.set('archived', p.archived);
    if (p.passive) qs.set('passive', p.passive);
    return req<{ entries: MemoryEntry[] }>(withQuery('/api/memory', qs));
  },
  memorySave: (input: MemoryInput) => req<{ entry: MemoryEntry; created: boolean; replaced: string | null }>('/api/memory', { method: 'POST', body: JSON.stringify(input) }),
  memoryUpdate: (id: string, patch: Partial<MemoryInput>) => req<{ entry: MemoryEntry }>(`/api/memory/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  memoryDelete: (id: string) => req<{ ok: true; key: string }>(`/api/memory/${id}`, { method: 'DELETE' }),
  connections: () => req<{ connections: Connection[] }>('/api/connections'),
  revokeConnection: (clientId: string) => req<{ ok: true }>(`/api/connections/${clientId}`, { method: 'DELETE' }),
  /** Adds skills to the scope of a connection (the client sees the new skill without reconnecting) */
  addConnectionSkills: (clientId: string, add: string[]) => req<{ ok: true; tokens: number }>(`/api/connections/${encodeURIComponent(clientId)}/skills`, { method: 'POST', body: JSON.stringify({ add }) }),
  audit: (limit = 50) => req<{ entries: AuditEntry[] }>(`/api/audit?limit=${limit}`),
};

export const fmtDay = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleDateString('en-US', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');

export const fmtDate = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  return `${fmtDay(iso)} ${new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
};

export const fmtAgo = (iso: string | null | undefined): string => {
  if (!iso) return 'never';
  const diff = Date.now() - Date.parse(iso);
  const m = Math.round(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
