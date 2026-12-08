import { describe, expect, it } from 'vitest';
import { ChatImportError, DAILY_MAX, MONTHLY_MAX, SPREAD_DAYS, conversationKey, eligible, parseExport, queueChats, transcriptChunks, type ChatImportDeps, type Conversation } from './chat-import.js';

/** Claude/ChatGPT chat export → memory_process queue (spread over time, capped) */
const claudeExport = [
  { uuid: 'c-1', name: 'Server migration', created_at: '2026-09-20T10:00:00Z', chat_messages: [
    { sender: 'human', created_at: '2026-09-20T10:00:00Z', content: [{ type: 'text', text: 'I moved the Acme database to myserver, it now runs MariaDB 11.' }] },
    { sender: 'assistant', created_at: '2026-09-20T10:00:05Z', text: 'Great. '.repeat(200) },
  ] },
  { uuid: 'c-2', name: 'Hello', created_at: '2026-09-21T10:00:00Z', chat_messages: [{ sender: 'human', text: 'hi' }, { sender: 'assistant', text: 'Hello!' }] },
];
const chatgptExport = [{
  title: 'Home server notes', create_time: 1_790_000_000, conversation_id: 'g-1', current_node: 'n3',
  mapping: {
    root: { id: 'root', message: null, parent: null, children: ['n1'] },
    n1: { id: 'n1', parent: 'root', children: ['n2', 'n2b'], message: { author: { role: 'user' }, create_time: 1_790_000_001, content: { content_type: 'text', parts: ['My home server has 4 disks, 2 of them SSD. I edit the config on WORKLAPTOP.'] } } },
    n2b: { id: 'n2b', parent: 'n1', children: [], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['(old branch, must be skipped)'] } } },
    n2: { id: 'n2', parent: 'n1', children: ['n3'], message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Got it.'] } } },
    n3: { id: 'n3', parent: 'n2', children: [], message: { author: { role: 'user' }, create_time: 1_790_000_010, content: { content_type: 'text', parts: ['The config folder is /etc/homeserver/conf.d.'] } } },
  },
}];

describe('parsing', () => {
  it('Claude: content parts or text; newest conversation first', () => {
    const r = parseExport(claudeExport);
    expect(r.source).toBe('claude');
    expect(r.conversations.map((c) => c.title)).toEqual(['Hello', 'Server migration']);
    expect(r.conversations[1]!.messages[0]).toMatchObject({ role: 'user', text: expect.stringContaining('MariaDB 11') });
  });

  it('ChatGPT: the active branch is walked from current_node to the root; an edited old branch is skipped', () => {
    const r = parseExport(chatgptExport);
    expect(r.source).toBe('chatgpt');
    const c = r.conversations[0]!;
    expect(c.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(c.messages.map((m) => m.text).join(' ')).not.toContain('old branch');
    expect(c.at).toBe(new Date(1_790_000_000 * 1000).toISOString());
  });

  it('rejects an unrecognized format and non-array content', () => {
    expect(() => parseExport({ foo: 1 })).toThrow(ChatImportError);
    expect(() => parseExport([{ foo: 1 }])).toThrow(/Unrecognized/);
  });
});

describe('transcript chunks', () => {
  it('keeps the user message whole and shortens the assistant reply; header and date in every chunk', () => {
    const c = parseExport(claudeExport).conversations[1]!;
    const [chunk] = transcriptChunks('claude', c);
    expect(chunk).toMatch(/^Chat export \(Claude, 2026-09-20\): Server migration/);
    expect(chunk).toContain('User: I moved the Acme database');
    expect(chunk).toContain('…(shortened)');
    expect(chunk!.length).toBeLessThan(2000);
  });

  it('splits a long conversation into chunks, each below the queue limit; a short conversation is filtered out', () => {
    const long: Conversation = { id: 'x', title: 'Long', at: '2026-09-01T00:00:00Z', messages: Array.from({ length: 12 }, (_, i) => ({ role: 'user' as const, text: `Message ${i} `.repeat(300), at: null })) };
    const chunks = transcriptChunks('claude', long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 11_500)).toBe(true);
    expect(chunks[1]).toContain('— part 2/');
    expect(eligible(parseExport(claudeExport).conversations[0]!)).toBe(false);
  });
});

describe('spreading over the queue', () => {
  const fakeDeps = () => {
    const kv = new Map<string, string>();
    const queued: Array<{ text: string; meta: Record<string, unknown>; at?: Date }> = [];
    const deps: ChatImportDeps = {
      enqueue: async (text, meta) => { queued.push({ text, meta }); return `q${queued.length}`; },
      schedule: async (id, at) => { queued[Number(id.slice(1)) - 1]!.at = at; },
      load: async (k) => kv.get(k) ?? null,
      save: async (k, v) => { kv.set(k, v); },
    };
    return { deps, kv, queued };
  };
  const NOW = Date.parse('2026-09-25T12:00:00Z');
  const many = (n: number): Conversation[] => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: `Chat ${i}`, at: new Date(NOW - i * 3_600_000).toISOString(), messages: [{ role: 'user', text: `A fairly long description of Alex's project number ${i} sits here; it also covers the server, the domain and the deployment details.`, at: null }] }));

  it('schedules at most 60 chunks a day at even intervals; the same conversation is not taken twice', async () => {
    const { deps, queued } = fakeDeps();
    const r = await queueChats(deps, 'claude', many(5), NOW);
    expect(r).toMatchObject({ conversations: 5, queuedConversations: 5, queuedChunks: 5, skippedDuplicate: 0, skippedCap: 0, monthlyUsed: 0 });
    const gaps = queued.slice(1).map((q, i) => q.at!.getTime() - queued[i]!.at!.getTime());
    expect(gaps.every((g) => g === 86_400_000 / DAILY_MAX)).toBe(true);
    expect(queued[0]!.at!.getTime() - NOW).toBe(11 * 60_000);
    expect(queued[0]!.meta).toMatchObject({ source: 'chat-export', exportSource: 'claude', conversation: 'Chat 0', part: 1, parts: 1 });
    const again = await queueChats(deps, 'claude', many(5), NOW + 1000);
    expect(again).toMatchObject({ queuedChunks: 0, skippedDuplicate: 5, monthlyUsed: 5 });
  });

  it('takes at most 6 days (360 chunks) per import; 30-day cap per source; what hits the cap is taken later', async () => {
    const { deps, queued } = fakeDeps();
    const first = await queueChats(deps, 'chatgpt', many(500), NOW);
    expect(first.queuedChunks).toBe(DAILY_MAX * SPREAD_DAYS);
    expect(first.skippedCap).toBe(500 - DAILY_MAX * SPREAD_DAYS);
    // The last chunk is scheduled within the 7-day queue lifetime
    expect(Date.parse(first.lastAt!) - NOW).toBeLessThan(SPREAD_DAYS * 86_400_000 + 15 * 60_000);
    const second = await queueChats(deps, 'chatgpt', many(500), NOW + 86_400_000);
    expect(second.queuedChunks).toBe(MONTHLY_MAX - DAILY_MAX * SPREAD_DAYS);
    expect(second.skippedDuplicate).toBe(DAILY_MAX * SPREAD_DAYS);
    // Another source has its own cap
    expect((await queueChats(deps, 'claude', many(3), NOW)).queuedChunks).toBe(3);
    // After 30 days the cap renews
    expect((await queueChats(deps, 'chatgpt', many(500), NOW + 31 * 86_400_000)).queuedChunks).toBe(500 - MONTHLY_MAX);
    expect(queued.length).toBe(MONTHLY_MAX + 3 + 100);
  });

  it('derives the conversation key from source and id (12 hex digits)', () => {
    const c = many(1)[0]!;
    expect(conversationKey('claude', c)).toMatch(/^[0-9a-f]{12}$/);
    expect(conversationKey('claude', c)).not.toBe(conversationKey('chatgpt', c));
  });
});
