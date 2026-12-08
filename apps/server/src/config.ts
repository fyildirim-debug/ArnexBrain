import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// same root for src/ (tsx) and dist/ (build): apps/server
const serverRoot = path.resolve(here, '..');
const repoRoot = path.resolve(serverRoot, '..', '..');

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing environment variable: ${name}`);
  }
  return v;
}

function intEnv(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

const isProd = process.env.NODE_ENV === 'production';
const publicUrl = env('PUBLIC_URL', 'http://localhost:8787').replace(/\/+$/, '');

export const config = {
  port: intEnv('PORT', 8787),
  publicUrl,
  /** 32+ characters; the secret encryption and token hash keys are derived from it */
  masterKey: env('ARNEX_MASTER_KEY', isProd ? undefined : 'dev-master-key-change-me-0123456789abcdef'),
  store: env('ARNEX_STORE', process.env.APPWRITE_API_KEY ? 'appwrite' : 'file') as 'appwrite' | 'file',
  appwrite: {
    endpoint: env('APPWRITE_ENDPOINT', 'https://appwrite.example.com/v1').replace(/\/+$/, ''),
    project: env('APPWRITE_PROJECT', 'arnexbrain'),
    apiKey: process.env.APPWRITE_API_KEY ?? '',
    database: env('APPWRITE_DATABASE', 'arnexbrain'),
  },
  /** Comma-separated; if empty, any account in the Appwrite project can sign in */
  allowedEmails: (process.env.ARNEX_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  /** Local admin for the file store (only when ARNEX_STORE=file) */
  localAdmin: {
    email: process.env.ARNEX_LOCAL_ADMIN_EMAIL ?? '',
    password: process.env.ARNEX_LOCAL_ADMIN_PASSWORD ?? '',
  },
  skillsDir: path.resolve(repoRoot, env('SKILLS_DIR', 'skills')),
  /** Knowledge document seeds (knowledge/*.md); imported at startup if missing from the store */
  knowledgeDir: path.resolve(repoRoot, env('KNOWLEDGE_DIR', 'knowledge')),
  dataDir: path.resolve(repoRoot, env('DATA_DIR', 'data')),
  runtimeDir: path.resolve(repoRoot, env('RUNTIME_DIR', 'runtime')),
  webDist: path.resolve(repoRoot, 'apps', 'web', 'dist'),
  python: env('PYTHON_BIN', 'python3'),
  /** ChatGPT image generation: persistent folder that holds the Codex CLI and its session file */
  codexBin: env('CODEX_BIN', 'codex'),
  codexHome: path.resolve(repoRoot, env('CODEX_HOME', path.join(env('RUNTIME_DIR', 'runtime'), 'codex'))),
  /** The owner's own domains (comma-separated): live verification always checks entries that mention these domains */
  ownDomains: env('ARNEX_OWN_DOMAINS', ''),
  /** Reasoning effort of the brain's ChatGPT provider: minimal | low | medium | high (default low) */
  chatgptEffort: env('ARNEX_CHATGPT_EFFORT', 'low'),
  /** How model prompts refer to the person this memory belongs to (a first name works best) */
  ownerName: env('ARNEX_OWNER_NAME', 'the user'),
  /** Built-in skills left out of this install (comma-separated): image, web, router */
  disabledSkills: env('ARNEX_DISABLED_SKILLS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Panel editor for custom HTTP API skills; `off` makes the skill definitions read-only */
  apiEditor: env('ARNEX_API_EDITOR', 'on').toLowerCase() !== 'off',
  imageDir: path.resolve(repoRoot, env('ARNEX_IMAGE_DIR', path.join(env('RUNTIME_DIR', 'runtime'), 'image'))),
  toolTimeoutMs: intEnv('TOOL_TIMEOUT_MS', 90_000),
  toolOutputLimit: intEnv('TOOL_OUTPUT_LIMIT', 60_000),
  accessTokenTtlSec: intEnv('ACCESS_TOKEN_TTL', 3600),
  refreshTokenTtlSec: intEnv('REFRESH_TOKEN_TTL', 60 * 60 * 24 * 30),
  codeTtlSec: 600,
  /** Total number of clients that dynamic registration (RFC 7591) may create; new registrations are rejected when full */
  maxClients: intEnv('ARNEX_MAX_CLIENTS', 200),
  sessionTtlSec: intEnv('SESSION_TTL', 60 * 60 * 24 * 14),
  isProd,
  serverRoot,
  repoRoot,
};

if (config.masterKey.length < 32) {
  throw new Error('ARNEX_MASTER_KEY must be at least 32 characters');
}

/**
 * Configuration problems that must be announced loudly at startup but must not stop the server.
 * There is no fail-closed behaviour: the owner must not be locked out of their own panel.
 */
export function securityWarnings(c: Pick<typeof config, 'isProd' | 'store' | 'allowedEmails'> = config): string[] {
  const out: string[] = [];
  if (c.isProd && c.store === 'appwrite' && c.allowedEmails.length === 0) {
    out.push(
      'ARNEX_ALLOWED_EMAILS is empty: ANYONE with an account in the Appwrite project can enter the panel and reach the Vault, skill keys and OAuth consent. ' +
        'Set ARNEX_ALLOWED_EMAILS=<your email> now and restart.',
    );
  }
  return out;
}

for (const w of securityWarnings()) console.warn(`\n[SECURITY WARNING] ${w}\n`);
