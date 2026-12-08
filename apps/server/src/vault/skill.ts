import type { SkillManifest, ToolDef } from '../skills/manifest.js';
import type { BuiltinHandler, BuiltinSkill } from '../skills/registry.js';
import { VaultError, VaultService, type VaultItem } from './service.js';
import { VAULT_TYPES } from './types.js';

/**
 * `vault` — built-in skill. Generic tools instead of one tool per type:
 * search / get / reveal / create / update / delete (to trash) / projects / types. Not visible unless "skill:vault" is selected in the connection scope.
 */
export function vaultSkill(vault: VaultService): BuiltinSkill {
  const typeKeys = VAULT_TYPES.map((t) => t.key);
  const tools: ToolDef[] = [
    {
      name: 'search',
      description:
        "Searches records in the Vault (title, project, category, type, tag, url). Secret fields are MASKED in this output; use vault_reveal to see a value. Trashed records are not shown. An empty query lists all records. For 'the keys of project X' use the project filter (exact name; vault_projects gives the names).",
      params: {
        query: { type: 'string', description: 'Free text (title/project/category/tag/url/service)', required: false },
        project: { type: 'string', description: 'Project filter (exact name, case-insensitive)', required: false },
        category: { type: 'string', description: 'Category filter', required: false },
        type: { type: 'string', description: `Type filter: ${typeKeys.join(', ')}`, required: false, enum: typeKeys },
        tag: { type: 'string', description: 'Tag filter', required: false },
        favorite: { type: 'boolean', description: 'Favorites only', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'get',
      description: 'Returns a single record with its secret fields MASKED (title, type, project, tags, non-secret fields). Use vault_reveal if the real value is needed.',
      params: {
        id: { type: 'string', description: 'Record id (from search output)', required: true },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'reveal',
      description:
        'Returns the secret fields of a record (password, token, key, note, TOTP code) in PLAIN TEXT and is logged as a reveal. Use it only when the user explicitly asks or the value is required for the task; do not write the value into the chat needlessly.',
      params: {
        id: { type: 'string', description: 'Record id (from search output)', required: true },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'create',
      description: "Adds a new record. Learn the fields of the type with vault_types first; fields carries the field keys of the type (e.g. username, password, site, totp for password). project and category are OPTIONAL: assign them when the record belongs to a specific project or the user said so (check vault_projects for existing names, do not spell the same project differently); if unclear leave them empty, do not invent them.",
      params: {
        type: { type: 'string', description: 'Record type', required: true, enum: typeKeys },
        title: { type: 'string', description: 'Title (e.g. "Dokploy admin")', required: true },
        fields: { type: 'object', description: 'Fields of the type: {field: value}', required: true },
        project: { type: 'string', description: 'Project name, optional (e.g. "Acme", "ArnexBrain")', required: false },
        category: { type: 'string', description: 'Category, optional (e.g. infrastructure, social media, finance)', required: false },
        tags: { type: 'array', description: 'Tags', required: false },
        url: { type: 'string', description: 'Related URL', required: false },
        notes: { type: 'string', description: 'Encrypted note', required: false },
        expiresAt: { type: 'string', description: 'Expiry date (ISO 8601)', required: false },
        favorite: { type: 'boolean', description: 'Favorite', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'update',
      description: 'Partially updates a record. Pass only the changed fields in fields; an empty string deletes a field. The type cannot be changed.',
      params: {
        id: { type: 'string', description: 'Record id', required: true },
        title: { type: 'string', description: 'New title', required: false },
        fields: { type: 'object', description: 'Changed fields', required: false },
        project: { type: 'string', description: 'Project (an empty string removes it)', required: false },
        category: { type: 'string', description: 'Category (an empty string removes it)', required: false },
        tags: { type: 'array', description: 'Tags (full list)', required: false },
        url: { type: 'string', description: 'URL', required: false },
        notes: { type: 'string', description: 'Note (the whole note)', required: false },
        expiresAt: { type: 'string', description: 'Expiry date (ISO) or empty', required: false },
        favorite: { type: 'boolean', description: 'Favorite', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'delete',
      description: 'Moves a record to the trash (no data is deleted; it is restored from panel → Vault → Trash). Still ask the user for confirmation.',
      params: { id: { type: 'string', description: 'Record id', required: true } },
      readOnly: false,
      destructive: true,
    },
    {
      name: 'projects',
      description: 'Lists the projects, categories and types in the Vault with their record counts. Get the correct name here before gathering everything about a project or creating a new record.',
      params: {},
      readOnly: true,
      destructive: false,
    },
    {
      name: 'types',
      description: 'Returns the record types and the fields of each type (key, label, whether secret, whether required).',
      params: {},
      readOnly: true,
      destructive: false,
    },
  ];

  const manifest: SkillManifest = {
    name: 'vault',
    title: 'Vault',
    description: 'Encrypted vault: passwords, API keys, tokens, sessions/cookies, SSH keys/certificates, database and server access, cards, identities, addresses, notes. Claude finds the user\'s stored information here.',
    kind: 'builtin',
    instructions:
      "Call the Vault tools directly: vault_search to find, vault_get for masked details, vault_reveal for the real value (only when the task requires it). Do not write secrets into the chat needlessly. Records are organized by project and category; when creating a record, confirm the existing project name with vault_projects. `vault_delete` moves a record to the trash; still ask for confirmation.",
    secrets: [],
    tools,
    links: {},
  };

  const text = (v: unknown) => JSON.stringify(v, null, 2);
  const wrap = (fn: BuiltinHandler): BuiltinHandler => async (input, ctx) => {
    try {
      return await fn(input, ctx);
    } catch (err) {
      if (err instanceof VaultError) return { ok: false, text: err.message };
      throw err;
    }
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const show = (item: VaultItem, reveal: boolean) => {
    const p = vault.toPublic(item, reveal);
    const fields = Object.fromEntries(Object.entries(p.fields).filter(([, f]) => f.value !== null).map(([k, f]) => [k, f.value]));
    return { ok: true, text: text({ id: item.id, type: item.type, typeLabel: p.typeLabel, title: item.title, project: item.project, category: item.category, tags: item.tags, url: item.url, expiresAt: item.expiresAt, trashedAt: item.trashedAt ?? null, fields, notes: p.notes, revealed: reveal }) };
  };

  const handlers: Map<string, BuiltinHandler> = new Map<string, BuiltinHandler>([
    [
      'search',
      wrap(async (input) => {
        const items = await vault.list({ q: str(input.query), type: str(input.type), tag: str(input.tag), favorite: input.favorite === true, project: str(input.project), category: str(input.category) });
        const rows = items.slice(0, 100).map((it) => {
          const p = vault.toPublic(it);
          const visible = Object.fromEntries(Object.entries(p.fields).filter(([, f]) => f.value !== null).map(([k, f]) => [k, f.value]));
          return { id: it.id, type: it.type, title: it.title, project: it.project, category: it.category, tags: it.tags, url: it.url, favorite: it.favorite, expiresAt: it.expiresAt, updatedAt: it.updatedAt, fields: visible };
        });
        return { ok: true, text: text({ total: items.length, shown: rows.length, items: rows, note: items.length > rows.length ? 'The first 100 records are shown; use a narrower query or a filter.' : 'Secret fields are masked with ••••; get them with vault_reveal.' }) };
      }),
    ],
    ['get', wrap(async (input) => show(await vault.get(str(input.id) ?? ''), false))],
    ['reveal', wrap(async (input) => show(await vault.reveal(str(input.id) ?? ''), true))],
    [
      'create',
      wrap(async (input) => {
        const item = await vault.create({
          type: str(input.type) ?? '',
          title: str(input.title) ?? '',
          fields: (input.fields ?? {}) as Record<string, unknown>,
          tags: input.tags as string[] | undefined,
          project: str(input.project),
          category: str(input.category),
          url: str(input.url),
          notes: str(input.notes),
          expiresAt: str(input.expiresAt),
          favorite: input.favorite === true,
        });
        return { ok: true, text: text({ created: true, id: item.id, title: item.title, type: item.type }) };
      }),
    ],
    [
      'update',
      wrap(async (input) => {
        const patch: Record<string, unknown> = {};
        for (const k of ['title', 'fields', 'tags', 'project', 'category', 'url', 'notes', 'expiresAt', 'favorite']) if (input[k] !== undefined) patch[k] = input[k];
        const item = await vault.update(str(input.id) ?? '', patch);
        return { ok: true, text: text({ updated: true, id: item.id, title: item.title, updatedAt: item.updatedAt }) };
      }),
    ],
    [
      'delete',
      wrap(async (input) => {
        const item = await vault.remove(str(input.id) ?? '');
        return { ok: true, text: text({ trashed: true, id: item.id, title: item.title, note: 'Record moved to the trash; it can be restored from the panel.' }) };
      }),
    ],
    ['projects', wrap(async () => ({ ok: true, text: text(await vault.facets()) }))],
    [
      'types',
      wrap(async () => ({
        ok: true,
        text: text(VAULT_TYPES.map((t) => ({ type: t.key, label: t.label, description: t.description, fields: t.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind, required: !!f.required, secret: f.kind.startsWith('secret') || f.kind === 'totp' })) }))),
      })),
    ],
  ]);

  return { manifest, handlers };
}
