import { decrypt, encrypt } from '../crypto.js';
import type { Store } from '../store/types.js';
import { MemoryError } from './service.js';

export interface AiSettings {
  enabled: boolean;
  allowDelete: boolean;
  baseUrl: string;
  model: string;
  vaultId: string;
  automatic: boolean;
  intervalMinutes: number;
  confidence: number;
  /** Let the model review entries that have not been used for a long time and move unnecessary ones to the trash */
  staleDelete: boolean;
  /** After how many unused days an entry is taken up for review */
  staleDays: number;
  /** Link memory entries to the related Vault entries and knowledge documents */
  autoLink: boolean;
  /** Upper limit of model calls per hour / per day for the background (so as not to strain the provider limit) */
  maxCallsPerHour: number;
  maxCallsPerDay: number;
  /** Every how many days an unchanged entry is reviewed again */
  reviewDays: number;
  /** Extract lasting facts and tips from the MCP activity journal */
  autoJournal: boolean;
  /** Let it set its own pace from the OpenCode Go quota (instead of fixed limits) */
  adaptive: boolean;
  /** Largest share (%) of each quota window that is set aside for the background; the rest is for interactive use */
  targetUsage: number;
  /** Strong model for rare but heavy jobs (theme, area, reflection, verification, bridge); `model` when empty */
  heavyModel: string;
  /** Verify the domain/IP claims in memory against live systems */
  liveVerify: boolean;
  /** Weekly reflection: pattern/insight entries and a "what changed this week" digest */
  reflect: boolean;
  /**
   * Model provider of the brain. `opencode`: an OpenAI-compatible chat-completions API over HTTPS
   * (`baseUrl`, key from the Vault; the default is OpenCode Go). `chatgpt`: the Codex CLI on the
   * server, with the owner's ChatGPT subscription (the same session as the image skill; no API fee).
   */
  provider: 'opencode' | 'chatgpt';
  /** Model for routine and heavy jobs on the ChatGPT provider; when empty, Codex's default model for the subscription */
  chatgptModel: string;
  chatgptHeavyModel: string;
}
export const PROVIDERS = ['opencode', 'chatgpt'] as const;
export const defaults: AiSettings = {
  enabled: true, allowDelete: true, baseUrl: 'https://opencode.ai/zen/go/v1',
  model: process.env.OPENCODE_GO_MEMORY_MODEL || 'glm-5.3-flash', vaultId: '',
  automatic: false, intervalMinutes: 60, confidence: 0.9,
  staleDelete: true, staleDays: 90, autoLink: true,
  maxCallsPerHour: 15, maxCallsPerDay: 300, reviewDays: 30, autoJournal: true,
  // Background share: the brain waits once the account's total usage reaches this percentage (plan: ≤40% of the pool)
  adaptive: true, targetUsage: 40,
  heavyModel: '', liveVerify: true, reflect: true,
  provider: 'opencode', chatgptModel: '', chatgptHeavyModel: '',
};

const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);

export class AiSettingsStore {
  constructor(private readonly store: Store) {}
  async get(): Promise<AiSettings> {
    const row = await this.store.getSecret('memory-ai', 'settings');
    if (!row) return { ...defaults };
    return { ...defaults, ...(JSON.parse(decrypt(row.value)) as Partial<AiSettings>) };
  }
  async save(raw: unknown): Promise<AiSettings> {
    const s = raw as AiSettings;
    if (!s || typeof s.enabled !== 'boolean' || typeof s.automatic !== 'boolean' || (s.allowDelete !== undefined && typeof s.allowDelete !== 'boolean') ||
      typeof s.model !== 'string' || !s.model.trim() || s.model.length > 150 ||
      typeof s.vaultId !== 'string' || s.vaultId.length > 100 ||
      !Number.isInteger(s.intervalMinutes) || s.intervalMinutes < 1 || s.intervalMinutes > 10080 ||
      !int(s.maxCallsPerHour, 1, 600) || !int(s.maxCallsPerDay, 1, 20000) || !int(s.reviewDays, 1, 365) ||
      !Number.isFinite(s.confidence) || s.confidence < 0.72 || s.confidence > 1 ||
      (s.staleDelete !== undefined && typeof s.staleDelete !== 'boolean') || (s.autoJournal !== undefined && typeof s.autoJournal !== 'boolean') || (s.adaptive !== undefined && typeof s.adaptive !== 'boolean') || !int(s.targetUsage, 10, 95) || (s.autoLink !== undefined && typeof s.autoLink !== 'boolean') ||
      (s.heavyModel !== undefined && (typeof s.heavyModel !== 'string' || s.heavyModel.length > 150)) || (s.liveVerify !== undefined && typeof s.liveVerify !== 'boolean') || (s.reflect !== undefined && typeof s.reflect !== 'boolean') ||
      (s.provider !== undefined && !PROVIDERS.includes(s.provider)) || [s.chatgptModel, s.chatgptHeavyModel].some((m) => m !== undefined && (typeof m !== 'string' || m.length > 150 || !/^[\w.:-]*$/.test(m.trim()))) ||
      (s.staleDays !== undefined && (!Number.isInteger(s.staleDays) || s.staleDays < 14 || s.staleDays > 3650))) throw new MemoryError('Invalid AI settings; the interval must be 1–10080 minutes, the calls 1–600 per hour / 1–20000 per day, the re-review 1–365 days, the confidence threshold 0.72–1 and the unused period 14–3650 days.');
    let url: URL;
    try { url = new URL(s.baseUrl); } catch { throw new MemoryError('Enter a valid HTTPS API address.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.hostname === 'localhost') throw new MemoryError('The API address must be HTTPS and must not contain user info, a query or a fragment.');
    const prev = await this.get();
    const next: AiSettings = { enabled: s.enabled, allowDelete: s.allowDelete ?? prev.allowDelete, automatic: s.automatic, model: s.model.trim(), vaultId: s.vaultId,
      baseUrl: url.href.replace(/\/+$/, ''), intervalMinutes: s.intervalMinutes, confidence: s.confidence,
      staleDelete: s.staleDelete ?? prev.staleDelete, staleDays: s.staleDays ?? prev.staleDays, autoLink: s.autoLink ?? prev.autoLink,
      maxCallsPerHour: s.maxCallsPerHour ?? prev.maxCallsPerHour, maxCallsPerDay: s.maxCallsPerDay ?? prev.maxCallsPerDay, reviewDays: s.reviewDays ?? prev.reviewDays, autoJournal: s.autoJournal ?? prev.autoJournal, adaptive: s.adaptive ?? prev.adaptive, targetUsage: s.targetUsage ?? prev.targetUsage,
      heavyModel: (s.heavyModel ?? prev.heavyModel).trim(), liveVerify: s.liveVerify ?? prev.liveVerify, reflect: s.reflect ?? prev.reflect,
      provider: s.provider ?? prev.provider, chatgptModel: (s.chatgptModel ?? prev.chatgptModel).trim(), chatgptHeavyModel: (s.chatgptHeavyModel ?? prev.chatgptHeavyModel).trim() };
    await this.store.putSecret('memory-ai', 'settings', encrypt(JSON.stringify(next)));
    return next;
  }
}
