import { gunzipSync, gzipSync } from 'node:zlib';
import { bodyMac, decrypt, encrypt } from '../crypto.js';
import { redactSecrets } from '../redact.js';
import type { Store } from '../store/types.js';

/**
 * Process cache (input hash): when the model processed the same text successfully in the last 7 days
 * (process or activity journal), the model is not called again; the summary of the earlier result is
 * returned (`cached: true`). The duplicate check of the memory_process queue (storage/ingest.ts) only
 * recognises an input that is still waiting within 24 hours, keeps no result and runs only on v3; this
 * cache recognises a processed input (v3 on or off). The two complement each other.
 *
 * Every input is its own encrypted row (`memory-ai-ingest-cache/<hash>`). The row key is the keyed
 * hash of the text (HMAC); the text itself is not stored. The summary holds no fact text: only the
 * action type, the key, whether it was applied and a short reason. The newest 300 inputs are kept;
 * those older than 7 days are dropped.
 */
const SKILL = 'memory-ai-ingest-cache';
export const PROCESS_CACHE_TTL_MS = 7 * 86_400_000;
export const PROCESS_CACHE_LIMIT = 300;
/** Headroom below the column limit (16,384) */
const VALUE_BUDGET = 15_000;

/** Summary of the earlier successful run (no fact text) */
export interface ProcessSummary {
  at: string;
  model: string | null;
  /** process | journal */
  mode: string;
  applied: number;
  ungrounded: number;
  actions: Array<{ action: string; key?: string; applied: boolean; reason?: string }>;
}

/**
 * Cache key: the keyed hash of the text the model saw (secret values redacted), in NFC and with
 * collapsed whitespace. Letter case is not folded: in identifiers a case difference is another value.
 */
export function inputHash(text: string): string {
  return bodyMac(String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()).slice(0, 32);
}

const HASH = /^[0-9a-f]{32}$/;
const encode = (v: ProcessSummary) => encrypt('gzip:' + gzipSync(JSON.stringify(v)).toString('base64'));
const decode = (raw: string): ProcessSummary | null => {
  try {
    const plain = decrypt(raw);
    const v = JSON.parse(plain.startsWith('gzip:') ? gunzipSync(Buffer.from(plain.slice(5), 'base64')).toString() : plain) as ProcessSummary;
    return v && typeof v.at === 'string' && Array.isArray(v.actions) ? v : null;
  } catch {
    return null;
  }
};

/** Summary of a process result to store: per action the type, the key, whether it was applied and a short reason */
export function summarize(result: { model: string | null; actions: Array<Record<string, unknown>>; ungrounded?: number }, mode: string): ProcessSummary {
  const actions = result.actions.slice(0, 8).map((a) => {
    const key = typeof a.key === 'string' ? a.key.slice(0, 200) : typeof a.targetKey === 'string' ? a.targetKey.slice(0, 200) : undefined;
    const reason = typeof a.reason === 'string' && a.reason.trim() ? redactSecrets(a.reason).text.trim().slice(0, 160) : undefined;
    return { action: String(a.action ?? 'noop').slice(0, 20), ...(key ? { key } : {}), applied: a.applied === true, ...(reason ? { reason } : {}) };
  });
  return { at: new Date().toISOString(), model: result.model, mode, applied: actions.filter((a) => a.applied).length, ungrounded: result.ungrounded ?? 0, actions };
}

export class ProcessCache {
  /** In-process lock: writing and pruning run one after another */
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly store: Store) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The summary from the last 7 days or null (an unreadable row is ignored; the cache never fails the job) */
  async get(hash: string): Promise<ProcessSummary | null> {
    if (!HASH.test(hash)) return null;
    const row = await this.store.getSecret(SKILL, hash).catch(() => null);
    const item = row ? decode(row.value) : null;
    return item && Date.parse(item.at) >= Date.now() - PROCESS_CACHE_TTL_MS ? item : null;
  }

  /** Writes the summary; expired rows and the oldest beyond the limit are deleted (by row time, without decrypting) */
  put(hash: string, summary: ProcessSummary): Promise<void> {
    if (!HASH.test(hash)) return Promise.resolve();
    return this.serial(async () => {
      let value = encode(summary);
      if (value.length > VALUE_BUDGET) value = encode({ ...summary, actions: summary.actions.map(({ reason: _r, ...a }) => a) });
      if (value.length > VALUE_BUDGET) return;
      await this.store.putSecret(SKILL, hash, value);
      const cutoff = Date.now() - PROCESS_CACHE_TTL_MS;
      const rows = (await this.store.listSecrets(SKILL)).map((r) => ({ key: r.key, at: Date.parse(r.updatedAt) }));
      const live = rows.filter((r) => r.at >= cutoff).sort((a, b) => b.at - a.at);
      for (const r of [...rows.filter((x) => !(x.at >= cutoff)), ...live.slice(PROCESS_CACHE_LIMIT)]) await this.store.deleteSecret(SKILL, r.key).catch(() => undefined);
    });
  }
}
