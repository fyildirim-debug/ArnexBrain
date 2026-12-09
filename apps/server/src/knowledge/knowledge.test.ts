import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';

let knowledge: import('./service.js').KnowledgeService;
let skill: import('../skills/registry.js').BuiltinSkill;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-knowledge-'));

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { KnowledgeService } = await import('./service.js');
  const { MemoryService } = await import('../memory/service.js');
  const { knowledgeSkill } = await import('./skill.js');
  const store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  const memory = new MemoryService(store);
  knowledge = new KnowledgeService(store, memory);
  skill = knowledgeSkill(knowledge, memory);
});
afterAll(() => rmTemp(dir));

const call = async (tool: string, input: Record<string, unknown>) => {
  const r = await skill.handlers.get(tool)!(input, {});
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(r.text) as Record<string, unknown>;
  } catch {
    data = { message: r.text };
  }
  return { ok: r.ok, data, text: r.text };
};

describe('knowledge', () => {
  it('adds a rule, includes it in the instructions and derives the slug', async () => {
    const r = await call('rule_add', { title: 'General Preferences', text: 'Write in English. No cards, no shadows.' });
    expect(r.ok).toBe(true);
    expect(r.data.slug).toBe('general-preferences');
    const text = await knowledge.instructionsText();
    expect(text).toContain('### General Preferences');
    expect(text).toContain('No cards');
    const list = await call('search', { kind: 'memory' });
    expect((list.data.items as unknown[]).length).toBe(1);
  });

  it('appends to an existing rule and the version increases', async () => {
    const r = await call('rule_add', { slug: 'general-preferences', text: 'Ask before a destructive action.' });
    expect(r.ok).toBe(true);
    expect(r.data.version).toBe(2);
    expect((await knowledge.get('general-preferences')).body).toContain('Ask before a destructive action.');
  });

  it('creates a skill document; search/read; produces a prompt and a resource', async () => {
    const created = await knowledge.create(
      { slug: 'design-language', title: 'Design Language', kind: 'skill', description: 'Apply when building UI', body: '# Design\n\nInk and paper.', files: [{ path: 'references/color.md', body: '# Color\ncoral' }], tags: ['Design', 'ui'] },
      'panel',
    );
    expect(created.tags).toEqual(['design', 'ui']);
    expect(created.toFile).toBe(true);
    expect(created.toInstructions).toBe(false);

    const found = await call('search', { query: 'paper' });
    expect((found.data.items as { slug: string }[]).map((i) => i.slug)).toEqual(['design-language']);
    const notFound = await call('search', { query: 'paper', kind: 'memory' });
    expect(found.ok && (notFound.data.items as unknown[]).length).toBe(0);

    const read = await call('read', { slug: 'design-language', files: true });
    expect(read.text).toContain('Ink and paper');
    expect(read.text).toContain('slug: design-language · kind: skill · version: 1');
    expect(read.text).toContain('## references/color.md');

    const prompts = await skill.prompts!();
    expect(prompts.map((p) => p.name)).toEqual(['design-language', 'install']);
    const msgs = await prompts[0]!.messages();
    expect(msgs[0]!.text).toContain('name: design-language');
    expect(msgs[0]!.text).toContain('references/color.md');
    const resources = await skill.resources!();
    expect(resources.map((r) => r.uri)).toEqual(['arnex://knowledge/general-preferences', 'arnex://knowledge/design-language']);
    expect(await resources[1]!.read()).toContain('description: "Apply when building UI"');
  });

  it('install plan: only file-targeted documents, the CLAUDE.md block, the manifest; verification', async () => {
    const plan = await knowledge.installPlan({});
    expect(plan.files.map((f) => f.path)).toEqual(['skills/design-language/SKILL.md', 'skills/design-language/references/color.md']);
    expect(plan.files[0]!.content).toContain('arnexbrain: { slug: design-language, version: 1');
    expect(plan.claudeMd.content).toContain('### General Preferences');
    expect(plan.claudeMd.content).toContain('`design-language` (v1)');
    expect(plan.steps.some((s) => s.includes('run no shell commands'))).toBe(true);
    expect(plan).not.toHaveProperty('settings');
    const manifest = JSON.parse(plan.manifest.content) as { docs: Record<string, number> };
    expect(manifest.docs).toEqual({ 'design-language': 1 });

    // again with the same manifest: nothing changed
    const again = await knowledge.installPlan(manifest.docs);
    expect(again.files).toEqual([]);
    expect(again.unchanged).toEqual(['design-language']);

    const ok = await call('verify', { manifest: manifest.docs });
    expect(ok.data.upToDate).toBe(true);

    // when the body changes the version becomes 2 → the old manifest is stale; a deleted document → delete step
    await call('update', { slug: 'design-language', body: '# Design v2' });
    const stale = await call('verify', { manifest: { docs: manifest.docs } });
    expect(stale.data.upToDate).toBe(false);
    expect(stale.data.stale).toEqual([{ slug: 'design-language', have: 1, want: 2 }]);
    const withRemoved = await knowledge.installPlan({ 'design-language': 2, 'old-doc': 3 });
    expect(withRemoved.files).toEqual([{ path: 'skills/old-doc/', op: 'delete', slug: 'old-doc' }]);
    const codex = await knowledge.installPlan({}, 'codex');
    expect(codex.target).toBe('codex');
    expect(codex.root).toBe('~/.codex');
    expect(codex.instructionFile.path).toBe('AGENTS.md');
  });

  it('the install writes only capabilities and general rules: a project note, a project-bound rule and a memory entry stay out of the file', async () => {
    const { MemoryService } = await import('../memory/service.js');
    const { KnowledgeService } = await import('./service.js');
    const { SqliteStore } = await import('../store/sqlite.js');
    const store = new SqliteStore(path.join(dir, 'install.db'));
    await store.init();
    const memory = new MemoryService(store, { vectorPath: null });
    const k = new KnowledgeService(store, memory);
    await memory.save({ key: 'officeapp-status', text: 'OfficeApp 0.2.0 beta is live and has an Electron desktop build.', category: 'project', project: 'OfficeApp', pinned: true });
    await k.create({ slug: 'general', title: 'General preferences', kind: 'memory', body: '# General preferences\n\n## Style\n- Write in English.' }, 'panel');
    await k.create({ slug: 'mailapp-rules', title: 'Mailapp working rules', kind: 'memory', project: 'Mailapp', body: 'Mailapp releases are published from the main branch.' }, 'panel');
    await k.create({ slug: 'officeapp', title: 'OfficeApp', kind: 'note', body: '# OfficeApp\nA text editor.', toFile: true }, 'panel');
    await k.create({ slug: 'workflow', title: 'Workflow', kind: 'skill', description: 'General workflow guide', body: '# Workflow\nStep by step.' }, 'panel');
    await k.create({ slug: 'project-flow', title: 'Project flow', kind: 'skill', project: 'OrgApp', body: '# OrgApp flow' }, 'panel');
    k.setCapabilities(() => [
      { name: 'dokploy', title: 'Dokploy', description: 'Dokploy PaaS: deploy, logs, status.', tools: Array.from({ length: 13 }, (_, i) => `dokploy_t${i}`) },
      { name: 'web', title: 'Web', description: 'Reads web pages.', tools: ['web_read'] },
    ]);
    const plan = await k.installPlan({ officeapp: 8, workflow: 1 });
    const md = plan.claudeMd.content;
    expect(md).toContain('# ArnexBrain: capabilities and rules');
    // Capabilities: the live skill list, the first 10 tools and the count of the rest
    expect(md).toContain('- **dokploy** (Dokploy, 13 tools): Dokploy PaaS: deploy, logs, status. Tools: `dokploy_t0`');
    expect(md).toContain('`dokploy_t9` +3.');
    expect(md).toContain('- **web** (Web, 1 tool): Reads web pages. Tools: `web_read`.');
    // A general rule goes in; its title is not repeated and inner headings move two levels down
    expect(md).toContain('### General preferences\n\n#### Style\n- Write in English.');
    // Project information stays out: the memory entry (even if pinned), the project-bound rule, the project note, the skill with a project
    expect(md).not.toContain('OfficeApp 0.2.0');
    expect(md).not.toContain('Long-term memory\n\n_');
    expect(md).not.toContain('Mailapp');
    expect(md).not.toContain('officeapp');
    expect(md).not.toContain('project-flow');
    // Files: only the skill without a project; the project note installed earlier shows up as a delete step
    expect(plan.files).toEqual([{ path: 'skills/officeapp/', op: 'delete', slug: 'officeapp' }]);
    expect(plan.unchanged).toEqual(['workflow']);
    expect(JSON.parse(plan.manifest.content).docs).toEqual({ workflow: 1 });
    expect(md).toContain('- `workflow` (v1): General workflow guide');
    // Verification does not count the project note as missing
    expect(await k.verify({ workflow: 1 })).toMatchObject({ upToDate: true, missing: [] });
    // If the capability source fails (sync or async) the block is generated without capabilities but with the rules
    k.setCapabilities(() => { throw new Error('registry unavailable'); });
    const noCaps = await k.claudeMdBlock();
    expect(noCaps).not.toContain('## Capabilities');
    expect(noCaps).toContain('### General preferences');
    k.setCapabilities(async () => { throw new Error('registry unavailable'); });
    expect(await k.claudeMdBlock()).toContain('## Rules');
  });

  it('validation: slug, kind, file path, empty body', async () => {
    expect((await call('update', { slug: 'new-note', title: 'Note', kind: 'nope', body: 'x' })).ok).toBe(false);
    expect((await call('update', { slug: 'new-note' })).ok).toBe(false);
    await expect(knowledge.create({ title: 'bad path', kind: 'note', body: 'x', files: [{ path: '../etc/passwd', body: '' }] })).rejects.toThrow('Invalid file path');
    await expect(knowledge.create({ title: 'Design Language', kind: 'note', body: 'x' })).rejects.toThrow('already exists');
    await expect(knowledge.create({ title: 'Empty', kind: 'note', body: '   ' })).rejects.toThrow('empty');
    const del = await call('delete', { slug: 'design-language' });
    expect(del.ok).toBe(true);
    expect((await call('read', { slug: 'design-language' })).ok).toBe(false);
  });

  it('derives an ASCII slug from a Turkish title', async () => {
    const { slugify } = await import('./service.js');
    expect(slugify('Tasarım Dili: Çöp & Öğe')).toBe('tasarim-dili-cop-oge');
    const doc = await knowledge.create({ title: 'Günlük Çalışma Akışı', kind: 'note', body: 'x', tags: ['Tasarım'] });
    expect(doc.slug).toBe('gunluk-calisma-akisi');
    expect(doc.tags).toEqual(['tasarım']);
    await knowledge.remove(doc.slug);
  });

  it('seed import: frontmatter and attached files; leaves an existing document alone', async () => {
    const { importSeeds, parseFrontmatter } = await import('./seed.js');
    const seedDir = path.join(dir, 'seeds');
    // A missing seed directory is not an error
    expect(await importSeeds(knowledge, seedDir)).toEqual({ imported: [], updated: [], skipped: [] });
    fs.mkdirSync(path.join(seedDir, 'sample', 'references'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'sample.md'), '---\ntitle: Sample Skill\nkind: skill\ndescription: "Trial, \\"quoted\\""\ntags: [a, b]\ntoFile: true\n---\n# Body\n');
    fs.writeFileSync(path.join(seedDir, 'sample', 'references', 'x.md'), 'extra');
    fs.writeFileSync(path.join(seedDir, 'general-preferences.md'), '---\ntitle: Overwritten\nkind: memory\n---\ndifferent');
    const fm = parseFrontmatter('---\ntitle: T\nflag: true\n---\nbody');
    expect(fm.meta).toEqual({ title: 'T', flag: true });
    const r = await importSeeds(knowledge, seedDir);
    expect(r.imported).toEqual(['sample']);
    expect(r.skipped).toEqual(['general-preferences']);
    const doc = await knowledge.get('sample');
    expect(doc.description).toBe('Trial, "quoted"');
    expect(doc.tags).toEqual(['a', 'b']);
    expect(doc.files).toEqual([{ path: 'references/x.md', body: 'extra' }]);
    expect((await knowledge.get('general-preferences')).title).toBe('General Preferences');
    const forced = await importSeeds(knowledge, seedDir, { force: true });
    expect(forced.updated).toEqual(['general-preferences', 'sample']);
    expect((await knowledge.get('general-preferences')).title).toBe('Overwritten');
  });
});
