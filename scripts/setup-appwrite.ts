import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3_TABLES } from '../apps/server/src/store/schema.js';
import { ensureSchemaVia, schemaLine } from '../apps/server/src/store/schema-ensure.js';

/**
 * Sets up the Appwrite schema (idempotent): database + 9 base tables + columns + indexes, then the
 * storage v3 tables (episodes, fact_versions, aliases, edges, summaries, jobs, model_ledger) and
 * memories.versionId/contentHash. The v3 definitions come from `store/schema.ts`, the same file the
 * server uses at startup; only missing parts are added, no column is changed or deleted.
 *
 *   APPWRITE_ENDPOINT=https://appwrite.example.com/v1 \
 *   APPWRITE_PROJECT=arnexbrain \
 *   APPWRITE_API_KEY=... \
 *   pnpm setup:appwrite
 *
 * Required API key scopes: databases.read/write, tables.read/write, columns.read/write,
 * indexes.read/write, rows.read/write, sessions.write, users.read
 */
const endpoint = (process.env.APPWRITE_ENDPOINT ?? 'https://appwrite.example.com/v1').replace(/\/+$/, '');
const project = process.env.APPWRITE_PROJECT ?? 'arnexbrain';
const apiKey = process.env.APPWRITE_API_KEY ?? '';
const databaseId = process.env.APPWRITE_DATABASE ?? 'arnexbrain';

if (!apiKey) {
  console.error('APPWRITE_API_KEY is required');
  process.exit(1);
}

type Col =
  | { key: string; type: 'string'; size: number; required?: boolean }
  | { key: string; type: 'datetime' | 'boolean' | 'integer'; required?: boolean };

interface Table {
  id: string;
  name: string;
  columns: Col[];
  indexes: { key: string; columns: string[] }[];
}

const S = (key: string, size: number, required = true): Col => ({ key, type: 'string', size, required });
const D = (key: string, required = true): Col => ({ key, type: 'datetime', required });

const TABLES: Table[] = [
  {
    id: 'secrets',
    name: 'Skill secrets (encrypted)',
    columns: [S('skill', 64), S('key', 64), S('value', 16384), D('updatedAt')],
    indexes: [{ key: 'by_skill', columns: ['skill'] }],
  },
  {
    id: 'oauth_clients',
    name: 'OAuth clients',
    columns: [
      S('clientId', 64),
      S('clientSecretHash', 128, false),
      S('name', 128),
      S('redirectUris', 4096),
      S('tokenEndpointAuthMethod', 32),
      S('grantTypes', 256),
      D('createdAt'),
      S('metadata', 4096, false),
    ],
    indexes: [],
  },
  {
    id: 'oauth_codes',
    name: 'OAuth authorization codes',
    columns: [
      S('codeHash', 128),
      S('clientId', 64),
      S('userId', 64),
      S('userEmail', 256),
      S('redirectUri', 2048),
      S('codeChallenge', 256),
      S('codeChallengeMethod', 16),
      S('scope', 1024),
      S('resource', 1024, false),
      D('expiresAt'),
    ],
    indexes: [{ key: 'by_expires', columns: ['expiresAt'] }],
  },
  {
    id: 'oauth_tokens',
    name: 'OAuth tokens (hashed)',
    columns: [
      S('tokenHash', 128),
      S('kind', 16),
      S('clientId', 64),
      S('userId', 64),
      S('userEmail', 256),
      S('scope', 1024),
      S('resource', 1024, false),
      S('family', 64),
      D('createdAt'),
      D('expiresAt'),
      D('revokedAt', false),
      D('lastUsedAt', false),
    ],
    indexes: [
      { key: 'by_client', columns: ['clientId'] },
      { key: 'by_family', columns: ['family'] },
      { key: 'by_expires', columns: ['expiresAt'] },
    ],
  },
  {
    id: 'skill_defs',
    name: 'Skill definitions added from the panel',
    columns: [S('name', 64), S('manifest', 200000), { key: 'enabled', type: 'boolean', required: true }, D('createdAt'), D('updatedAt')],
    indexes: [],
  },
  {
    id: 'vault_items',
    name: 'Vault (encrypted entries)',
    columns: [S('id', 64), S('type', 32), S('title', 256), S('tags', 1024), S('project', 128, false), S('category', 128, false), S('url', 2048, false), { key: 'favorite', type: 'boolean', required: true }, D('expiresAt', false), D('createdAt'), D('updatedAt'), D('lastRevealedAt', false), S('secret', 400000)],
    indexes: [{ key: 'by_type', columns: ['type'] }, { key: 'by_project', columns: ['project'] }, { key: 'by_updated', columns: ['updatedAt'] }],
  },
  {
    id: 'memories',
    name: 'Persistent memory (facts)',
    columns: [
      S('id', 64),
      S('key', 96),
      S('text', 4096),
      S('category', 32),
      S('project', 128, false),
      S('tags', 1024),
      { key: 'pinned', type: 'boolean', required: true },
      S('source', 16),
      { key: 'revision', type: 'integer', required: true },
      D('createdAt'),
      D('updatedAt'),
    ],
    indexes: [{ key: 'by_key', columns: ['key'] }, { key: 'by_category', columns: ['category'] }, { key: 'by_project', columns: ['project'] }, { key: 'by_updated', columns: ['updatedAt'] }],
  },
  {
    id: 'knowledge_docs',
    name: 'Knowledge documents (memory, skill, note)',
    columns: [
      S('slug', 64),
      S('title', 256),
      S('kind', 16),
      S('description', 2048, false),
      S('body', 1000000),
      S('files', 2000000, false),
      S('tags', 1024),
      S('project', 128, false),
      { key: 'enabled', type: 'boolean', required: true },
      { key: 'toInstructions', type: 'boolean', required: true },
      { key: 'toFile', type: 'boolean', required: true },
      { key: 'version', type: 'integer', required: true },
      S('checksum', 64),
      S('source', 16),
      D('createdAt'),
      D('updatedAt'),
    ],
    indexes: [{ key: 'by_kind', columns: ['kind'] }, { key: 'by_project', columns: ['project'] }, { key: 'by_updated', columns: ['updatedAt'] }],
  },
  {
    id: 'audit',
    name: 'Tool call records',
    columns: [
      D('ts'),
      S('skill', 64),
      S('tool', 64),
      S('clientId', 64),
      S('userId', 256, false),
      { key: 'ok', type: 'boolean', required: true },
      { key: 'ms', type: 'integer', required: true },
      S('argsPreview', 2000, false),
      S('resultPreview', 2000, false),
    ],
    indexes: [{ key: 'by_ts', columns: ['ts'] }],
  },
];

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${endpoint}${path}`, {
    method,
    headers: { 'X-Appwrite-Project': project, 'X-Appwrite-Key': apiKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { message: text };
  }
  return { status: res.status, json };
}

async function ensure(label: string, method: string, path: string, body: unknown): Promise<void> {
  const r = await call(method, path, body);
  if (r.status < 300) console.log(`  + ${label}`);
  else if (r.status === 409) console.log(`  = ${label} (already exists)`);
  else throw new Error(`${label}: ${r.status} ${String(r.json.message)}`);
}

async function waitColumns(tableId: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await call('GET', `/tablesdb/${databaseId}/tables/${tableId}/columns`);
    const cols = (r.json.columns as { key: string; status: string }[] | undefined) ?? [];
    const pending = cols.filter((c) => c.status !== 'available');
    if (pending.length === 0) return;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`${tableId}: columns not ready`);
}

async function main(): Promise<void> {
  const v = await call('GET', '/health/version');
  console.log(`Appwrite ${String(v.json.version ?? '?')} @ ${endpoint} · project ${project}`);
  await ensure(`database ${databaseId}`, 'POST', '/tablesdb', { databaseId, name: 'ArnexBrain' });
  for (const t of TABLES) {
    await ensure(`table ${t.id}`, 'POST', `/tablesdb/${databaseId}/tables`, { tableId: t.id, name: t.name, rowSecurity: false });
    for (const c of t.columns) {
      const base = `/tablesdb/${databaseId}/tables/${t.id}/columns`;
      if (c.type === 'string') await ensure(`  ${t.id}.${c.key}`, 'POST', `${base}/string`, { key: c.key, size: c.size, required: c.required ?? true });
      else await ensure(`  ${t.id}.${c.key}`, 'POST', `${base}/${c.type}`, { key: c.key, required: c.required ?? true });
    }
    await waitColumns(t.id);
    for (const idx of t.indexes) {
      await ensure(`  index ${t.id}.${idx.key}`, 'POST', `/tablesdb/${databaseId}/tables/${t.id}/indexes`, { key: idx.key, type: 'key', columns: idx.columns });
    }
  }
  // Storage v3: the same setup the server runs at startup (additive only)
  const v3 = await ensureSchemaVia(call, databaseId, V3_TABLES, [{ table: MEMORIES_TABLE, columns: MEMORIES_V3_COLUMNS }]);
  console.log(schemaLine(v3));
  if (!v3.ok) process.exit(1);
  console.log('Schema ready.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
