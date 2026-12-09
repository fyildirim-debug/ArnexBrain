import { VERSION } from '../version.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { config } from '../config.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { z } from 'zod';
import type { Store } from '../store/types.js';
import type { ToolDef } from './manifest.js';
import { toolInputSchema, validateToolInput } from './params.js';
import { ROUTE_TOOL, toolFullName, type Skill } from './registry.js';
import { SkillRunError, SkillRunner } from './runner.js';
import { ToolIndex, localDecision, rankTools, toolCard, type Embedder, type ToolCard, type ToolRanking } from '../routing/candidates.js';
import { recordTrace } from '../trace.js';
import { REDACTED, auditPreview, redactText } from '../redact.js';
import { journalable, type JournalEvent } from '../memory/journal.js';
import type { VaultService } from '../vault/service.js';

const SERVER_NAME = 'arnexbrain';
const SERVER_VERSION = VERSION;

// Kept as re-exports so existing imports keep working
export { paramToZod } from './params.js';
export { toolFullName } from './registry.js';

function formatResult(r: { ok: boolean; stdout: string; stderr: string; truncated: boolean; timedOut: boolean; exitCode: number | null }): string {
  const parts: string[] = [];
  if (r.stdout.trim()) parts.push(r.stdout.trimEnd());
  if (!r.ok) {
    parts.push(r.timedOut ? '[timed out: process terminated]' : `[exit code ${r.exitCode ?? '?'}]`);
  }
  if (r.stderr.trim()) parts.push(`--- stderr ---\n${r.stderr.trimEnd()}`);
  if (r.truncated) parts.push('[output truncated: use a narrower query or a limit]');
  return parts.join('\n') || '(no output)';
}

export interface McpBuildContext {
  store: Store;
  runner: SkillRunner;
  vault?: VaultService;
  /** Passes mutating operations and errors to the memory journal (automatic learning) */
  journal?: (event: JournalEvent) => void;
  /** The memory's local embedding model (bge-m3) for brain_route semantic ranking; without it only lexical ranking is used */
  embed?: Embedder;
}

/** brain_route candidate view: lets the client call the tool directly from it */
function candidateView(card: ToolCard): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(card.params)) params[k] = { type: p.type, required: p.required, description: p.description.slice(0, 160), ...(p.enum ? { enum: p.enum.slice(0, 20) } : {}) };
  return { name: card.name, title: card.title ?? `${card.skillTitle} · ${card.name}`, description: card.description.slice(0, 400), readOnly: card.readOnly, destructive: card.destructive, params };
}

/**
 * Builds a stateless McpServer for the given skills. It is rebuilt on every HTTP request
 * (the registration cost is negligible), so multi-instance deployments and
 * per-connection skill scoping work without trouble.
 */
export async function buildMcpServer(skills: Skill[], ctx: McpBuildContext, auth?: AuthInfo): Promise<McpServer> {
  const sections: string[] = [];
  for (const s of skills) {
    let dyn = '';
    if (s.dynamicInstructions) dyn = await s.dynamicInstructions().catch((err: Error) => `(could not read dynamic instructions: ${err.message})`);
    sections.push(`## ${s.manifest.title}\n${s.manifest.instructions || s.manifest.description}${dyn ? `\n\n${dyn}` : ''}`.trim());
  }
  const instructions = sections.join('\n\n');
  // Full name → {skill, tool}. Both skill and tool names may contain '_', so the name is
  // never split to resolve it; a clashing name (the registry already filters these) is not registered twice and cannot crash the server
  const byFullName = new Map<string, { skill: Skill; tool: ToolDef }>();
  for (const skill of skills) for (const tool of skill.tools.values()) {
    const name = toolFullName(skill, tool);
    if (name === ROUTE_TOOL || byFullName.has(name)) {
      console.warn(`[mcp] tool name '${name}' clashes, the one in '${skill.manifest.name}' was skipped`);
      continue;
    }
    byFullName.set(name, { skill, tool });
  }
  const cards: ToolCard[] = [];
  for (const [name, { skill, tool }] of byFullName) cards.push(toolCard(name, skill.manifest.title, tool));

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        `ArnexBrain: long-term memory, a knowledge base, a vault and the owner's own skills as typed tools. Tool names have the form "<skill>_<operation>"; ` +
        `take ids from tool results instead of guessing them, and ask the user before destructive operations. ` +
        `Mutating operations and errors are logged automatically on the server and processed into persistent memory; at the end of a task also save the reasons, decisions and tricks with knowledge_memory_process.\n\n` +
        instructions,
    },
  );

  const userId = String(auth?.extra?.userEmail ?? auth?.extra?.userId ?? '');
  const audit = (skill: Skill, tool: ToolDef, args: Record<string, unknown>, text: string, ok: boolean, started: number, via?: string) => {
    const preview = auditPreview(skill.manifest.name, tool.name, args, text);
    if (ctx.journal && journalable(skill.manifest.name, tool.name, tool.readOnly, ok)) {
      // The evidence body gets the full preview (60 KB, secrets stripped; a Vault value is never written)
      ctx.journal({ at: new Date().toISOString(), skill: skill.manifest.name, tool: tool.name, ok, args: preview.argsPreview, result: preview.resultPreview, client: String(auth?.extra?.clientName ?? auth?.clientId ?? ''), full: auditPreview(skill.manifest.name, tool.name, args, text, 60_000) });
    }
    void ctx.store
      .addAudit({
        ts: new Date().toISOString(),
        skill: skill.manifest.name,
        tool: via ? `${tool.name}·${via}`.slice(0, 64) : tool.name,
        clientId: auth?.clientId ?? 'panel',
        userId,
        ok,
        ms: Date.now() - started,
        ...preview,
      })
      .catch(() => undefined);
  };

  // Local tool finder: for when the client cannot tell which tool is needed. Nothing goes over the network.
  // It runs a tool itself only on a clear match, for a read-only tool with valid arguments; otherwise it returns
  // the best 5 candidates and the client (Claude/Codex) makes the choice. A mutating tool is never run through routing.
  // The trace of every call (request, candidates, decision) is written to the audit table, to collect labels.
  if (ctx.vault && !config.disabledSkills.includes('router')) {
    server.registerTool(
      ROUTE_TOOL,
      {
        title: 'Tool finder (only when unsure)',
        description:
          'Use this only when it is genuinely unclear which ArnexBrain tool is needed. If you know the tool, call it directly. ' +
          'It is free and local; no request goes to an outside service. The request is matched against the tool cards with lexical and local semantic search. ' +
          'It runs a tool itself only when the match is clear, the tool is read-only and the arguments are valid; otherwise it suggests the 5 best tools (name, title, description, read-only/destructive, parameters). Mutating and destructive tools are never run, only suggested.',
        inputSchema: {
          request: z.string().describe('The user\'s request in natural language (do not include secrets)'),
          arguments: z.record(z.string(), z.unknown()).optional().describe('Parameters of the tool to be chosen; leave empty if unknown'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (input) => {
        const started = Date.now();
        const request = redactText(String(input.request ?? '')).slice(0, 4000);
        // The mask text ("secret value removed") must not count as a word in the ranking
        const query = request.split(REDACTED).join(' ');
        const args = (input.arguments ?? {}) as Record<string, unknown>;
        const index = new ToolIndex(cards);
        const byName = new Map(cards.map((c) => [c.name, c]));
        let rankedBy: ToolRanking['mode'] | null = null;
        let shown: string[] = [];
        const candidates = async (first?: string) => {
          const ranking = await rankTools(query, index, { embed: ctx.embed });
          rankedBy = ranking.mode;
          shown = [...new Set([...(first ? [first] : []), ...ranking.ranked.map((r) => r.name)])].slice(0, 5);
          return shown.map((name) => candidateView(byName.get(name)!));
        };
        let selected: string | undefined;
        let confidence: number | undefined;
        const reply = (decision: string, body: Record<string, unknown>, isError: boolean) => {
          void recordTrace(ctx.store, {
            skill: 'brain',
            tool: 'route',
            clientId: auth?.clientId,
            userId,
            // A suggestion and a refusal are ordinary outcomes; the trace shows an error only for an error or a failed run
            ok: decision === 'error' ? false : decision === 'ran' ? !isError : true,
            ms: Date.now() - started,
            input: { request, argumentKeys: Object.keys(args) },
            output: { decision, selected: selected ?? null, confidence: confidence ?? null, rankedBy, candidates: shown },
          });
          return { content: [{ type: 'text' as const, text: JSON.stringify(body) }], isError };
        };
        try {
          const decision = localDecision(query, index);
          if (!decision?.clear) {
            const list = await candidates();
            return reply('suggested', { routedBy: 'local', rankedBy, error: 'No single tool could be chosen; call one of the suggestions directly.', candidates: list }, true);
          }
          selected = decision.choice;
          confidence = decision.confidence;
          const target = byFullName.get(selected);
          if (!target) throw new Error(`Invalid tool chosen: ${selected}`);
          const { skill, tool } = target;
          // Only read-only tools run through routing; revealing a secret value never does
          if (!tool.readOnly || tool.destructive || (skill.manifest.name === 'vault' && tool.name === 'reveal')) {
            const kind = tool.destructive ? 'A destructive tool' : skill.manifest.name === 'vault' && tool.name === 'reveal' ? 'Revealing a secret value' : 'A mutating tool';
            const list = await candidates(selected);
            return reply('refused', { routedBy: 'local', selected, confidence, error: `${kind} is not run through routing. With the user's approval, call ${selected} directly.`, candidates: list }, true);
          }
          // The arguments are strictly validated against the tool's schema; if invalid, nothing runs
          const checked = validateToolInput(tool, args);
          if (!checked.ok) {
            const list = await candidates(selected);
            return reply('invalid', { routedBy: 'local', selected, confidence, error: `Invalid arguments (${selected}): ${checked.message}`, candidates: list }, true);
          }
          const result = await ctx.runner.run(skill, tool, args, { userId, clientId: auth?.clientId });
          const text = formatResult(result);
          audit(skill, tool, args, text, result.ok, started, 'route:local');
          return reply('ran', { routedBy: 'local', selected, confidence, result: text }, !result.ok);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return reply('error', { ...(selected ? { routedBy: 'local', selected } : {}), error: message }, true);
        }
      },
    );
  }

  // Prompts and resources (knowledge skill): the lists are generated at request time. If generating a list or
  // a single entry fails, it is logged and skipped; the tools keep working
  // (otherwise every /mcp request would return 500)
  const skipped = (what: string, err: unknown) => console.warn(`[mcp] ${what} skipped: ${err instanceof Error ? err.message : String(err)}`);
  for (const skill of skills) {
    if (skill.prompts) {
      try {
        for (const p of await skill.prompts()) {
          try {
            server.registerPrompt(p.name, { title: p.title, description: p.description }, async () => ({
              messages: (await p.messages()).map((m) => ({ role: m.role, content: { type: 'text' as const, text: m.text } })),
            }));
          } catch (err) {
            skipped(`prompt '${p.name}'`, err);
          }
        }
      } catch (err) {
        skipped(`prompt list of '${skill.manifest.name}'`, err);
      }
    }
    if (skill.resources) {
      try {
        for (const r of await skill.resources()) {
          try {
            server.registerResource(r.name, r.uri, { title: r.title, description: r.description, mimeType: r.mimeType }, async (uri) => ({
              contents: [{ uri: uri.href, mimeType: r.mimeType, text: await r.read() }],
            }));
          } catch (err) {
            skipped(`resource '${r.uri}'`, err);
          }
        }
      } catch (err) {
        skipped(`resource list of '${skill.manifest.name}'`, err);
      }
    }
  }

  for (const [fullName, { skill, tool }] of byFullName) {
    server.registerTool(
      fullName,
      {
        title: tool.title ?? `${skill.manifest.title} · ${tool.name}`,
        description: tool.description,
        // Strict: an unknown or misspelled parameter is an error the client sees, not a key the SDK silently drops
        inputSchema: toolInputSchema(tool),
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive,
          idempotentHint: tool.idempotent ?? tool.readOnly,
          openWorldHint: true,
        },
      },
      async (input) => {
        const started = Date.now();
        const args = (input ?? {}) as Record<string, unknown>;
        let text: string;
        let ok = false;
        let images: { type: 'image'; data: string; mimeType: string }[] = [];
        let links: { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string }[] = [];
        try {
          // A direct call always runs the requested tool; routing exists only in brain_route
          const r = await ctx.runner.run(skill, tool, args, { userId, clientId: auth?.clientId });
          ok = r.ok;
          text = formatResult(r);
          images = (r.images ?? []).map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }));
          links = (r.links ?? []).map((l) => ({ type: 'resource_link' as const, ...l }));
        } catch (err) {
          text = err instanceof SkillRunError ? err.message : `Unexpected error: ${(err as Error).message}`;
        }
        audit(skill, tool, args, text, ok, started);
        // Image first: the client shows the picture in the chat, with the text and the attachment link (full file) below it
        return { content: [...images, { type: 'text', text }, ...links], isError: !ok };
      },
    );
  }
  return server;
}
