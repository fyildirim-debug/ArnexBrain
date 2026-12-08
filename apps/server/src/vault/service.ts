import { decrypt, encrypt, randomId } from '../crypto.js';
import type { Store, VaultRow } from '../store/types.js';
import { VAULT_TYPE_MAP, VAULT_TYPES, isSecretKind, type VaultType } from './types.js';
import { totp } from './totp.js';

export interface VaultItem {
  id: string;
  type: string;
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
  fields: Record<string, string>;
  notes: string;
  /** Could not be decrypted: the record is display-only and is never written back */
  broken?: boolean;
  /** Moment it was moved to the trash (ISO); active when null */
  trashedAt?: string | null;
}

/** View with secret fields masked (list / MCP search) */
export interface VaultItemPublic extends Omit<VaultItem, 'fields' | 'notes'> {
  typeLabel: string;
  subtitle: string | null;
  /** field → whether it is masked / filled */
  fields: Record<string, { value: string | null; masked: boolean; kind: string; label: string }>;
  notes: string | null;
  hasNotes: boolean;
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
  fields?: Record<string, unknown>;
  notes?: string;
}

export class VaultError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 = 400,
  ) {
    super(message);
  }
}

const MASK = '••••••••';
/** Trash marker tag: trashed:<epoch ms>. The row and the encrypted body stay as they are. */
const TRASH_PREFIX = 'trashed:';
const isLinkTag = (tag: string) => tag === 'immutable-link' || tag.startsWith('vault-link:');
const trashedAtOf = (tags: string[]): string | null => {
  const tag = tags.find((t) => t.startsWith(TRASH_PREFIX));
  if (!tag) return null;
  const ms = Number(tag.slice(TRASH_PREFIX.length));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
};
const BROKEN_MESSAGE = 'The record could not be decrypted (ARNEX_MASTER_KEY may have changed). The data is kept; it opens again after a restart with the correct key.';

function typeOf(key: string): VaultType {
  const t = VAULT_TYPE_MAP.get(key);
  if (!t) throw new VaultError(`Unknown record type: ${key}. Valid types: ${VAULT_TYPES.map((x) => x.key).join(', ')}`);
  return t;
}

function normalizeFields(type: VaultType, raw: Record<string, unknown> | undefined, existing?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...(existing ?? {}) };
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(k)) throw new VaultError(`Invalid field name: ${k}`);
    if (v === null || v === undefined || v === '') delete out[k];
    else out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  for (const f of type.fields) if (f.required && !out[f.key]) throw new VaultError(`'${f.label}' (${f.key}) is required`);
  const total = Object.values(out).reduce((n, v) => n + v.length, 0);
  if (total > 200_000) throw new VaultError('The record is too large (200 KB limit)');
  return out;
}

const normTags = (tags: unknown): string[] =>
  Array.isArray(tags)
    ? [...new Set(tags.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 20)
    : [];

/** project / category name: trimmed, 80 characters, null when empty */
const label = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = String(v).trim().replace(/\s+/g, ' ').slice(0, 80);
  return t || null;
};

/** URL field: dangerous schemes such as javascript:/data: are not accepted */
const safeUrl = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const u = String(v).trim().slice(0, 2000);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(u)?.[1]?.toLowerCase();
  if (scheme && ['javascript', 'data', 'vbscript', 'file', 'blob'].includes(scheme)) throw new VaultError(`URL scheme is not supported: ${scheme}:`);
  return u || null;
};

const isoOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new VaultError('expiresAt must be a valid date (ISO 8601)');
  return d.toISOString();
};

/** Vault: rows are encrypted in the store, search runs over title/type/tag/url */
export class VaultService {
  constructor(private readonly store: Store) {}

  types() {
    return VAULT_TYPES;
  }

  private decode(row: VaultRow): VaultItem {
    let secret: { fields?: Record<string, string>; notes?: string } = {};
    let broken = false;
    try {
      secret = JSON.parse(decrypt(row.secret)) as typeof secret;
    } catch {
      broken = true;
      secret = { fields: { _error: 'could not be decrypted (ARNEX_MASTER_KEY may have changed)' }, notes: '' };
    }
    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tags || '[]') as string[];
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      tags,
      project: row.project ?? null,
      category: row.category ?? null,
      url: row.url,
      favorite: row.favorite,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastRevealedAt: row.lastRevealedAt,
      fields: secret.fields ?? {},
      notes: secret.notes ?? '',
      ...(broken ? { broken: true } : {}),
      trashedAt: trashedAtOf(tags),
    };
  }

  private encode(item: VaultItem): VaultRow {
    // The placeholder of an undecryptable record is never written over the real encrypted data
    if (item.broken) throw new VaultError(BROKEN_MESSAGE);
    return {
      id: item.id,
      type: item.type,
      title: item.title,
      tags: JSON.stringify(item.tags),
      project: item.project,
      category: item.category,
      url: item.url,
      favorite: item.favorite,
      expiresAt: item.expiresAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastRevealedAt: item.lastRevealedAt,
      secret: encrypt(JSON.stringify({ fields: item.fields, notes: item.notes })),
    };
  }

  toPublic(item: VaultItem, reveal = false): VaultItemPublic {
    const type = VAULT_TYPE_MAP.get(item.type);
    const fields: VaultItemPublic['fields'] = {};
    const known = new Map((type?.fields ?? []).map((f) => [f.key, f]));
    for (const [k, v] of Object.entries(item.fields)) {
      const def = known.get(k);
      const masked = def ? isSecretKind(def.kind) : k !== 'site' && k !== 'username';
      fields[k] = { value: masked && !reveal ? MASK : v, masked, kind: def?.kind ?? 'text', label: def?.label ?? k };
      if (reveal && def?.kind === 'totp') {
        const code = totp(v);
        if (code) fields.totp_code = { value: `${code.code} (${code.remaining} s)`, masked: true, kind: 'text', label: '2FA code' };
      }
    }
    for (const def of type?.fields ?? []) if (!(def.key in fields)) fields[def.key] = { value: null, masked: isSecretKind(def.kind), kind: def.kind, label: def.label };
    const sub = type?.subtitle ? item.fields[type.subtitle] ?? null : null;
    const { fields: _f, notes, broken: _b, ...rest } = item;
    return { ...rest, ...(item.broken ? { broken: true } : {}), typeLabel: type?.label ?? item.type, subtitle: sub, fields, notes: reveal ? notes : null, hasNotes: notes.length > 0 };
  }

  /** Project / category / type counters (for the filter pills and MCP discovery) */
  async facets(): Promise<{ projects: { name: string; count: number }[]; categories: { name: string; count: number }[]; types: { type: string; count: number }[] }> {
    const items = (await this.store.listVaultRows()).map((r) => this.decode(r)).filter((it) => !it.trashedAt);
    const count = (pick: (it: VaultItem) => string | null) => {
      const m = new Map<string, number>();
      for (const it of items) {
        const k = pick(it);
        if (k) m.set(k, (m.get(k) ?? 0) + 1);
      }
      return [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'tr'));
    };
    return {
      projects: count((it) => it.project),
      categories: count((it) => it.category),
      types: count((it) => it.type).map(({ name, count }) => ({ type: name, count })),
    };
  }

  async list(filter: { q?: string; type?: string; tag?: string; favorite?: boolean; project?: string; category?: string; trashed?: boolean } = {}): Promise<VaultItem[]> {
    const rows = await this.store.listVaultRows();
    const q = filter.q?.trim().toLowerCase();
    return rows
      .map((r) => this.decode(r))
      .filter((it) => {
        if (!!it.trashedAt !== !!filter.trashed) return false;
        if (filter.type && it.type !== filter.type) return false;
        if (filter.tag && !it.tags.includes(filter.tag.toLowerCase())) return false;
        if (filter.project && (it.project ?? '').toLowerCase() !== filter.project.trim().toLowerCase()) return false;
        if (filter.category && (it.category ?? '').toLowerCase() !== filter.category.trim().toLowerCase()) return false;
        if (filter.favorite && !it.favorite) return false;
        if (q) {
          const sub = VAULT_TYPE_MAP.get(it.type)?.subtitle;
          const hay = [it.title, it.type, VAULT_TYPE_MAP.get(it.type)?.label ?? '', it.url ?? '', it.project ?? '', it.category ?? '', ...it.tags, sub ? it.fields[sub] ?? '' : ''].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<VaultItem> {
    const row = await this.store.getVaultRow(id);
    if (!row) throw new VaultError('Record not found', 404);
    return this.decode(row);
  }

  /** Reveal to the user: only lastRevealedAt is updated, the encrypted body is not rewritten */
  async reveal(id: string): Promise<VaultItem> {
    const item = await this.get(id);
    if (item.broken) throw new VaultError(BROKEN_MESSAGE);
    item.lastRevealedAt = new Date().toISOString();
    await this.store.markVaultRevealed(id, item.lastRevealedAt);
    return item;
  }

  /**
   * Server-internal credential read (for example the brain's model API key).
   * Does not count as a reveal to the user: it writes nothing and produces no audit record.
   */
  async credential(id: string): Promise<VaultItem> {
    const item = await this.get(id);
    if (item.broken) throw new VaultError(BROKEN_MESSAGE);
    if (item.trashedAt) throw new VaultError('The Vault record is in the trash; restore it first');
    return item;
  }

  async create(input: VaultInput): Promise<VaultItem> {
    const type = typeOf(input.type);
    const title = (input.title ?? '').trim();
    if (!title) throw new VaultError('title is required');
    const now = new Date().toISOString();
    const item: VaultItem = {
      id: randomId(10),
      type: type.key,
      title: title.slice(0, 200),
      tags: normTags(input.tags),
      project: label(input.project),
      category: label(input.category),
      url: safeUrl(input.url),
      favorite: !!input.favorite,
      expiresAt: isoOrNull(input.expiresAt),
      createdAt: now,
      updatedAt: now,
      lastRevealedAt: null,
      fields: normalizeFields(type, input.fields),
      notes: (input.notes ?? '').slice(0, 50_000),
    };
    await this.store.putVaultRow(this.encode(item));
    return item;
  }

  async update(id: string, patch: Partial<VaultInput>): Promise<VaultItem> {
    const item = await this.get(id);
    if (item.broken) throw new VaultError(BROKEN_MESSAGE);
    if (item.trashedAt) throw new VaultError('The record is in the trash; restore it before editing');
    if (patch.type && patch.type !== item.type) throw new VaultError('The record type cannot be changed; create a new record');
    const type = typeOf(item.type);
    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new VaultError('title cannot be empty');
      item.title = t.slice(0, 200);
    }
    if (patch.tags !== undefined) {
      const protectedTags = item.tags.filter(isLinkTag);
      const nextTags = normTags(patch.tags).filter((tag) => !tag.startsWith(TRASH_PREFIX));
      if (protectedTags.some((tag) => !nextTags.includes(tag))) throw new VaultError('The link tag of a linked Vault record cannot be removed; the record can only be updated.');
      item.tags = nextTags;
    }
    if (patch.project !== undefined) item.project = label(patch.project);
    if (patch.category !== undefined) item.category = label(patch.category);
    if (patch.url !== undefined) item.url = safeUrl(patch.url);
    if (patch.favorite !== undefined) item.favorite = !!patch.favorite;
    if (patch.expiresAt !== undefined) item.expiresAt = isoOrNull(patch.expiresAt);
    if (patch.fields !== undefined) item.fields = normalizeFields(type, patch.fields, item.fields);
    if (patch.notes !== undefined) item.notes = patch.notes.slice(0, 50_000);
    item.updatedAt = new Date().toISOString();
    await this.store.putVaultRow(this.encode(item));
    return item;
  }

  /**
   * Delete = move to trash. The row and the encrypted body stay unchanged, only the trash tag is
   * added; it can be restored from the panel. Permanent deletion happens only in the panel, for a trashed record.
   */
  async remove(id: string): Promise<VaultItem> {
    const row = await this.store.getVaultRow(id);
    if (!row) throw new VaultError('Record not found', 404);
    const item = this.decode(row);
    if (item.tags.some(isLinkTag)) throw new VaultError('A linked Vault record cannot be deleted; it can only be updated.');
    if (item.trashedAt) return item;
    const tags = [...item.tags.filter((t) => !t.startsWith(TRASH_PREFIX)).slice(0, 19), `${TRASH_PREFIX}${Date.now()}`];
    // Change only the tag without touching the body: an undecryptable record goes to the trash safely too
    await this.store.putVaultRow({ ...row, tags: JSON.stringify(tags) });
    return this.decode({ ...row, tags: JSON.stringify(tags) });
  }

  async restore(id: string): Promise<VaultItem> {
    const row = await this.store.getVaultRow(id);
    if (!row) throw new VaultError('Record not found', 404);
    const item = this.decode(row);
    if (!item.trashedAt) return item;
    const tags = item.tags.filter((t) => !t.startsWith(TRASH_PREFIX));
    await this.store.putVaultRow({ ...row, tags: JSON.stringify(tags) });
    return this.decode({ ...row, tags: JSON.stringify(tags) });
  }

  /** Permanent delete: only for a trashed record and only from the panel */
  async purge(id: string): Promise<void> {
    const item = await this.get(id);
    if (!item.trashedAt) throw new VaultError('Move the record to the trash before deleting it permanently');
    await this.store.deleteVaultRow(id);
  }
}
