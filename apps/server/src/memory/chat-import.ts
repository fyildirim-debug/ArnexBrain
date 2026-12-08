import { createHash } from 'node:crypto';
import { INGEST_MAX_CHARS } from '../storage/ingest.js';

/**
 * Chat export import. The `conversations.json` file of
 * Claude and ChatGPT is split into conversations; each conversation is cut into transcripts of at most
 * ~11,500 characters that go to the memory_process queue. Facts mostly sit in the user's own
 * sentences, so user messages go in whole and assistant replies shortened (600 characters): the cost
 * drops, and the evidence quote is picked from the user's words. There is no model call here;
 * processing is done by the brain's queue job, within its budget and spread over time (see routes/memory.ts).
 */

export type ChatSource = 'claude' | 'chatgpt';
export interface ChatMessage { role: 'user' | 'assistant'; text: string; at: string | null }
export interface Conversation { id: string; title: string; at: string | null; messages: ChatMessage[] }

export class ChatImportError extends Error {}

const ASSISTANT_MAX = 600;
const USER_MAX = 4_000;
/** Stays below the queue body limit (header + safety margin) */
const CHUNK_MAX = Math.min(11_500, INGEST_MAX_CHARS - 300);
/** A conversation whose total user text is shorter than this is skipped (a greeting, a one-word try) */
const MIN_USER_CHARS = 80;

const iso = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v * 1000).toISOString();
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return new Date(Date.parse(v)).toISOString();
  return null;
};
const clean = (s: unknown) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function claudeConversation(c: Record<string, unknown>): Conversation | null {
  const raw = Array.isArray(c.chat_messages) ? (c.chat_messages as Array<Record<string, unknown>>) : null;
  if (!raw) return null;
  const messages: ChatMessage[] = [];
  for (const m of raw) {
    const role = m.sender === 'human' ? 'user' : m.sender === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    // In the new format the text is inside content[]; in the old format it is in the text field
    const parts = Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>).filter((p) => p?.type === 'text').map((p) => clean(p.text)) : [];
    const text = clean(parts.length ? parts.join('\n') : m.text);
    if (text) messages.push({ role, text, at: iso(m.created_at) });
  }
  return { id: String(c.uuid ?? c.id ?? ''), title: clean(c.name) || 'Untitled conversation', at: iso(c.created_at), messages };
}

function chatgptConversation(c: Record<string, unknown>): Conversation | null {
  const mapping = c.mapping && typeof c.mapping === 'object' ? (c.mapping as Record<string, Record<string, unknown>>) : null;
  if (!mapping) return null;
  // Active branch: walked from current_node up to the root (edited/regenerated branches are skipped)
  const chain: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let node = typeof c.current_node === 'string' ? c.current_node : null;
  if (!node) {
    // Without current_node, the longest leaf chain: the last node that has no children
    node = Object.keys(mapping).find((k) => !((mapping[k]?.children as unknown[]) ?? []).length) ?? null;
  }
  while (node && mapping[node] && !seen.has(node)) {
    seen.add(node);
    chain.push(mapping[node]!);
    node = typeof mapping[node]!.parent === 'string' ? (mapping[node]!.parent as string) : null;
  }
  const messages: ChatMessage[] = [];
  for (const n of chain.reverse()) {
    const msg = n.message as Record<string, unknown> | null;
    const role = (msg?.author as Record<string, unknown> | undefined)?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = msg?.content as Record<string, unknown> | undefined;
    if (content?.content_type && content.content_type !== 'text' && content.content_type !== 'multimodal_text') continue;
    const text = clean((Array.isArray(content?.parts) ? content!.parts : []).filter((p): p is string => typeof p === 'string').join('\n'));
    if (text) messages.push({ role, text, at: iso(msg?.create_time) });
  }
  return { id: String(c.conversation_id ?? c.id ?? ''), title: clean(c.title) || 'Untitled conversation', at: iso(c.create_time), messages };
}

/** conversations.json content → source and conversations (newest first) */
export function parseExport(json: unknown): { source: ChatSource; conversations: Conversation[] } {
  const list = Array.isArray(json) ? json : Array.isArray((json as { conversations?: unknown })?.conversations) ? (json as { conversations: unknown[] }).conversations : null;
  if (!list) throw new ChatImportError('conversations.json must be an array of conversations.');
  const first = list.find((c) => c && typeof c === 'object') as Record<string, unknown> | undefined;
  const source: ChatSource | null = first && 'chat_messages' in first ? 'claude' : first && 'mapping' in first ? 'chatgpt' : null;
  if (!source) throw new ChatImportError('Unrecognized export format (expected a Claude or ChatGPT conversations.json).');
  const conversations = list
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
    .map((c) => (source === 'claude' ? claudeConversation(c) : chatgptConversation(c)))
    .filter((c): c is Conversation => !!c && c.messages.length > 0);
  for (const c of conversations) if (!c.id) c.id = createHash('sha1').update(`${c.title}\n${c.at}\n${c.messages[0]?.text ?? ''}`).digest('hex').slice(0, 16);
  conversations.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return { source, conversations };
}

/** Stable id of the conversation (to skip it on a repeated import): source + conversation id */
export const conversationKey = (source: ChatSource, c: Conversation) => createHash('sha1').update(`${source}:${c.id}`).digest('hex').slice(0, 12);

export function eligible(c: Conversation): boolean {
  return c.messages.filter((m) => m.role === 'user').reduce((n, m) => n + m.text.length, 0) >= MIN_USER_CHARS;
}

/**
 * Transcript chunks of a conversation: the header line is repeated in every chunk ("Chat export (Claude,
 * 2026-05-02): Title — part 2/3"). A user message is at most 4,000 characters, an assistant reply 600.
 */
export function transcriptChunks(source: ChatSource, c: Conversation): string[] {
  const label = source === 'claude' ? 'Claude' : 'ChatGPT';
  const lines = c.messages.map((m) => {
    const text = m.role === 'user' ? m.text.slice(0, USER_MAX) : m.text.length > ASSISTANT_MAX ? `${m.text.slice(0, ASSISTANT_MAX)} …(shortened)` : m.text;
    return `${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`;
  });
  const bodies: string[] = [];
  let cur = '';
  for (const line of lines) {
    if (cur && cur.length + line.length + 2 > CHUNK_MAX - 200) { bodies.push(cur); cur = ''; }
    cur = cur ? `${cur}\n\n${line}` : line.slice(0, CHUNK_MAX - 200);
  }
  if (cur) bodies.push(cur);
  const head = `Chat export (${label}${c.at ? `, ${c.at.slice(0, 10)}` : ''}): ${c.title.slice(0, 120)}`;
  return bodies.map((b, i) => `${head}${bodies.length > 1 ? ` — part ${i + 1}/${bodies.length}` : ''}\n\n${b}`);
}

// ---------------------------------------------------------------- spreading over the queue, and the cap

/** At most this many transcript chunks per source in 30 days (≈ $4 at the measured ~$0.01/call) */
export const MONTHLY_MAX = 400;
/** At most this many chunks are scheduled per day (so the brain's other jobs do not stall) */
export const DAILY_MAX = 60;
/** Queue inputs die after 7 days: the spread covers at most 6 days (at most 360 chunks per import) */
export const SPREAD_DAYS = 6;
const DAY = 86_400_000;
const SHARDS = 16;
/** Marks per shard (the state row is 16 KB; gzip + encrypted ~8 KB); 16 shards remember ~4,800 conversations */
const SHARD_MAX = 300;

export interface ChatImportSummary {
  source: ChatSource;
  conversations: number;
  /** Conversations and chunks that went into the queue */
  queuedConversations: number;
  queuedChunks: number;
  skippedDuplicate: number;
  skippedShort: number;
  /** Conversations left out this time because of the monthly cap or the per-import limit (taken on the next import) */
  skippedCap: number;
  /** When the last chunk is scheduled */
  lastAt: string | null;
  monthlyUsed: number;
  monthlyMax: number;
}

export interface ChatImportDeps {
  /** Adds to the queue (the same queue as memory_process); returns the input id, or null if the body is too long */
  enqueue(text: string, meta: Record<string, unknown>): Promise<string | null>;
  /** When the input becomes due (the queue's `stateAt` field) */
  schedule(id: string, at: Date): Promise<void>;
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
}

const shardOf = (k: string) => parseInt(k[0] ?? '0', 16) % SHARDS;

/**
 * Adds the conversations to the queue, spread over time: newest conversation first; a conversation
 * imported before is skipped; a 30-day cap per source and a daily rate apply. It writes no entries: the
 * brain extracts the facts with its queue job and within its budget (same evidence quote, fixed-value
 * check and approval rules).
 */
export async function queueChats(deps: ChatImportDeps, source: ChatSource, conversations: Conversation[], now = Date.now()): Promise<ChatImportSummary> {
  const history = JSON.parse((await deps.load('history')) ?? '[]') as Array<{ at: string; source: ChatSource; chunks: number }>;
  const recent = history.filter((h) => now - Date.parse(h.at) < 30 * DAY);
  const monthlyUsed = recent.filter((h) => h.source === source).reduce((n, h) => n + h.chunks, 0);
  const budget = Math.max(0, Math.min(MONTHLY_MAX - monthlyUsed, DAILY_MAX * SPREAD_DAYS));
  const shards = new Map<number, Record<string, string>>();
  const seen = async (k: string) => {
    const i = shardOf(k);
    if (!shards.has(i)) shards.set(i, JSON.parse((await deps.load(`seen-${i}`)) ?? '{}') as Record<string, string>);
    return shards.get(i)!;
  };
  const summary: ChatImportSummary = { source, conversations: conversations.length, queuedConversations: 0, queuedChunks: 0, skippedDuplicate: 0, skippedShort: 0, skippedCap: 0, lastAt: null, monthlyUsed, monthlyMax: MONTHLY_MAX };
  const interval = DAY / DAILY_MAX;
  const touched = new Set<number>();
  for (const c of conversations) {
    const key = conversationKey(source, c);
    const shard = await seen(key);
    if (shard[key]) { summary.skippedDuplicate++; continue; }
    if (!eligible(c)) { summary.skippedShort++; continue; }
    const chunks = transcriptChunks(source, c);
    if (summary.queuedChunks + chunks.length > budget) { summary.skippedCap++; continue; }
    for (const [i, text] of chunks.entries()) {
      const id = await deps.enqueue(text, { source: 'chat-export', exportSource: source, conversation: c.title.slice(0, 120), conversationAt: c.at, part: i + 1, parts: chunks.length });
      if (!id) continue;
      // The first chunk right after the queue's 10-minute wait; the following ones spaced to DAILY_MAX per day
      const at = new Date(now + 11 * 60_000 + summary.queuedChunks * interval);
      await deps.schedule(id, at);
      summary.queuedChunks++;
      summary.lastAt = at.toISOString();
    }
    shard[key] = new Date(now).toISOString().slice(0, 10);
    touched.add(shardOf(key));
    summary.queuedConversations++;
  }
  for (const i of touched) {
    const shard = shards.get(i)!;
    // Shard limit: the oldest marks drop out (a very old conversation is processed again if it is re-imported)
    const entries = Object.entries(shard).sort((a, b) => b[1].localeCompare(a[1])).slice(0, SHARD_MAX);
    await deps.save(`seen-${i}`, JSON.stringify(Object.fromEntries(entries)));
  }
  if (summary.queuedChunks) await deps.save('history', JSON.stringify([...recent, { at: new Date(now).toISOString(), source, chunks: summary.queuedChunks }]));
  return summary;
}
