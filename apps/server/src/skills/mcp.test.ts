/**
 * Prompts/resources/instructions through McpServer: a real client over the SDK's in-memory transport.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-m-'));
// The config module is read on first import: avoid parallel copying into the shared repo runtime directory
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
let client: Client;

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { KnowledgeService } = await import('../knowledge/service.js');
  const { MemoryService } = await import('../memory/service.js');
  const { knowledgeSkill } = await import('../knowledge/skill.js');
  const { SkillRegistry } = await import('./registry.js');
  const { SkillRunner } = await import('./runner.js');
  const { buildMcpServer } = await import('./mcp.js');
  process.env.SKILLS_DIR = path.join(dir, 'skills');
  const store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  const memory = new MemoryService(store);
  const knowledge = new KnowledgeService(store, memory);
  await knowledge.create({ slug: 'preferences', title: 'Preferences', kind: 'memory', body: 'Answer concisely.' });
  await knowledge.create({ slug: 'design', title: 'Design', kind: 'skill', description: 'UI guide', body: '# Guide\nno cards' });
  await memory.save({ text: 'Alex publishes the panels at brain.example.com.', key: 'panel-address', category: 'infrastructure' }, 'seed');
  const registry = new SkillRegistry(store, [knowledgeSkill(knowledge, memory)]);
  await registry.load();
  const server = await buildMcpServer(registry.list(), { store, runner: new SkillRunner(store) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
});
afterAll(() => rmTemp(dir));

describe('MCP knowledge surface', () => {
  it('the initialize instructions carry persistent memory and rules', () => {
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('## Knowledge');
    expect(instructions).toContain('knowledge_memory_save');
    expect(instructions).toContain('### Long-term memory');
    expect(instructions).toContain('[panel-address]');
    expect(instructions).toContain('### Rules');
    expect(instructions).toContain('Answer concisely.');
    // The instructions describe the real behaviour: the default question path calls no model
    expect(instructions).toContain('mode: "ai"');
    expect(instructions).not.toMatch(/not JSON|retries/);
  });

  it('knowledge_memory_ask answers locally over MCP without calling a model; extra fields are optional', async () => {
    const tools = (await client.listTools()).tools;
    const ask = tools.find((t) => t.name === 'knowledge_memory_ask')!;
    expect(ask.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(ask.inputSchema.required).toEqual(['question']);
    const list = tools.find((t) => t.name === 'knowledge_memory_list')!;
    expect(list.inputSchema.required ?? []).toEqual([]);
    const r = await client.callTool({ name: 'knowledge_memory_ask', arguments: { question: 'address of the panels' } });
    expect(r.isError).toBe(false);
    const body = JSON.parse((r.content as { text: string }[])[0]!.text) as { mode: string; model: null; memoryKeys: string[] };
    expect(body).toMatchObject({ mode: 'local', model: null });
    expect(body.memoryKeys).toContain('panel-address');
  });

  it('a direct call with an unknown or misspelled parameter is refused, not silently dropped', async () => {
    const ask = (await client.listTools()).tools.find((t) => t.name === 'knowledge_memory_ask')!;
    expect(ask.inputSchema.additionalProperties).toBe(false);
    const r = await client.callTool({ name: 'knowledge_memory_ask', arguments: { question: 'address of the panels', mdoe: 'ai' } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0]!.text).toContain('mdoe');
  });

  it('prompts/list + prompts/get: the skill document and install', async () => {
    const list = await client.listPrompts();
    expect(list.prompts.map((p) => p.name).sort()).toEqual(['design', 'install']);
    const p = await client.getPrompt({ name: 'design' });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(text).toContain('name: design');
    expect(text).toContain('no cards');
    const install = await client.getPrompt({ name: 'install' });
    expect((install.messages[0]!.content as { text: string }).text).toContain('knowledge_install');
  });

  it('resources/list + resources/read', async () => {
    const list = await client.listResources();
    expect(list.resources.map((r) => r.uri).sort()).toEqual(['arnex://knowledge/design', 'arnex://knowledge/preferences']);
    const r = await client.readResource({ uri: 'arnex://knowledge/preferences' });
    expect((r.contents[0] as { text: string }).text).toContain('Answer concisely.');
  });

  it('tools/list returns the knowledge tools, tools/call returns the install plan', async () => {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['knowledge_search', 'knowledge_read', 'knowledge_memory_save', 'knowledge_memory_update', 'knowledge_memory_delete', 'knowledge_memory_list', 'knowledge_rule_add', 'knowledge_install', 'knowledge_verify']));
    const r = await client.callTool({ name: 'knowledge_install', arguments: {} });
    const plan = JSON.parse((r.content as { text: string }[])[0]!.text) as { files: { path: string }[]; claudeMd: { content: string }; settings: { path: string; content: string } };
    expect(plan.files.map((f) => f.path)).toEqual(['skills/design/SKILL.md']);
    // The install block writes the general rules; it does not write a snapshot of the memory entries (those come from MCP in every session)
    expect(plan.claudeMd.content).toContain('### Preferences');
    expect(plan.claudeMd.content).toContain('### Long-term memory');
    expect(plan.claudeMd.content).not.toContain('[panel-address]');
    expect(plan).not.toHaveProperty('settings');
  });
});

describe('MCP image content', () => {
  it('the image of a builtin tool goes before the text and its full file goes as an attachment link', async () => {
    const { SqliteStore } = await import('../store/sqlite.js');
    const { SkillRegistry } = await import('./registry.js');
    const { SkillRunner } = await import('./runner.js');
    const { buildMcpServer } = await import('./mcp.js');
    const { manifestSchema } = await import('./manifest.js');
    const store = new SqliteStore(path.join(dir, 'img.db'));
    await store.init();
    const manifest = manifestSchema.parse({ name: 'picture', title: 'Picture', description: 'd', kind: 'builtin', tools: [{ name: 'draw', description: 'draw', readOnly: true }] });
    const handlers = new Map([['draw', async () => ({ ok: true, text: 'done', images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }], links: [{ uri: 'https://example.com/g/a.png', name: 'a.png', mimeType: 'image/png', description: 'full file' }] })]]);
    const registry = new SkillRegistry(store, [{ manifest, handlers }]);
    await registry.load();
    const server = await buildMcpServer(registry.list(), { store, runner: new SkillRunner(store) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(ct);
    const r = await c.callTool({ name: 'picture_draw', arguments: {} });
    expect(r.isError).toBe(false);
    // Image first (the client shows it in the chat), then the text, and last the full file as an attachment link
    expect(r.content).toEqual([
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      { type: 'text', text: 'done' },
      { type: 'resource_link', uri: 'https://example.com/g/a.png', name: 'a.png', mimeType: 'image/png', description: 'full file' },
    ]);
  });
});
