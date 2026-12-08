import { createHash } from 'node:crypto';
import type { MemoryService } from '../memory/service.js';
import type { KnowledgeKind, KnowledgeRow, Store } from '../store/types.js';

/**
 * Knowledge documents: carry the same memory, skills and project notes to Claude in every client.
 *  - memory: short preferences → MCP initialize instructions + CLAUDE.md block
 *  - skill : long guide (design language etc.) → MCP prompt/resource + ~/.claude/skills/<slug>/SKILL.md
 *  - note  : project note → search/read tools; a file on request
 */

export const KNOWLEDGE_KINDS: { key: KnowledgeKind; label: string; description: string }[] = [
  { key: 'memory', label: 'Memory', description: 'Short preferences and rules that apply in every session. Included in the MCP instructions; when not tied to a project it is also written to the CLAUDE.md block on install. Keep it short.' },
  { key: 'skill', label: 'Skill', description: 'Long guide (design language, workflow). Loaded on request; when not tied to a project it goes to Claude Code as SKILL.md and becomes a prompt and a resource in MCP.' },
  { key: 'note', label: 'Note', description: 'Project/service information. Found with knowledge_search and knowledge_read; not written to a file on install.' },
];
const KIND_SET = new Set<string>(KNOWLEDGE_KINDS.map((k) => k.key));

export interface KnowledgeFile {
  path: string;
  body: string;
}

export interface KnowledgeDoc {
  slug: string;
  title: string;
  kind: KnowledgeKind;
  description: string;
  body: string;
  files: KnowledgeFile[];
  tags: string[];
  project: string | null;
  enabled: boolean;
  toInstructions: boolean;
  toFile: boolean;
  version: number;
  checksum: string;
  source: string;
  createdAt: string;
  updatedAt: string;
}

/** List view: no body, with size information */
export interface KnowledgeSummary extends Omit<KnowledgeDoc, 'body' | 'files'> {
  bytes: number;
  fileCount: number;
}

export interface KnowledgeInput {
  slug?: string;
  title: string;
  kind: KnowledgeKind | string;
  description?: string;
  body: string;
  files?: KnowledgeFile[];
  tags?: string[];
  project?: string | null;
  enabled?: boolean;
  toInstructions?: boolean;
  toFile?: boolean;
}

export interface KnowledgeFilter {
  q?: string;
  kind?: string;
  project?: string;
  tag?: string;
  enabled?: boolean;
}

/** Install state kept on the Claude Code side: slug → version */
export type InstallManifest = Record<string, number>;
export type InstallTarget = 'auto' | 'claude' | 'codex';

export interface PlanFile {
  /** Path relative to ~/.claude */
  path: string;
  op: 'write' | 'delete';
  slug?: string;
  version?: number;
  content?: string;
}

export interface InstallPlan {
  planVersion: 1;
  target: InstallTarget;
  generatedAt: string;
  root: string;
  files: PlanFile[];
  claudeMd: { path: string; op: 'merge-block'; markerStart: string; markerEnd: string; content: string };
  /** Universal plan uses CLAUDE.md for Claude and AGENTS.md for Codex. */
  instructionFile: { path: string; content: string };
  manifest: { path: string; op: 'write'; content: string };
  unchanged: string[];
  steps: string[];
}

export class KnowledgeError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export const MARKER_START = '<!-- arnexbrain:start — this block is managed from the panel; do not edit by hand, it gets overwritten -->';
export const MARKER_END = '<!-- arnexbrain:end -->';
export const MANIFEST_PATH = 'arnex-manifest.json';
/** Upper limit of the memory text that goes into initialize.instructions (characters) */
export const INSTRUCTIONS_LIMIT = 8000;
const BODY_LIMIT = 900_000;
const FILES_LIMIT = 1_800_000;
const MAX_FILES = 60;
const CACHE_MS = 10_000;

export function slugify(input: string): string {
  const map: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
  return input
    .toLowerCase()
    .replace(/[çğıöşüâîû]/g, (ch) => map[ch] ?? ch)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
/** Trash marker: the trashed:<epoch ms> tag. The row is not deleted. */
const TRASH_PREFIX = 'trashed:';
const trashedAtOf = (tags: string[]): string | null => {
  const tag = tags.find((t) => t.startsWith(TRASH_PREFIX));
  if (!tag) return null;
  const ms = Number(tag.slice(TRASH_PREFIX.length));
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
};
const RESERVED = new Set(['install', 'arnex', 'arnexbrain']);

function checksumOf(body: string, files: KnowledgeFile[]): string {
  const h = createHash('sha256');
  h.update(body);
  for (const f of files) h.update(`\n\0${f.path}\0${f.body}`);
  return h.digest('hex');
}

function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const t of tags) if (typeof t === 'string' && t.trim()) out.add(t.trim().toLowerCase().slice(0, 40));
  return [...out].slice(0, 30);
}

function normalizeProject(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, 80) : null;
}

function normalizeFiles(files: unknown): KnowledgeFile[] {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) throw new KnowledgeError('files must be a list: [{path, body}]');
  if (files.length > MAX_FILES) throw new KnowledgeError(`At most ${MAX_FILES} attached files`);
  const seen = new Set<string>();
  const out: KnowledgeFile[] = [];
  let total = 0;
  for (const f of files as { path?: unknown; body?: unknown }[]) {
    const p = String(f?.path ?? '').trim().replace(/\\/g, '/');
    if (!p || p.startsWith('/') || p.includes('..') || p.includes('\0') || /^[a-z]:/i.test(p)) throw new KnowledgeError(`Invalid file path: ${p || '(empty)'}`);
    if (p.toLowerCase() === 'skill.md') throw new KnowledgeError('SKILL.md is generated from the body; it cannot be given as an attached file');
    if (seen.has(p)) throw new KnowledgeError(`Duplicate file path: ${p}`);
    seen.add(p);
    const body = String(f?.body ?? '');
    total += body.length;
    out.push({ path: p, body });
  }
  if (total > FILES_LIMIT) throw new KnowledgeError('Attached files are too large in total');
  return out;
}

function toDoc(r: KnowledgeRow): KnowledgeDoc {
  let files: KnowledgeFile[] = [];
  let tags: string[] = [];
  try {
    files = JSON.parse(r.files || '[]') as KnowledgeFile[];
  } catch {
    files = [];
  }
  try {
    tags = JSON.parse(r.tags || '[]') as string[];
  } catch {
    tags = [];
  }
  return { ...r, files, tags };
}

function toRow(d: KnowledgeDoc): KnowledgeRow {
  return { ...d, files: JSON.stringify(d.files), tags: JSON.stringify(d.tags) };
}

const yamlQuote = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').trim());

/** Claude Code skill file: frontmatter + body */
export function renderSkillMd(d: KnowledgeDoc): string {
  const fm = [`---`, `name: ${d.slug}`, `description: ${yamlQuote(d.description || d.title)}`, `arnexbrain: { slug: ${d.slug}, version: ${d.version}, kind: ${d.kind} }`, `---`, ''];
  return fm.join('\n') + d.body.replace(/^\s*---[\s\S]*?\n---\s*\n/, '') + (d.body.endsWith('\n') ? '' : '\n');
}

/** A capability described in the install block: an ArnexBrain skill and its tool names */
export interface Capability {
  name: string;
  title: string;
  description: string;
  tools: string[];
}

/**
 * Only capabilities and general rules go into the install (the CLAUDE.md/AGENTS.md block and the
 * skill files). Project information, project-bound rules and a snapshot of long-term memory are not
 * written to the file: they go stale there and carry unrelated projects into every session; their
 * current form comes from MCP in every session (initialize instructions, knowledge_memory_ask,
 * knowledge_search).
 */
const isGlobalRule = (d: KnowledgeDoc) => d.enabled && d.kind === 'memory' && d.toInstructions && !d.project;
const isInstallable = (d: KnowledgeDoc) => d.enabled && d.kind === 'skill' && d.toFile && !d.project;

/** Moves the headings in a document body two levels down to fit their place in the block; drops a first line that repeats the title */
function nestBody(title: string, body: string): string {
  const lines = body.trim().split('\n');
  const first = /^#{1,6}\s+(.*)$/.exec(lines[0] ?? '');
  if (first && first[1]!.trim().toLocaleLowerCase('tr') === title.trim().toLocaleLowerCase('tr')) lines.shift();
  return lines.map((l) => l.replace(/^(#{1,4})(\s)/, (_, h: string, sp: string) => `${'#'.repeat(Math.min(6, h.length + 2))}${sp}`)).join('\n').trim();
}

const short = (t: string, max = 200) => {
  const one = t.replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  const cut = one.lastIndexOf(' ', max);
  return `${one.slice(0, cut > max * 0.6 ? cut : max).replace(/[,;:(]+$/, '')}…`;
};

export class KnowledgeService {
  private cache: { at: number; docs: KnowledgeDoc[] } | null = null;
  private capabilities: (() => Capability[] | Promise<Capability[]>) | null = null;

  constructor(
    private readonly store: Store,
    /** long-term memory (instructions and search); its snapshot is not written to the install block */
    private readonly memory?: MemoryService,
  ) {}

  /** Live skill list for the "Capabilities" section of the install block (index.ts supplies it from the registry) */
  setCapabilities(fn: () => Capability[] | Promise<Capability[]>): void {
    this.capabilities = fn;
  }

  kinds() {
    return KNOWLEDGE_KINDS;
  }

  invalidate(): void {
    this.cache = null;
  }

  /** Short-lived cache: avoids hitting the store on every MCP request. Includes trashed documents. */
  private async everything(): Promise<KnowledgeDoc[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.docs;
    const docs = (await this.store.listKnowledge()).map(toDoc).sort(byKindThenTitle);
    this.cache = { at: Date.now(), docs };
    return docs;
  }

  /** Active documents (trashed ones appear in no list, instruction or install) */
  async all(): Promise<KnowledgeDoc[]> {
    return (await this.everything()).filter((d) => !trashedAtOf(d.tags));
  }

  /** Trashed documents (panel → Knowledge → Trash) */
  async trash(): Promise<Array<KnowledgeSummary & { trashedAt: string }>> {
    return (await this.everything())
      .filter((d) => trashedAtOf(d.tags))
      .map((d) => ({ ...this.summarize(d), trashedAt: trashedAtOf(d.tags)! }))
      .sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  }

  /** Whether the slug exists in the store (trash included) */
  async exists(slug: string): Promise<boolean> {
    return !!(await this.store.getKnowledge(slug));
  }

  async list(filter: KnowledgeFilter = {}): Promise<KnowledgeDoc[]> {
    const q = filter.q?.trim().toLowerCase();
    const project = filter.project?.trim().toLowerCase();
    const tag = filter.tag?.trim().toLowerCase();
    return (await this.all()).filter((d) => {
      if (filter.kind && d.kind !== filter.kind) return false;
      if (filter.enabled !== undefined && d.enabled !== filter.enabled) return false;
      if (project && (d.project ?? '').toLowerCase() !== project) return false;
      if (tag && !d.tags.includes(tag)) return false;
      if (q) {
        const hay = `${d.slug} ${d.title} ${d.description} ${d.project ?? ''} ${d.tags.join(' ')} ${d.body.slice(0, 20_000)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  summarize(d: KnowledgeDoc): KnowledgeSummary {
    const { body, files, ...rest } = d;
    return { ...rest, bytes: body.length + files.reduce((n, f) => n + f.body.length, 0), fileCount: files.length };
  }

  async facets(): Promise<{ kinds: { kind: KnowledgeKind; count: number }[]; projects: { name: string; count: number }[]; tags: { name: string; count: number }[] }> {
    const kinds = new Map<KnowledgeKind, number>();
    const projects = new Map<string, number>();
    const tags = new Map<string, number>();
    for (const d of await this.all()) {
      kinds.set(d.kind, (kinds.get(d.kind) ?? 0) + 1);
      if (d.project) projects.set(d.project, (projects.get(d.project) ?? 0) + 1);
      for (const t of d.tags) tags.set(t, (tags.get(t) ?? 0) + 1);
    }
    const sortEntries = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'tr')).map(([name, count]) => ({ name, count }));
    return {
      kinds: KNOWLEDGE_KINDS.map((k) => ({ kind: k.key, count: kinds.get(k.key) ?? 0 })),
      projects: sortEntries(projects),
      tags: sortEntries(tags),
    };
  }

  async get(slug: string): Promise<KnowledgeDoc> {
    const r = await this.store.getKnowledge(slug);
    if (!r) throw new KnowledgeError(`Document not found: ${slug}`, 404);
    const doc = toDoc(r);
    if (trashedAtOf(doc.tags)) throw new KnowledgeError(`'${slug}' is in the trash; it can be restored from the panel`, 404);
    return doc;
  }

  async create(input: KnowledgeInput, source = 'panel'): Promise<KnowledgeDoc> {
    const title = String(input.title ?? '').trim();
    if (!title) throw new KnowledgeError('Title is required');
    const slug = (input.slug?.trim() ? slugify(input.slug) : slugify(title)) || '';
    if (!SLUG_RE.test(slug)) throw new KnowledgeError(`Invalid slug: '${slug}' (lowercase letters, digits, hyphens; 2–64 characters)`);
    if (RESERVED.has(slug)) throw new KnowledgeError(`'${slug}' is a reserved name`);
    const clash = await this.store.getKnowledge(slug);
    if (clash) throw new KnowledgeError(trashedAtOf(toDoc(clash).tags) ? `'${slug}' is in the trash; restore it or pick another slug` : `'${slug}' already exists`, 409);
    const kind = String(input.kind ?? 'note');
    if (!KIND_SET.has(kind)) throw new KnowledgeError(`Invalid kind: ${kind}. Valid: ${[...KIND_SET].join(', ')}`);
    const body = String(input.body ?? '');
    if (!body.trim()) throw new KnowledgeError('Body cannot be empty');
    if (body.length > BODY_LIMIT) throw new KnowledgeError('Body is too large');
    const files = normalizeFiles(input.files);
    const now = new Date().toISOString();
    const doc: KnowledgeDoc = {
      slug,
      title: title.slice(0, 200),
      kind: kind as KnowledgeKind,
      description: String(input.description ?? '').trim().slice(0, 2000),
      body,
      files,
      tags: normalizeTags(input.tags),
      project: normalizeProject(input.project),
      enabled: input.enabled !== false,
      toInstructions: input.toInstructions ?? kind === 'memory',
      toFile: input.toFile ?? kind !== 'memory',
      version: 1,
      checksum: checksumOf(body, files),
      source,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.putKnowledge(toRow(doc));
    this.invalidate();
    return doc;
  }

  async update(slug: string, patch: Partial<KnowledgeInput>, source = 'panel'): Promise<KnowledgeDoc> {
    const cur = await this.get(slug);
    const next: KnowledgeDoc = { ...cur };
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t) throw new KnowledgeError('Title cannot be empty');
      next.title = t.slice(0, 200);
    }
    if (patch.kind !== undefined) {
      if (!KIND_SET.has(String(patch.kind))) throw new KnowledgeError(`Invalid kind: ${String(patch.kind)}`);
      next.kind = patch.kind as KnowledgeKind;
    }
    if (patch.description !== undefined) next.description = String(patch.description).trim().slice(0, 2000);
    if (patch.body !== undefined) {
      const b = String(patch.body);
      if (!b.trim()) throw new KnowledgeError('Body cannot be empty');
      if (b.length > BODY_LIMIT) throw new KnowledgeError('Body is too large');
      next.body = b;
    }
    if (patch.files !== undefined) next.files = normalizeFiles(patch.files);
    if (patch.tags !== undefined) next.tags = normalizeTags(patch.tags).filter((t) => !t.startsWith(TRASH_PREFIX));
    if (patch.project !== undefined) next.project = normalizeProject(patch.project);
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
    if (patch.toInstructions !== undefined) next.toInstructions = !!patch.toInstructions;
    if (patch.toFile !== undefined) next.toFile = !!patch.toFile;
    const checksum = checksumOf(next.body, next.files);
    if (checksum !== cur.checksum) {
      next.version = cur.version + 1;
      next.checksum = checksum;
    }
    next.source = source;
    next.updatedAt = new Date().toISOString();
    await this.store.putKnowledge(toRow(next));
    this.invalidate();
    return next;
  }

  /** Appends text to the end of the existing body (for "remember this too" in memory) */
  async append(slug: string, text: string, source = 'mcp'): Promise<KnowledgeDoc> {
    const cur = await this.get(slug);
    const add = String(text ?? '').trim();
    if (!add) throw new KnowledgeError('Text to append is empty');
    return this.update(slug, { body: `${cur.body.replace(/\s+$/, '')}\n\n${add}\n` }, source);
  }

  /**
   * Delete = move to trash: body, files and version stay as they are, only the trash tag is added.
   * A trashed document appears in no instruction, install or search; it is restored from the panel.
   */
  async remove(slug: string, source = 'panel'): Promise<KnowledgeDoc> {
    const cur = await this.get(slug);
    const next: KnowledgeDoc = { ...cur, tags: [...cur.tags.slice(0, 29), `${TRASH_PREFIX}${Date.now()}`], source, updatedAt: new Date().toISOString() };
    await this.store.putKnowledge(toRow(next));
    this.invalidate();
    return next;
  }

  async restore(slug: string): Promise<KnowledgeDoc> {
    const r = await this.store.getKnowledge(slug);
    if (!r) throw new KnowledgeError(`Document not found: ${slug}`, 404);
    const cur = toDoc(r);
    if (!trashedAtOf(cur.tags)) return cur;
    const next: KnowledgeDoc = { ...cur, tags: cur.tags.filter((t) => !t.startsWith(TRASH_PREFIX)), source: 'panel-restore', updatedAt: new Date().toISOString() };
    await this.store.putKnowledge(toRow(next));
    this.invalidate();
    return next;
  }

  /** Permanent delete: only for a trashed document, only from the panel */
  async purge(slug: string): Promise<void> {
    const r = await this.store.getKnowledge(slug);
    if (!r) throw new KnowledgeError(`Document not found: ${slug}`, 404);
    if (!trashedAtOf(toDoc(r).tags)) throw new KnowledgeError('Move the document to the trash before deleting it permanently');
    await this.store.deleteKnowledge(slug);
    this.invalidate();
  }

  /**
   * When a memory entry is deleted, removes only the explicit link tags (memory:<key>, related:<key>).
   * The document is never deleted; plain tags and slug matches do not count as links.
   */
  async pruneMemoryLinks(keys: string[]): Promise<{ deleted: string[]; updated: string[] }> {
    const wanted = new Set(keys.filter(Boolean).map((key) => key.toLowerCase()));
    const updated: string[] = [];
    for (const doc of await this.all()) {
      const nextTags = doc.tags.filter((tag) => {
        if (tag.startsWith('memory:')) return !wanted.has(tag.slice(7).toLowerCase());
        if (tag.startsWith('related:')) return !wanted.has(tag.slice(8).toLowerCase());
        return true;
      });
      if (nextTags.length !== doc.tags.length) {
        await this.update(doc.slug, { tags: nextTags }, 'link-cleanup');
        updated.push(doc.slug);
      }
    }
    return { deleted: [], updated };
  }

  /** Adds link tags to a document (memory:<key>, vault:<id>); content and version do not change */
  async addLinkTags(slug: string, tags: string[], source = 'ai-link'): Promise<KnowledgeDoc | null> {
    const cur = await this.get(slug);
    const merged = [...new Set([...cur.tags, ...tags.map((t) => t.toLowerCase().slice(0, 40))])];
    if (merged.length === cur.tags.length) return null;
    if (merged.length > 30) throw new KnowledgeError('The document has reached its tag limit');
    return this.update(slug, { tags: merged }, source);
  }

  /** Memory compilation for initialize.instructions (enabled + toInstructions) */
  async instructionsText(): Promise<string> {
    const docs = (await this.all()).filter((d) => d.enabled && d.toInstructions);
    if (docs.length === 0) return '';
    let out = '';
    let truncated = false;
    for (const d of docs) {
      const block = `### ${d.title}\n${d.body.trim()}\n\n`;
      if (out.length + block.length > INSTRUCTIONS_LIMIT) {
        truncated = true;
        break;
      }
      out += block;
    }
    if (truncated) out += `(Memory was truncated to ${INSTRUCTIONS_LIMIT} characters; use knowledge_read for the full text.)\n`;
    return out.trim();
  }

  /**
   * CLAUDE.md / AGENTS.md block: ArnexBrain's capabilities (live skill list) and general working
   * rules (rule documents not tied to a project). Project information and the memory snapshot are not written.
   */
  async claudeMdBlock(): Promise<string> {
    const docs = (await this.all()).filter((d) => d.enabled);
    const rules = docs.filter(isGlobalRule);
    const filed = docs.filter(isInstallable);
    // If the capability source (the registry) fails, the block is generated without capabilities; the rules are still written
    let caps: Capability[] = [];
    try {
      caps = this.capabilities ? await this.capabilities() : [];
    } catch {
      caps = [];
    }
    const lines: string[] = [
      MARKER_START,
      '# ArnexBrain: capabilities and rules',
      '',
      'This block describes the capabilities and general working rules of ArnexBrain; it was generated by `knowledge_install`, do not edit it by hand. Information about people, projects and infrastructure is not kept here: its current form comes from the ArnexBrain MCP connection in every session (`knowledge_memory_ask`, `knowledge_search`).',
      '',
    ];
    if (caps.length) {
      lines.push('## Capabilities', '', 'Skills on the ArnexBrain MCP connection. Tool names have the form `<skill>_<operation>`; the tools of the skills selected for the connection are visible.', '');
      for (const c of caps) {
        const shown = c.tools.slice(0, 10).map((t) => `\`${t}\``).join(', ');
        const more = c.tools.length > 10 ? ` +${c.tools.length - 10}` : '';
        lines.push(`- **${c.name}** (${c.title}, ${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}): ${short(c.description)}${c.tools.length ? ` Tools: ${shown}${more}.` : ''}`);
      }
      lines.push('');
    }
    lines.push(
      '## Rules',
      '',
      '### Long-term memory',
      '',
      '- Before answering in a personal, project or infrastructure context, call `knowledge_memory_ask`; do not make up what is not in the entries.',
      '- As soon as the conversation mentions information that will still hold in later sessions, call `knowledge_memory_process` **without waiting**; do not wait for the user to say "remember this". Secrets go to the Vault, not to memory.',
      '- **At the end of every task** (before you finish the answer) save with a single `knowledge_memory_process` call: the important operations performed (what, where, in which project), decisions and their rationale, error → fix tips ("doing X requires Y"), and any service/infrastructure state that changed. This includes local code changes, terminal commands and tools outside ArnexBrain. ArnexBrain tool operations are additionally journaled automatically on the server.',
      '- Project-specific rules and project information are not written to this file; while working on a project, get them with `knowledge_search` and `knowledge_memory_ask`.',
      '',
    );
    for (const d of rules) lines.push(`### ${d.title}`, '', nestBody(d.title, d.body), '');
    if (filed.length) {
      lines.push('## Installed skills', '', 'The guides below are installed under `skills/`; when their topic comes up, read the matching SKILL.md.', '');
      for (const d of filed) lines.push(`- \`${d.slug}\` (v${d.version}): ${d.description || d.title}`);
      lines.push('');
    }
    lines.push(MARKER_END);
    return lines.join('\n');
  }

  /** Claude Code install plan: only the changed files; contains no shell commands */
  async installPlan(manifest: InstallManifest = {}, requestedTarget: InstallTarget = 'auto'): Promise<InstallPlan> {
    const target = requestedTarget === 'auto' ? 'auto' : requestedTarget;
    const root = target === 'claude' ? '~/.claude' : target === 'codex' ? '~/.codex' : '~/.claude or ~/.codex';
    const instructionPath = target === 'claude' ? 'CLAUDE.md' : target === 'codex' ? 'AGENTS.md' : 'CLAUDE.md or AGENTS.md';
    // Only skill guides not tied to a project go out as files; project notes installed earlier are
    // still in the client's manifest, so they show up below as delete steps
    const docs = (await this.all()).filter(isInstallable);
    const files: PlanFile[] = [];
    const unchanged: string[] = [];
    const nextManifest: InstallManifest = {};
    for (const d of docs) {
      nextManifest[d.slug] = d.version;
      if (manifest[d.slug] === d.version) {
        unchanged.push(d.slug);
        continue;
      }
      files.push({ path: `skills/${d.slug}/SKILL.md`, op: 'write', slug: d.slug, version: d.version, content: renderSkillMd(d) });
      for (const f of d.files) files.push({ path: `skills/${d.slug}/${f.path}`, op: 'write', slug: d.slug, version: d.version, content: f.body });
    }
    for (const slug of Object.keys(manifest)) {
      if (!nextManifest[slug] && SLUG_RE.test(slug)) files.push({ path: `skills/${slug}/`, op: 'delete', slug });
    }
    const claudeMd = await this.claudeMdBlock();
    const universalBlock = `${claudeMd}\n\n<!-- Codex note: use this same ArnexBrain block in AGENTS.md. -->`;
    const manifestJson = JSON.stringify({ planVersion: 1, source: 'arnexbrain', updatedAt: new Date().toISOString(), docs: nextManifest }, null, 2) + '\n';
    return {
      planVersion: 1,
      target,
      generatedAt: new Date().toISOString(),
      root,
      files,
      claudeMd: { path: 'CLAUDE.md', op: 'merge-block', markerStart: MARKER_START, markerEnd: MARKER_END, content: claudeMd },
      instructionFile: { path: instructionPath, content: universalBlock },
      manifest: { path: MANIFEST_PATH, op: 'write', content: manifestJson },
      unchanged,
      steps: [
        `Write only under ${root}, according to your model (${target === 'auto' ? '~/.claude for Claude, ~/.codex for Codex' : target}); run no shell commands and download no files.`,
        `For every write in files[] write the content as is (create the directory if missing); for a delete remove only that skill directory.`,
        `${instructionPath}: create the file if missing and write the ArnexBrain block from instructionFile.content; if the markers exist update only what is between them, do not touch anything outside the block.`,
        `Write ${MANIFEST_PATH} with manifest.content.`,
        'When done, call the knowledge_verify tool with the docs object from the manifest content; skills and memory are ready in a new session.',
      ],
    };
  }

  /** Compares the manifest reported by the client with the current versions */
  async verify(manifest: InstallManifest = {}): Promise<{ upToDate: boolean; stale: { slug: string; have: number; want: number }[]; missing: string[]; extra: string[] }> {
    const docs = (await this.all()).filter(isInstallable);
    const stale: { slug: string; have: number; want: number }[] = [];
    const missing: string[] = [];
    for (const d of docs) {
      const have = manifest[d.slug];
      if (have === undefined) missing.push(d.slug);
      else if (have !== d.version) stale.push({ slug: d.slug, have, want: d.version });
    }
    const known = new Set(docs.map((d) => d.slug));
    const extra = Object.keys(manifest).filter((s) => !known.has(s));
    return { upToDate: stale.length === 0 && missing.length === 0 && extra.length === 0, stale, missing, extra };
  }
}

const KIND_ORDER: Record<KnowledgeKind, number> = { memory: 0, skill: 1, note: 2 };
function byKindThenTitle(a: KnowledgeDoc, b: KnowledgeDoc): number {
  return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.title.localeCompare(b.title, 'tr');
}
