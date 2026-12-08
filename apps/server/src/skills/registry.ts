import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import type { Store } from '../store/types.js';
import { formatIssues, manifestSchema, type SkillManifest, type ToolDef } from './manifest.js';

/** MCP image content (base64); the client shows it in the chat */
export interface ToolImage {
  data: string;
  mimeType: string;
}

/** MCP resource_link content: the client shows it as an attachment/link (e.g. the full-resolution file of an image) */
export interface ToolLink {
  uri: string;
  name: string;
  mimeType?: string;
  description?: string;
}

export type BuiltinHandler = (input: Record<string, unknown>, ctx: { userId?: string; clientId?: string }) => Promise<{ ok: boolean; text: string; images?: ToolImage[]; links?: ToolLink[] }>;

/** MCP prompt: becomes a slash command in Claude Code (/mcp__<server>__<name>) */
export interface McpPrompt {
  name: string;
  title?: string;
  description: string;
  messages: () => Promise<{ role: 'user' | 'assistant'; text: string }[]>;
}

/** MCP resource: pulled into the context with @ in Claude Code */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
  read: () => Promise<string>;
}

/** Skill defined in code (e.g. vault, knowledge): the tools run with TS handlers */
export interface BuiltinSkill {
  manifest: SkillManifest;
  handlers: Map<string, BuiltinHandler>;
  /** Prompt list generated at request time (optional) */
  prompts?: () => Promise<McpPrompt[]>;
  /** Resource list generated at request time (optional) */
  resources?: () => Promise<McpResource[]>;
  /** Dynamic text appended to initialize.instructions (optional) */
  instructions?: () => Promise<string>;
}

export interface Skill {
  manifest: SkillManifest;
  /** repo (skills/ directory), db (added from the panel) or builtin (in code) */
  source: 'repo' | 'db' | 'builtin';
  /** For builtin skills: tool name → handler */
  handlers?: Map<string, BuiltinHandler>;
  prompts?: () => Promise<McpPrompt[]>;
  resources?: () => Promise<McpResource[]>;
  dynamicInstructions?: () => Promise<string>;
  /** Source directory in the repo (for script skills) */
  sourceDir: string | null;
  /** Working copy (config.json is generated here, the script runs from here) */
  runtimeDir: string | null;
  tools: Map<string, ToolDef>;
}

/** The server's own tool; no skill tool can take this full name */
export const ROUTE_TOOL = 'brain_route';

/** Full name in MCP: "<skill>_<tool>". Both names may contain '_', so the name is never split to resolve it. */
export const fullToolName = (skillName: string, toolName: string) => `${skillName}_${toolName}`;
export const toolFullName = (skill: Skill, tool: ToolDef) => fullToolName(skill.manifest.name, tool.name);

/** Full tool names of the manifest that are in `taken` (owned by another skill or reserved) */
function clashesWith(manifest: SkillManifest, taken: Map<string, string>): string[] {
  const out: string[] = [];
  for (const t of manifest.tools) {
    const full = fullToolName(manifest.name, t.name);
    const owner = taken.get(full);
    if (owner !== undefined) out.push(`${full} (${owner})`);
  }
  return out;
}

const reservedNames = () => new Map<string, string>([[ROUTE_TOOL, 'ArnexBrain']]);

export class SkillRegistry {
  private skills = new Map<string, Skill>();

  constructor(
    private readonly store?: Store,
    private readonly builtins: BuiltinSkill[] = [],
  ) {}

  list(): Skill[] {
    return [...this.skills.values()].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  /**
   * Panel validation: whether the manifest's full tool names clash with those of other loaded
   * skills (excluding the skill with the same name, i.e. the record being edited) or with brain_route.
   */
  toolNameClashes(manifest: SkillManifest): string[] {
    const taken = reservedNames();
    for (const s of this.skills.values()) {
      if (s.manifest.name === manifest.name) continue;
      for (const t of s.tools.values()) taken.set(toolFullName(s, t), s.manifest.name);
    }
    return clashesWith(manifest, taken);
  }

  /** Reads the skills/<name>/skill.json files and the definitions in the store */
  async load(): Promise<void> {
    const loaded = new Map<string, Skill>();
    // Full tool name → owner. Order is builtin → repo → store; a later skill that clashes (e.g. a
    // panel-added "a_b" + "c" against builtin "a" + "b_c") is skipped with a warning, so building the MCP server does not fail
    const taken = reservedNames();
    const admit = (s: Skill): void => {
      const clashes = clashesWith(s.manifest, taken);
      if (clashes.length) {
        console.warn(`[skills] '${s.manifest.name}' skipped: tool name clash → ${clashes.join(', ')}`);
        return;
      }
      for (const t of s.tools.values()) taken.set(toolFullName(s, t), s.manifest.name);
      loaded.set(s.manifest.name, s);
    };
    for (const b of this.builtins) {
      admit({ manifest: b.manifest, source: 'builtin', handlers: b.handlers, prompts: b.prompts, resources: b.resources, dynamicInstructions: b.instructions, sourceDir: null, runtimeDir: null, tools: toolMap(b.manifest) });
    }
    for (const s of await this.loadRepo()) {
      if (loaded.has(s.manifest.name)) throw new Error(`skills/${s.manifest.name}: clashes with a builtin skill name`);
      admit(s);
    }
    for (const s of await this.loadDb()) {
      if (loaded.has(s.manifest.name)) {
        console.warn(`[skills] stored '${s.manifest.name}' clashes with a repo skill, the repo skill wins`);
        continue;
      }
      admit(s);
    }
    this.skills = loaded;
  }

  private async loadRepo(): Promise<Skill[]> {
    const entries = await fs.readdir(config.skillsDir, { withFileTypes: true }).catch(() => []);
    const out: Skill[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const sourceDir = path.join(config.skillsDir, ent.name);
      const manifestPath = path.join(sourceDir, 'skill.json');
      let raw: string;
      try {
        raw = await fs.readFile(manifestPath, 'utf8');
      } catch {
        continue; // directory without a manifest: not a skill
      }
      const parsed = manifestSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error(`${manifestPath} is invalid: ${formatIssues(parsed.error).join('; ')}`);
      const manifest = parsed.data;
      if (manifest.name !== ent.name) throw new Error(`${manifestPath}: name '${manifest.name}' must match the directory name ('${ent.name}')`);
      let runtimeDir: string | null = null;
      if (manifest.kind === 'script') {
        await fs.access(path.join(sourceDir, manifest.entry!)).catch(() => {
          throw new Error(`${manifestPath}: entry not found: ${manifest.entry}`);
        });
        runtimeDir = path.join(config.runtimeDir, manifest.name);
        await syncRuntime(sourceDir, runtimeDir);
      }
      out.push({ manifest, source: 'repo', sourceDir, runtimeDir, tools: toolMap(manifest) });
    }
    return out;
  }

  private async loadDb(): Promise<Skill[]> {
    if (!this.store) return [];
    const out: Skill[] = [];
    for (const def of await this.store.listSkillDefs()) {
      if (!def.enabled) continue;
      const parsed = manifestSchema.safeParse(def.manifest);
      if (!parsed.success) {
        console.warn(`[skills] stored '${def.name}' is invalid, skipped: ${formatIssues(parsed.error).join('; ')}`);
        continue;
      }
      if (parsed.data.kind !== 'http') {
        console.warn(`[skills] stored '${def.name}' is a script skill; only http is supported, skipped`);
        continue;
      }
      out.push({ manifest: parsed.data, source: 'db', sourceDir: null, runtimeDir: null, tools: toolMap(parsed.data) });
    }
    return out;
  }
}

function toolMap(manifest: SkillManifest): Map<string, ToolDef> {
  const tools = new Map<string, ToolDef>();
  for (const t of manifest.tools) tools.set(t.name, t);
  return tools;
}

/**
 * Copies the source skill directory to the working directory. Scripts may write
 * session/cache files, so the repo copy is left untouched; config.json is generated by the runner.
 */
async function syncRuntime(sourceDir: string, runtimeDir: string): Promise<void> {
  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.cp(sourceDir, runtimeDir, {
    recursive: true,
    force: true,
    filter: (src) => !/(^|[\\/])(__pycache__|\.git)([\\/]|$)/.test(src),
  });
}
