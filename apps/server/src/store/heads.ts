import { factMac } from '../crypto.js';

/**
 * Digest of the fact content (fact_versions.snapshotHash and memories.contentHash use the same formula):
 * HMAC-SHA256 (separate key derived from ARNEX_MASTER_KEY) over [id, key, text, category, project,
 * tags, pinned, source, revision, createdAt, updatedAt]. It is keyed: the text of a permanently deleted
 * fact cannot be guessed by dictionary attack against the id/digest. Dates are normalized to ISO (Z):
 * Appwrite returns the same instant in "+00:00" form.
 */
export interface FactLike {
  id: string;
  key: string;
  text: string;
  category: string;
  project: string | null;
  /** MemoryEntry array or MemoryRow JSON text */
  tags: string[] | string;
  pinned: boolean;
  source: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

const iso = (v: string): string => {
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v ?? '');
};

function tagList(tags: string[] | string): string[] {
  if (Array.isArray(tags)) return tags.map(String);
  try {
    const parsed = JSON.parse(tags || '[]') as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function canonicalFact(e: FactLike): string {
  return JSON.stringify([e.id, e.key, e.text, e.category, e.project ?? null, tagList(e.tags), e.pinned === true, e.source, Number(e.revision), iso(e.createdAt), iso(e.updatedAt)]);
}

export function factHash(e: FactLike): string {
  return factMac(canonicalFact(e));
}
