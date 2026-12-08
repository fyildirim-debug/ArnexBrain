import type { SkillManifest, ToolDef } from '../skills/manifest.js';
import type { BuiltinHandler, BuiltinSkill, McpPrompt, McpResource } from '../skills/registry.js';
import { MEMORY_CATEGORIES, MemoryError, MemoryService, isArchived, normalizeProject, type MemoryEntry } from '../memory/service.js';
import { isPassive, withPassive, withoutPassive } from '../memory/passive.js';
import { EVIDENCE_MIN, normalizeQuote, type MemoryAiService } from '../memory/ai.js';
import { KNOWLEDGE_KINDS, KnowledgeError, KnowledgeService, MANIFEST_PATH, renderSkillMd, type InstallTarget } from './service.js';
import { VaultService } from '../vault/service.js';
import { redactSecrets } from '../redact.js';
import { withWrite } from '../storage/context.js';
import { INGEST_MAX_CHARS, claimIngest, enqueueIngest, releaseIngest } from '../storage/ingest.js';
import { memoryKeySlug } from '../memory/slug.js';
import { KnowledgeSearch, excerpt } from './chunks.js';

const RESOURCE_PREFIX = 'arnex://knowledge/';
/** knowledge_memory_list page size (default and upper limit) */
export const LIST_PAGE = 50;
export const LIST_PAGE_MAX = 200;
/** knowledge_memory_process facts[] upper limit (facts written without the model in one call) */
export const FACTS_MAX = 10;

/**
 * `knowledge` — built-in skill. Carries memory, skills and notes to every Claude client:
 *  - tools: search / read / memory_save / memory_list / update / delete / install / verify
 *  - prompts: every skill document (/mcp__<server>__<slug> in Claude Code) + `install`
 *  - resources: arnex://knowledge/<slug>
 *  - initialize.instructions: memory documents flagged toInstructions
 */
export function knowledgeSkill(knowledge: KnowledgeService, memory: MemoryService, memoryAi?: MemoryAiService, vault?: VaultService, status?: { backupLine?: () => Promise<string> }): BuiltinSkill {
  const kindKeys = KNOWLEDGE_KINDS.map((k) => k.key);
  const catKeys = MEMORY_CATEGORIES.map((c) => c.key);
  const catHelp = MEMORY_CATEGORIES.map((c) => `${c.key} (${c.description})`).join(' · ');
  const tools: ToolDef[] = [
    {
      name: 'search',
      description:
        "Searches knowledge documents (memory, skill, note). Returns no body; returns title, kind, description, project, tags and version. When a topic comes up (the design language, a project, a rule), search here first, then fetch the body with knowledge_read. An empty query lists all documents.",
      params: {
        query: { type: 'string', description: 'Free text (title, description, tag, project, body)', required: false },
        kind: { type: 'string', description: `Kind filter: ${kindKeys.join(', ')}`, required: false, enum: kindKeys },
        project: { type: 'string', description: 'Project filter (exact name)', required: false },
        tag: { type: 'string', description: 'Tag filter', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'read',
      description: 'Returns the full markdown body of a document (with attached files on request). Skill documents can be long; read only when needed.',
      params: {
        slug: { type: 'string', description: 'Document slug (from knowledge_search output)', required: true },
        files: { type: 'boolean', description: 'Also return attached files (references/*.md)', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'memory_process',
      description:
        'PRIMARY MEMORY WRITE TOOL. Evaluates conversation text (text) with OpenCode Go; extracts lasting facts, merges them with existing entries and applies the needed add/update/delete operations in a single call. The MCP client does not search memory entry by entry first. Secrets are stripped before anything is sent to the model. ' +
        'The model must give a verbatim quote from the text for every fact: a fact whose quote is not in the text, or whose number/IP/date/address does not appear in the quote, is not written (ungrounded: n). ' +
        `Pass facts you know for certain in facts[] (at most ${FACTS_MAX}): they are written like knowledge_memory_save without going to the model, and their results come back in facts; send the remaining free-form narrative in text (at least one of the two is required). ` +
        'If Go is unavailable, memory is not changed at that moment (mode: fallback); the text is not lost, it stays in the queue and is processed later (queued: true), do not resend it. If the same text arrives again within 7 days the model is not called (cached: true).',
      params: {
        text: { type: 'string', description: 'Conversation or user message that may contain lasting information (required when facts is not given)', required: false },
        facts: {
          type: 'array',
          items: 'object',
          description: `Facts you know for certain (at most ${FACTS_MAX}); each is {text (required, one sentence), key?, category?, project?, tags?, pinned?, quote?}. Written with the knowledge_memory_save rules without calling the model. If quote is given it must appear verbatim in the text of the same call; otherwise that fact is not written.`,
          required: false,
        },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'memory_ask',
      description:
        'PRIMARY MEMORY READ TOOL. The default (mode: local) calls no model: it finds the entries relevant to the question and their linked facts with lexical + semantic search and returns them as compiled text in the answer field (mode: local, model: null); the keys of the entries it relies on are in memoryKeys. Order: relevant and trustworthy entries (pinned, verified against the live system, frequently used) first; entries that conflict with the live system and retired entries last, and marked. Build the answer yourself from these entries; do not make up what is not in them. mode: "ai", only when explicitly requested, hands the same context to the OpenCode Go model and gets a short answer (spends quota, is slow; if the model is unavailable the entries come back with mode: fallback). The question and the returned keys are written to the audit log, and the usage counters of the entries are updated.',
      params: {
        question: { type: 'string', description: 'Natural-language question to ask long-term memory', required: true },
        mode: { type: 'string', description: 'local (default: no model, compiled entries) or ai (short answer from OpenCode Go; only when needed)', required: false, enum: ['local', 'ai'] },
      },
      // Writes the usage counter and a trace, and calls an external model in ai mode: not read-only (not destructive either)
      readOnly: false,
      destructive: false,
    },
    {
      name: 'memory_context',
      description:
        'Compiles a budgeted memory context for a question or task; calls no model. Using lexical search (Turkish-aware word prefixes + exact key/domain name/IP) and local semantic search, it returns at most 16 of the most relevant entries, at most 8 entries linked to them, theme/area summaries and, for questions about the past, older information, all within maxChars: compiledText, memoryKeys, relatedKeys, possible conflicts and the fingerprint of memory. Difference from memory_ask: you choose the budget, and direct and linked entry keys come separately. The question and the keys are written to the audit log.',
      params: {
        question: { type: 'string', description: 'Question or task to prepare context for', required: true },
        maxChars: { type: 'number', description: 'Context upper limit in characters (1200–8000; default 8000)', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'memory_save',
      description:
        'WRITE TO LONG-TERM MEMORY. Call it as soon as the conversation mentions information that will still hold in later sessions; DO NOT WAIT for the user to say "remember this". What to save: decisions and their rationale, project name/address/status, preferences and habits, tools and workflows in use, information about people, infrastructure information. What not to save: secrets (password, key, token → Vault), passing details that only matter to this conversation, guesses. One entry is one sentence; if there are several facts, call once per fact. If the same topic was saved before, no new row is created, it is overwritten — so keep the key consistent.',
      params: {
        text: { type: 'string', description: 'One-sentence fact that stands on its own (with a subject, e.g. "The staging server ...")', required: true },
        key: { type: 'string', description: 'Topic key (kebab-case, e.g. git-commit-signature). Use the same key when the same topic comes up again; derived from the text when omitted', required: false },
        category: { type: 'string', description: `Category: ${catHelp}`, required: false, enum: catKeys },
        project: { type: 'string', description: 'Name of the related project', required: false },
        tags: { type: 'array', description: 'Tags', required: false },
        pinned: { type: 'boolean', description: 'Always include in every session (only for truly critical rules)', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'memory_update',
      description: 'Corrects an entry in long-term memory. When information changes (project status, preference, address), call this instead of creating a new entry; pass the id or the key. The revision increases when the text changes.',
      params: {
        id: { type: 'string', description: 'Entry id or key (the [key] shown in the instructions)', required: true },
        text: { type: 'string', description: 'New text', required: false },
        key: { type: 'string', description: 'New key', required: false },
        category: { type: 'string', description: `Category: ${catKeys.join(', ')}`, required: false, enum: catKeys },
        project: { type: 'string', description: 'Project (an empty string removes it)', required: false },
        tags: { type: 'array', description: 'Tags (full list)', required: false },
        pinned: { type: 'boolean', description: 'Pin / unpin', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'memory_delete',
      description: 'Removes entries from long-term memory (the entry goes to the trash and can be brought back from panel → Settings → Deleted entries). Call it when information is no longer true, is a duplicate, or the user said "forget this". Several keys can be given; report what you removed.',
      params: { ids: { type: 'array', description: 'Ids or keys to delete', required: true } },
      readOnly: false,
      destructive: true,
    },
    {
      name: 'memory_retire',
      description:
        'Marks the entries of a system that no longer runs as RETIRED (does not delete them). Call it when the user says they shut down or removed a system/service, or replaced it with another: the setup, configuration and update entries of that system are correct history but must not be presented as current information. A retired entry is still found by search, marked "RETIRED" and listed after current entries; it is left out of the instructions sent to every session; after a few days the brain drops its details (port, path, command) and reduces it to a short history, while the original text stays in the version history. First show which entries would be affected with preview: true. If cause is not given, reason is saved as the closure entry (e.g. "System A was shut down on 1 March 2026 and replaced by B"). undo: true removes the retirement.',
      params: {
        ids: { type: 'array', description: 'Ids or keys of the entries to retire', required: false },
        project: { type: 'string', description: 'All active entries in this project (pinned entries only via ids)', required: false },
        reason: { type: 'string', description: 'Closure explanation; written as the closure entry when cause is absent', required: false },
        cause: { type: 'string', description: 'Key of an existing entry that describes the closure', required: false },
        since: { type: 'string', description: 'Date it went out of use (YYYY-MM-DD; default today)', required: false },
        preview: { type: 'boolean', description: 'Only show the entries that would be affected, change nothing', required: false },
        undo: { type: 'boolean', description: 'Remove the retirement (the entry is active again)', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'memory_list',
      description: `Lists long-term memory entries page by page: pinned first, then newest; a page holds ${LIST_PAGE} entries by default, at most ${LIST_PAGE_MAX}. total is the number of matching entries; when partial: true this page is not the whole list, pass nextCursor as cursor for the rest. query is a plain substring search (not a semantic search; use knowledge_memory_ask to answer questions). Call it when the user asks "what do you remember" or "what is in your memory", or to check whether an entry exists.`,
      params: {
        query: { type: 'string', description: 'Plain text search (matches inside key, text, project, tag)', required: false },
        category: { type: 'string', description: `Category: ${catKeys.join(', ')}`, required: false, enum: catKeys },
        project: { type: 'string', description: 'Project filter', required: false },
        tag: { type: 'string', description: 'Tag filter', required: false },
        limit: { type: 'integer', description: `Page size (1–${LIST_PAGE_MAX}; default ${LIST_PAGE})`, required: false },
        cursor: { type: 'string', description: 'nextCursor value of the previous call; leave empty for the first page', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'rule_add',
      description:
        "Adds a lasting BEHAVIOUR RULE (not a fact). Call it for requests such as 'from now on always do it this way', 'write in this style', 'never do that'; for a one-off fact use memory_save. Appends to the end of an existing rule document (pass slug) or creates a new document. Do not write secrets — they go to the Vault.",
      params: {
        text: { type: 'string', description: 'Rule text; may be markdown', required: true },
        title: { type: 'string', description: 'Title of the new document (required when slug is not given)', required: false },
        slug: { type: 'string', description: 'Append to an existing rule document (e.g. general-preferences)', required: false },
        project: { type: 'string', description: 'Project name, if the rule is tied to a project', required: false },
        tags: { type: 'array', description: 'Tags', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'update',
      description: 'Partially updates a document (title, description, body, tags, project, targets). When the body changes the version increases and Claude Code installs are refreshed by the next knowledge_install. Also used to create a new skill/note document: creates it when the slug does not exist (title, kind and body required).',
      params: {
        slug: { type: 'string', description: 'Document slug', required: true },
        title: { type: 'string', description: 'Title', required: false },
        kind: { type: 'string', description: `Kind: ${kindKeys.join(', ')}`, required: false, enum: kindKeys },
        description: { type: 'string', description: 'Short description (prompt/SKILL.md description)', required: false },
        body: { type: 'string', description: 'Full markdown body (the whole body, not a part)', required: false },
        tags: { type: 'array', description: 'Tags (full list)', required: false },
        project: { type: 'string', description: 'Project (an empty string removes it)', required: false },
        toInstructions: { type: 'boolean', description: 'Include in the instructions of every session (only for short memory)', required: false },
        toFile: { type: 'boolean', description: 'Send to Claude Code as a file', required: false },
        enabled: { type: 'boolean', description: 'Enabled/disabled', required: false },
      },
      readOnly: false,
      destructive: false,
    },
    {
      name: 'delete',
      description: 'Moves a document to the trash (no data is deleted, it can be restored from the panel); ask the user for confirmation. Claude Code copies show up as a delete step in the next knowledge_install plan.',
      params: { slug: { type: 'string', description: 'Document slug', required: true } },
      readOnly: false,
      destructive: true,
    },
    {
      name: 'install',
      description:
        `Returns an install plan for Claude or Codex: it writes ArnexBrain's capabilities (skills and their tools) and general working rules into the instruction file (CLAUDE.md / AGENTS.md); project information, project-specific rules and memory entries are not written to the file (they come from MCP in every session), and previously installed project files show up as delete steps. client=auto picks the ~/.claude or ~/.codex root according to your model; it can be fixed with client=claude or client=codex. Contains no shell commands; apply the plan with your own file tools, then call knowledge_verify. When you pass a manifest only the changed files are returned.`,
      params: {
        manifest: { type: 'object', description: `The docs object from the local ${MANIFEST_PATH} ({slug: version}); empty on first install`, required: false },
        client: { type: 'string', description: 'Client to install for: auto (choose according to your model), claude or codex', required: false, enum: ['auto', 'claude', 'codex'] },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'verify',
      description: 'After installing: send the manifest you wrote ({slug: version}); it tells you whether any document is missing or stale and records the install in the audit log.',
      params: { manifest: { type: 'object', description: '{slug: version} object', required: true } },
      readOnly: true,
      destructive: false,
    },
  ];

  const manifest: SkillManifest = {
    name: 'knowledge',
    title: 'Knowledge',
    description: 'Memory, skills and project notes: the owner\'s preferences and guides are the same in every connected client. The assistant reads them, writes when the user asks, and gives Claude Code an install plan.',
    kind: 'builtin',
    instructions:
      'LONG-TERM MEMORY — applies in every session. Call the knowledge and memory tools directly (no router needed).\n' +
      '1. Before answering in a personal, project or infrastructure context, call `knowledge_memory_ask`. It calls no model: it returns the entries relevant to the question (key, category, project, update date) and their linked facts as compiled text; build the answer yourself from these entries, do not make up what is not in them. Use `mode: "ai"` only when a model summary is really needed (it spends OpenCode Go quota).\n' +
      '2. When information, a preference, a decision, a project status or a working rule comes up that may still hold in later sessions, pass the relevant part of the conversation to `knowledge_memory_process` in a single call **without waiting**; do not wait for the user to say "remember". Pass facts you know for certain (name, address, IP, version, decision) in the same call via `facts[]`: they are written without going to the model; send the remaining narrative in `text`.\n' +
      '3. `knowledge_memory_process` evaluates the text with OpenCode Go: it extracts lasting facts and merges, updates or links them with existing entries; a fact without verbatim support in the text is not written (ungrounded). If the model is unavailable, memory is not changed at that moment; the text stays in the queue and is processed later (queued: true), do not resend it. Write a fact that must be stored right away with `facts[]` or `knowledge_memory_save`.\n' +
      '4. For a large task `knowledge_memory_context` gives a budgeted context (maxChars ≤ 8000). `knowledge_memory_list` is paginated (50 entries; continue with nextCursor). `knowledge_memory_save`, `knowledge_memory_update` and `knowledge_memory_delete` are for manual management.\n' +
      '5. A lasting behaviour rule (style, "always do it this way") is not a fact: write it with `knowledge_rule_add`. When a system/service is said to be shut down, removed or replaced by another, do not delete the entries of that system: retire them with `knowledge_memory_retire` (first with `preview: true`). An entry marked "RETIRED" in the context is the history of a system that no longer runs; do not present it as the current state.\n' +
      '6. Secrets (password, key, token) are never written to memory; they go to the Vault and are only referenced in memory as "Vault: <title>".\n' +
      '7. AT THE END OF EVERY TASK (before you finish the answer) save the following with a single `knowledge_memory_process` call: the important operations you performed (what, where, in which project), the decisions made and their rationale, errors you hit and how they were solved (as a tip of the form "doing X requires Y"), and any service/infrastructure state that changed. Work done outside ArnexBrain (local code, terminal commands, other tools) is included. Do not save routine reads or passing details.\n' +
      '8. Mutating operations and errors made through ArnexBrain tools are journaled automatically on the server and processed into memory in the background; you add the reason for the work and its context.\n\n' +
      "Knowledge documents: when a topic comes up (the design language, a project, a working rule), call `knowledge_search` first, then `knowledge_read` if needed. If you are in Claude Code and ~/.claude/" +
      MANIFEST_PATH +
      " is missing or knowledge_verify reports it stale, apply the `knowledge_install` plan: write only under ~/.claude, run no shell commands, and call `knowledge_verify` when done. Skill documents are also offered as prompts (/mcp__<server>__<slug>).",
    secrets: [],
    tools,
    links: {},
  };

  const text = (v: unknown) => JSON.stringify(v, null, 2);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  // Hybrid search over document chunks: Turkish-aware BM25 + semantic model, RRF; built on first use
  let docSearch: KnowledgeSearch | null = null;
  const searcher = () => (docSearch ??= new KnowledgeSearch(memory?.semantic ?? null));
  /** The best document chunks (at most 3) that match the question lexically (shown next to memory_ask/memory_context) */
  const documentExcerpts = async (question: string) => {
    const docs = await knowledge.list({ enabled: true }).catch(() => []);
    const hits = await searcher().chunks(docs, question).catch(() => []);
    return hits.filter((h) => h.lexicalRank !== null).slice(0, 3).map((h) => ({ slug: h.chunk.slug, section: h.chunk.header, excerpt: excerpt(h.chunk) }));
  };
  const wrap = (fn: BuiltinHandler): BuiltinHandler => async (input, ctx) => {
    try {
      return await fn(input, ctx);
    } catch (err) {
      if (err instanceof KnowledgeError || err instanceof MemoryError) return { ok: false, text: err.message };
      throw err;
    }
  };
  const manifestArg = (v: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    if (v && typeof v === 'object') {
      const src = ((v as Record<string, unknown>).docs && typeof (v as Record<string, unknown>).docs === 'object' ? (v as Record<string, unknown>).docs : v) as Record<string, unknown>;
      for (const [k, n] of Object.entries(src)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
    }
    return out;
  };

  /**
   * Key stored in the evidence metadata (immutable, non-secret field): not the raw client input but
   * the form stripped of secrets and shortened with the entry key rule
   */
  const metaKey = (v: unknown): string | null => memoryKeySlug(redactSecrets(str(v) ?? '').text) || null;
  /** Error text returned to the client: MemoryError as is, an unexpected error stripped of secrets and shortened */
  const failure = (err: unknown): string => (err instanceof MemoryError || err instanceof KnowledgeError ? err.message : `Unexpected error: ${redactSecrets((err as Error)?.message ?? String(err)).text.slice(0, 200)}`);

  /**
   * knowledge_memory_process facts[]: facts the client knows for certain are written like
   * knowledge_memory_save without calling the model (same validation, source mcp: the client is the
   * owner's agent). All of them are written in the context of a single piece of evidence (mcp-memory,
   * tool memory_process). A fact with a `quote` is not written unless the quote appears verbatim in the
   * text of the same call (normalized: NFC, Turkish folding, collapsed whitespace, surrounding
   * quotes/punctuation dropped; at least 12 characters). Facts that carry the same key in one call
   * (after shortening with the entry key rule) may contradict each other: it is unclear which one
   * holds, so none is written (the last one does not silently win). A result is returned per fact; if
   * one cannot be written the others continue. If none is written the evidence becomes `rejected`.
   */
  const writeFacts = async (facts: unknown[], source: string, actor: string) => {
    const ground = source.trim() ? normalizeQuote(source, false) : '';
    const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor, input: { facts }, meta: { tool: 'memory_process', facts: facts.length, keys: facts.map((f) => metaKey((f as Record<string, unknown> | null)?.key)) } });
    const results: Array<Record<string, unknown>> = [];
    const written: Array<{ key: string; text: string }> = [];
    // Entry key form of the explicit keys (same rule as memory.save); the ones that occur in more than one fact
    const slugOf = (item: unknown): string => {
      const k = item && typeof item === 'object' && !Array.isArray(item) ? str((item as Record<string, unknown>).key) : undefined;
      return k?.trim() ? memoryKeySlug(k) : '';
    };
    const seen = new Map<string, number>();
    for (const item of facts) { const k = slugOf(item); if (k) seen.set(k, (seen.get(k) ?? 0) + 1); }
    for (const [i, item] of facts.entries()) {
      const f = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
      const key = metaKey(f.key);
      const skip = (reason: string) => results.push({ i, ...(key ? { key } : {}), applied: false, reason });
      const slug = slugOf(item);
      if (slug && (seen.get(slug) ?? 0) > 1) { skip(`${seen.get(slug)} facts in the same call have the key '${key ?? slug}'; it is unclear which one holds, none was written. Resend as a single fact.`); continue; }
      const body = str(f.text) ?? '';
      if (!body.trim()) { skip('text is missing; fact not written.'); continue; }
      let quote: string | undefined;
      if (f.quote !== undefined && f.quote !== null) {
        const q = normalizeQuote(str(f.quote) ?? '');
        if (!ground) { skip('quote was given but there is no text to verify it against; fact not written.'); continue; }
        // A short quote only counts when it is the whole text (same rule as for model quotes)
        if (q.length < EVIDENCE_MIN && q !== normalizeQuote(source)) { skip(`evidence quote is too short (at least ${EVIDENCE_MIN} characters); fact not written.`); continue; }
        if (!ground.includes(q)) { skip('evidence quote is not in the text; fact not written.'); continue; }
        quote = redactSecrets(String(f.quote)).text.trim().replace(/\s+/g, ' ').slice(0, 300);
      }
      try {
        const r = await withWrite({ episodeId: ev?.id, actor }, () => memory.save(
          { text: body, key: str(f.key), category: str(f.category), project: str(f.project), tags: Array.isArray(f.tags) ? (f.tags as string[]) : undefined, pinned: typeof f.pinned === 'boolean' ? f.pinned : undefined },
          'mcp',
        ));
        written.push({ key: r.entry.key, text: r.entry.text });
        results.push({ i, applied: true, [r.created ? 'created' : 'updated']: true, id: r.entry.id, key: r.entry.key, category: r.entry.category, revision: r.entry.revision, replaced: r.replaced, ...(quote ? { quote } : {}) });
      } catch (err) {
        skip(err instanceof MemoryError ? err.message : `Could not write: ${redactSecrets((err as Error)?.message ?? String(err)).text.slice(0, 200)}`);
      }
    }
    if (ev && !written.length) await ev.reject(new Error(results.map((r) => String(r.reason ?? '')).join(' · ').slice(0, 280)));
    return { results, written, episodeId: ev?.id ?? null };
  };

  const handlers = new Map<string, BuiltinHandler>([
    [
      'search',
      wrap(async (input) => {
        const query = (str(input.query) ?? '').trim();
        const filter = { kind: str(input.kind), project: str(input.project), tag: str(input.tag), enabled: true };
        const summary = (d: Awaited<ReturnType<typeof knowledge.list>>[number]) => {
          const s = knowledge.summarize(d);
          return { slug: s.slug, title: s.title, kind: s.kind, description: s.description, project: s.project, tags: s.tags, version: s.version, bytes: s.bytes, files: s.fileCount, toInstructions: s.toInstructions, toFile: s.toFile, updatedAt: s.updatedAt };
        };
        if (!query) {
          const items = (await knowledge.list(filter)).map(summary);
          return { ok: true, text: text({ total: items.length, items, note: 'Use knowledge_read {slug} for the body.' }) };
        }
        // Hybrid search at chunk level; returns the best matching section and a short excerpt. The
        // exact substring match (code fragments, addresses) is kept too: appended when the hybrid result lacks it
        const docs = await knowledge.list(filter);
        const bySlug = new Map(docs.map((d) => [d.slug, d]));
        const hits = await searcher().docs(docs, query);
        const literal = await knowledge.list({ ...filter, q: query });
        const seen = new Set(hits.map((h) => h.slug));
        const items = [
          ...hits.map((h) => ({ ...summary(bySlug.get(h.slug)!), match: { section: h.best.chunk.header, excerpt: excerpt(h.best.chunk), lexical: h.best.lexicalRank !== null, semantic: h.best.semanticRank !== null } })),
          ...literal.filter((d) => !seen.has(d.slug)).map((d) => ({ ...summary(d), match: { section: d.title, excerpt: '', lexical: true, semantic: false } })),
        ];
        return { ok: true, text: text({ total: items.length, items, note: 'Order: word match (Turkish-aware) + semantic similarity (chunk level). match shows the best matching section; use knowledge_read {slug} for the body.' }) };
      }),
    ],
    [
      'read',
      wrap(async (input) => {
        const d = await knowledge.get(str(input.slug) ?? '');
        if (!d.enabled) return { ok: false, text: `'${d.slug}' is disabled` };
        const parts = [`# ${d.title}`, `slug: ${d.slug} · kind: ${d.kind} · version: ${d.version}${d.project ? ` · project: ${d.project}` : ''}`, '', d.body.trim()];
        if (input.files === true && d.files.length) for (const f of d.files) parts.push('', `---`, `## ${f.path}`, '', f.body.trim());
        else if (d.files.length) parts.push('', `(Attached files: ${d.files.map((f) => f.path).join(', ')} — fetch with files=true)`);
        return { ok: true, text: parts.join('\n') };
      }),
    ],
    [
      'memory_process',
      wrap(async (input, ctx) => {
        const raw = str(input.text) ?? '';
        const trimmed = raw.trim();
        const facts = Array.isArray(input.facts) ? (input.facts as unknown[]) : [];
        if (input.facts !== undefined && !Array.isArray(input.facts)) return { ok: false, text: 'facts must be an array' };
        if (!trimmed && !facts.length) return { ok: false, text: 'Pass text to process or facts to write (at least one is required)' };
        // Checks come before any write: a call that exceeds the limit or cannot be processed writes no fact
        if (facts.length > FACTS_MAX) return { ok: false, text: `facts takes at most ${FACTS_MAX} facts (${facts.length} given); nothing was written, send the rest in a separate call.` };
        if (trimmed && !memoryAi) return { ok: false, text: 'The OpenCode Go memory service is not enabled on this server; write certain facts with facts[] or knowledge_memory_save' };
        if (trimmed.length > INGEST_MAX_CHARS) return { ok: false, text: 'Send the text in chunks of at most 12,000 characters.' };
        const actor = ctx.clientId ?? 'mcp';
        // Facts the client knows for certain are written before the model runs; they are shown in the prompt so the model does not propose them again
        const written = facts.length ? await writeFacts(facts, raw, actor) : null;
        const factsOut = written ? { facts: written.results, ...(written.episodeId ? { factsEpisodeId: written.episodeId } : {}) } : {};
        if (!trimmed || !memoryAi) {
          const n = written!.written.length;
          return { ok: n > 0, text: text({ ...factsOut, note: `${n}/${facts.length} facts written without calling the model.${n < facts.length ? ' The reason for each unwritten fact is in facts[].reason.' : ''}` }) };
        }
        const clientFacts = written?.written.length ? { clientFacts: written.written } : {};
        // Storage v3: the text is first written to the queue as evidence; if the model cannot process it, it is reprocessed later.
        // If the masked body exceeds 12,000 characters it is not queued (enqueueIngest returns null) and the text is processed right away
        const s = await memory.storage();
        let queued: Awaited<ReturnType<typeof enqueueIngest>> = null;
        try {
          queued = s ? await enqueueIngest(s, trimmed, actor, written?.written.length ? { clientKeys: written.written.map((f) => f.key), ...(written.episodeId ? { factsEpisode: written.episodeId } : {}) } : {}).catch((err: Error) => { throw new MemoryError(`Could not write the evidence record; the text was not processed (${err.message}).`, 502); }) : null;
          if (!queued || !s) return { ok: true, text: text({ ...(await memoryAi.process(raw, false, undefined, undefined, clientFacts)), ...factsOut }) };
        } catch (err) {
          // If facts were written their results must not be lost: they are returned together with why the text was not processed
          if (written) return { ok: false, text: text({ ...factsOut, error: failure(err), note: 'facts[] results stand; text was not processed, resend it.' }) };
          throw err;
        }
        // Lease: if the same input is being processed elsewhere right now (or is waiting for a retry) it is not processed a second time
        if (!(await claimIngest(s, queued.id))) {
          return { ok: true, text: text({ mode: 'fallback', model: null, redacted: false, actions: [], episodeId: queued.id, queued: true, note: 'The same text is already waiting in the queue or being processed right now; it was not processed a second time and will be processed when its turn comes.', ...factsOut }) };
        }
        let result: Awaited<ReturnType<typeof memoryAi.process>>;
        let deferred = false;
        try {
          result = await withWrite({ episodeId: queued.id, inputs: [queued.id], actor }, () => memoryAi.process(raw, false, undefined, undefined, clientFacts));
          // If a destructive proposal was deferred because it waits for an approver, the input does not count as finished: it is reprocessed later
          // The same goes for an action whose write failed (e.g. a transient Appwrite 503): the fact was not written, the text stays in the queue
          deferred = result.mode === 'ai' && result.actions.some((a) => a.deferred === true || a.retryable === true);
          // If the model could not process it the lease is released: once the input is older than 10 minutes it is reprocessed in the background
          await s.episodes.setState(queued.id, result.mode === 'ai' && !deferred ? { state: 'done' } : {}).catch(() => undefined);
        } catch (err) {
          await s.episodes.setState(queued.id, {}).catch(() => undefined);
          // If facts were written their results must not be lost: the text stays in the queue (lease released) and is reprocessed later
          if (written) return { ok: false, text: text({ ...factsOut, error: failure(err), episodeId: queued.id, queued: true, note: 'facts[] results stand; processing text failed, the text is in the queue and will be reprocessed later.' }) };
          throw err;
        } finally {
          releaseIngest(queued.id);
        }
        return { ok: true, text: text({ ...result, episodeId: queued.id, ...(result.mode !== 'ai' ? { queued: true, note: `${result.note ? `${result.note} ` : ''}The text is in the queue; it will be reprocessed when the model is available.` } : deferred ? { queued: true, note: `${result.note ? `${result.note} ` : ''}Some proposals could not be applied (waiting for an approver or the write failed); the text is in the queue and will be reprocessed later.` } : {}), ...factsOut }) };
      }),
    ],
    [
      'memory_ask',
      wrap(async (input, ctx) => {
        const started = Date.now();
        const question = (str(input.question) ?? '').trim();
        // The model runs only when explicitly requested: the default path makes no external call
        if (input.mode === 'ai') {
          if (!memoryAi) return { ok: false, text: 'The OpenCode Go memory service is not enabled on this server; call without mode (local)' };
          const result = await memoryAi.answer(question);
          void memory.trace('memory_ask', question, { mode: result.mode, model: result.model, keys: result.memoryKeys }, ctx, Date.now() - started);
          return { ok: true, text: text(result) };
        }
        if (!question) return { ok: false, text: 'The memory question cannot be empty' };
        if (question.length > 4000) return { ok: false, text: 'The memory question can be at most 4,000 characters.' };
        const safe = redactSecrets(question);
        const bundle = await memory.contextBundle(safe.text, 8000);
        const memoryKeys = bundle.entries.map((e) => e.key);
        const relatedKeys = bundle.related.map((e) => e.key).filter((k) => memoryKeys.includes(k));
        const documents = await documentExcerpts(safe.text);
        void memory.trace('memory_ask', safe.text, { mode: 'local', keys: memoryKeys }, ctx, Date.now() - started);
        return {
          ok: true,
          text: text({
            mode: 'local',
            model: null,
            answer: bundle.compiledText,
            memoryKeys,
            relatedKeys,
            conflicts: bundle.conflicts.map((c) => ({ key: c.key, relatedKey: c.related.key })),
            ...(documents.length ? { documents, documentsNote: 'Knowledge document sections that match the question (at most 3, excerpts); use knowledge_read {slug} for the full text.' } : {}),
            redacted: safe.redacted,
            note: memoryKeys.length
              ? 'No model was called: answer is the compiled form of the entries relevant to the question. Build the answer from these entries; say "not in memory" for anything they do not contain.'
              : 'No model was called; no entry relevant to this question was found in memory.',
          }),
        };
      }),
    ],
    [
      'memory_context',
      wrap(async (input, ctx) => {
        const started = Date.now();
        const question = str(input.question) ?? '';
        if (!question.trim()) return { ok: false, text: 'The context question cannot be empty' };
        const maxChars = typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) ? input.maxChars : 8000;
        const bundle = await memory.contextBundle(question, Math.max(1200, Math.min(8000, maxChars)));
        const memoryKeys = bundle.entries.map((e) => e.key);
        const relatedKeys = bundle.related.map((e) => e.key);
        const documents = await documentExcerpts(redactSecrets(question).text);
        void memory.trace('memory_context', question, { keys: memoryKeys, related: relatedKeys }, ctx, Date.now() - started);
        return { ok: true, text: text({ query: bundle.query, compiledText: bundle.compiledText, memoryKeys, relatedKeys, conflicts: bundle.conflicts.map((c) => ({ key: c.key, relatedKey: c.related.key })), ...(documents.length ? { documents } : {}), fingerprint: bundle.fingerprint }) };
      }),
    ],
    [
      'memory_save',
      wrap(async (input, ctx) => {
        // Metadata is immutable and not secret: the shortened (slug) form is written, not the client's raw key
        const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor: ctx.clientId ?? 'mcp', input, meta: { tool: 'memory_save', key: metaKey(input.key) } });
        const r = await withWrite({ episodeId: ev?.id, actor: ctx.clientId ?? 'mcp' }, () => memory.save(
          { text: str(input.text) ?? '', key: str(input.key), category: str(input.category), project: str(input.project), tags: input.tags as string[] | undefined, pinned: input.pinned as boolean | undefined },
          'mcp',
        )).catch(async (err: unknown) => { await ev?.reject(err); throw err; });
        return {
          ok: true,
          text: text({
            ...(ev ? { episodeId: ev.id } : {}),
            [r.created ? 'created' : 'updated']: true,
            id: r.entry.id,
            key: r.entry.key,
            category: r.entry.category,
            revision: r.entry.revision,
            replaced: r.replaced,
            note: r.created ? 'New entry; after this session it arrives with the instructions in every client.' : 'Existing entry updated; no duplicate was added.',
          }),
        };
      }),
    ],
    [
      'memory_update',
      wrap(async (input, ctx) => {
        const patch: Record<string, unknown> = {};
        for (const k of ['text', 'key', 'category', 'project', 'tags', 'pinned']) if (input[k] !== undefined) patch[k] = input[k];
        const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor: ctx.clientId ?? 'mcp', input, meta: { tool: 'memory_update', key: metaKey(input.id) } });
        const e = await withWrite({ episodeId: ev?.id, actor: ctx.clientId ?? 'mcp' }, () => memory.update(str(input.id) ?? '', patch, 'mcp')).catch(async (err: unknown) => { await ev?.reject(err); throw err; });
        return { ok: true, text: text({ updated: true, id: e.id, key: e.key, text: e.text, revision: e.revision, ...(ev ? { episodeId: ev.id } : {}) }) };
      }),
    ],
    [
      'memory_delete',
      wrap(async (input, ctx) => {
        const raw = input.ids;
        const ids = Array.isArray(raw) ? raw.map((v) => String(v)) : raw === undefined ? [] : [String(raw)];
        if (ids.length === 0) return { ok: false, text: 'Pass the ids or keys to delete' };
        const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor: ctx.clientId ?? 'mcp', input, meta: { tool: 'memory_delete' } });
        const r = await withWrite({ episodeId: ev?.id, actor: ctx.clientId ?? 'mcp' }, () => memory.removeMany(ids, 'mcp'));
        if (ev && !r.deleted.length) await ev.reject(new Error('No entry found to delete'));
        const linked = await knowledge.pruneMemoryLinks(r.deleted);
        return { ok: r.deleted.length > 0, text: text({ ...r, linkedDocsUpdated: linked.updated, ...(ev ? { episodeId: ev.id } : {}), note: r.missing.length ? 'The ones not found do not exist anyway.' : 'Entry moved to the trash; link tags in documents were removed (documents are not deleted).' }) };
      }),
    ],
    [
      'memory_retire',
      wrap(async (input, ctx) => {
        const raw = input.ids;
        const ids = Array.isArray(raw) ? raw.map((v) => String(v)) : raw === undefined ? [] : [String(raw)];
        const project = normalizeProject(str(input.project));
        if (!ids.length && !project) return { ok: false, text: 'Pass the entries via ids or project' };
        const back = input.undo === true;
        const since = str(input.since)?.trim() || new Date().toISOString().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(Date.parse(since))) return { ok: false, text: 'since must be in YYYY-MM-DD format' };
        const targets: MemoryEntry[] = [];
        const missing: string[] = [];
        const skipped: Array<{ key: string; reason: string }> = [];
        for (const id of ids.slice(0, 50)) {
          const e = await memory.get(id).catch(() => null);
          if (!e || isArchived(e)) missing.push(id);
          else if (!targets.some((t) => t.id === e.id)) targets.push(e);
        }
        if (project) {
          for (const e of await memory.all()) {
            if (e.project?.toLocaleLowerCase('tr') !== project.toLocaleLowerCase('tr') || targets.some((t) => t.id === e.id)) continue;
            if (e.pinned) skipped.push({ key: e.key, reason: 'pinned entry; pass it explicitly via ids if needed' });
            else targets.push(e);
          }
        }
        const change = targets.filter((e) => {
          if (back ? isPassive(e) : !isPassive(e)) return true;
          skipped.push({ key: e.key, reason: back ? 'already active' : 'already retired' });
          return false;
        }).slice(0, 50);
        if (input.preview === true || !change.length) {
          return { ok: change.length > 0, text: text({ preview: input.preview === true, [back ? 'willActivate' : 'willRetire']: change.map((e) => ({ key: e.key, project: e.project, text: e.text.slice(0, 160) })), skipped, missing, note: change.length ? 'Call again without preview to apply.' : 'No entry would change.' }) };
        }
        const ev = await memory.evidence({ kind: 'mcp-memory', source: 'mcp', actor: ctx.clientId ?? 'mcp', input, meta: { tool: 'memory_retire' } });
        const done = await withWrite({ episodeId: ev?.id, actor: ctx.clientId ?? 'mcp' }, async () => {
          let cause: string | null = null;
          if (!back) {
            const given = str(input.cause)?.trim();
            if (given) cause = (await memory.get(given)).key;
            else {
              const reason = str(input.reason)?.trim();
              if (!reason) throw new MemoryError('A reason describing the closure or the key of an existing closure entry (cause) is required');
              const projects = [...new Set(change.map((e) => e.project))];
              cause = (await memory.save({ text: reason, category: 'decision', project: projects.length === 1 ? projects[0] : null }, 'mcp')).entry.key;
            }
          }
          const keys: string[] = [];
          for (const e of change) {
            const tags = back ? withoutPassive(e.tags) : withPassive(e.tags, since, cause);
            if (tags.length > 20) { skipped.push({ key: e.key, reason: 'tag limit (20) reached' }); continue; }
            keys.push((await memory.update(e.id, { tags }, 'mcp')).key);
          }
          return { cause, keys };
        }).catch(async (err: unknown) => { await ev?.reject(err); throw err; });
        return { ok: done.keys.length > 0, text: text({ [back ? 'activated' : 'retired']: done.keys, ...(done.cause ? { cause: done.cause } : {}), since: back ? undefined : since, skipped, missing, ...(ev ? { episodeId: ev.id } : {}), note: back ? 'The entries are active again; they can rank at the top of search and are included in the instructions.' : 'The entries were not deleted: search returns them marked RETIRED and they are left out of the instructions; after a few days the brain reduces the long ones to a short history (the original text stays in the version history).' }) };
      }),
    ],
    [
      'memory_list',
      wrap(async (input) => {
        // The cursor is the start position in the sorted list (pinned first, then newest)
        const rawCursor = str(input.cursor)?.trim() ?? '';
        if (rawCursor && !/^\d{1,9}$/.test(rawCursor)) return { ok: false, text: 'Invalid cursor: pass the nextCursor value of the previous call unchanged or leave it empty' };
        const offset = rawCursor ? Number(rawCursor) : 0;
        const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.max(1, Math.min(LIST_PAGE_MAX, Math.floor(input.limit))) : LIST_PAGE;
        const all = await memory.list({ q: str(input.query), category: str(input.category), project: str(input.project), tag: str(input.tag) });
        const stats = await memory.stats();
        const page = all.slice(offset, offset + limit);
        const next = offset + page.length < all.length ? String(offset + page.length) : null;
        const partial = page.length < all.length;
        return {
          ok: true,
          text: text({
            total: all.length,
            of: stats.total,
            count: page.length,
            cursor: String(offset),
            nextCursor: next,
            partial,
            items: page.map((e) => ({ key: e.key, text: e.text, category: e.category, project: e.project, tags: e.tags, pinned: e.pinned, revision: e.revision, updatedAt: e.updatedAt, id: e.id })),
            note: (!page.length && all.length
              ? `The cursor (${offset}) is past the end of the list; there are ${all.length} matching entries, call again from the start without cursor. `
              : partial
                ? `PARTIAL PAGE: entries ${offset + 1}–${offset + page.length} of ${all.length} matching. ${next ? `Call again with cursor: "${next}" for the rest. ` : 'This is the last page. '}`
                : '') + 'Use knowledge_memory_update to correct and knowledge_memory_delete to remove (the key is enough).',
          }),
        };
      }),
    ],
    [
      'rule_add',
      wrap(async (input) => {
        const body = str(input.text) ?? '';
        const slug = str(input.slug);
        if (slug) {
          const d = await knowledge.append(slug, body, 'mcp');
          return { ok: true, text: text({ appended: true, slug: d.slug, version: d.version }) };
        }
        const title = str(input.title) ?? '';
        if (!title) return { ok: false, text: 'title is required for a new rule document (or pass slug for an existing document)' };
        const d = await knowledge.create({ title, kind: 'memory', body, project: str(input.project), tags: input.tags as string[] | undefined, toInstructions: true, toFile: false }, 'mcp');
        return { ok: true, text: text({ created: true, slug: d.slug, note: 'Arrives as an instruction in new sessions; for Claude Code the CLAUDE.md block is refreshed with knowledge_install.' }) };
      }),
    ],
    [
      'update',
      wrap(async (input) => {
        const slug = str(input.slug) ?? '';
        const patch: Record<string, unknown> = {};
        for (const k of ['title', 'kind', 'description', 'body', 'tags', 'project', 'toInstructions', 'toFile', 'enabled']) if (input[k] !== undefined) patch[k] = input[k];
        const existing = await knowledge.get(slug).catch(() => null);
        if (!existing) {
          if (!patch.title || !patch.body) return { ok: false, text: `'${slug}' does not exist; pass title, kind and body to create it` };
          const d = await knowledge.create({ slug, title: String(patch.title), kind: String(patch.kind ?? 'note'), body: String(patch.body), description: str(patch.description), tags: patch.tags as string[] | undefined, project: str(patch.project), toInstructions: patch.toInstructions as boolean | undefined, toFile: patch.toFile as boolean | undefined, enabled: patch.enabled as boolean | undefined }, 'mcp');
          return { ok: true, text: text({ created: true, slug: d.slug, version: d.version }) };
        }
        const d = await knowledge.update(slug, patch, 'mcp');
        return { ok: true, text: text({ updated: true, slug: d.slug, version: d.version, versionChanged: d.version !== existing.version }) };
      }),
    ],
    [
      'delete',
      wrap(async (input) => {
        const slug = str(input.slug) ?? '';
        await knowledge.remove(slug, 'mcp');
        return { ok: true, text: text({ trashed: true, slug, note: 'Document moved to the trash; restore it from panel → Knowledge → Trash.' }) };
      }),
    ],
    [
      'install',
      wrap(async (input) => {
        const client = input.client === 'claude' || input.client === 'codex' ? input.client as InstallTarget : 'auto';
        const plan = await knowledge.installPlan(manifestArg(input.manifest), client);
        return { ok: true, text: text(plan) };
      }),
    ],
    [
      'verify',
      wrap(async (input) => {
        const r = await knowledge.verify(manifestArg(input.manifest));
        return { ok: true, text: text({ ...r, note: r.upToDate ? 'The install is up to date.' : 'Some documents are missing or stale: apply the knowledge_install plan.' }) };
      }),
    ],
  ]);

  const prompts = async (): Promise<McpPrompt[]> => {
    const docs = (await knowledge.all()).filter((d) => d.enabled && d.kind !== 'memory');
    const out: McpPrompt[] = docs.map((d) => ({
      name: d.slug,
      title: d.title,
      description: (d.description || d.title).slice(0, 500),
      messages: async () => {
        const full = await knowledge.get(d.slug);
        const extra = full.files.length ? '\n\n' + full.files.map((f) => `---\n## ${f.path}\n\n${f.body.trim()}`).join('\n\n') : '';
        return [{ role: 'user', text: `${renderSkillMd(full)}${extra}\n\nApply the guide above for the whole of this task.` }];
      },
    }));
    out.push({
      name: 'install',
      title: 'ArnexBrain knowledge install',
      description: 'Installs or updates ArnexBrain\'s capabilities and general working rules in the instruction file of the selected Claude or Codex client; project information is not written (no shell commands; the client writes the files).',
      messages: async () => [
        {
          role: 'user',
          text:
            `Run the ArnexBrain knowledge install:\n1. Read ~/.claude/${MANIFEST_PATH} if it exists; pass its docs object as manifest to the knowledge_install tool, otherwise call it empty.\n` +
            `2. Apply the returned plan: write only under ~/.claude and run no shell command at all. Write each write in files[] with its content and remove each delete; in CLAUDE.md replace what is between the markers with claudeMd.content (append at the end if there are no markers, do not touch anything outside the block); write ${MANIFEST_PATH} with manifest.content.\n` +
            `3. Call the knowledge_verify tool with the docs object of the manifest you wrote and report the result briefly; skills and rules are picked up in a new session.`,
        },
      ],
    });
    return out;
  };

  const resources = async (): Promise<McpResource[]> => {
    const docs = (await knowledge.all()).filter((d) => d.enabled);
    return docs.map((d) => ({
      uri: `${RESOURCE_PREFIX}${d.slug}`,
      name: d.slug,
      title: d.title,
      description: `${d.kind} · v${d.version}${d.project ? ` · ${d.project}` : ''} · ${(d.description || d.title).slice(0, 200)}`,
      mimeType: 'text/markdown',
      read: async () => {
        const full = await knowledge.get(d.slug);
        return renderSkillMd(full);
      },
    }));
  };

  /** Generated on every initialize: the long-term memory table first, then the rule documents, the status last */
  const instructions = async (): Promise<string> => {
    const [mem, rules, backup] = await Promise.all([memory.instructionsText(), knowledge.instructionsText(), status?.backupLine?.().catch(() => null) ?? null]);
    const parts: string[] = [];
    parts.push(mem ? `### Long-term memory\n${mem}` : '### Long-term memory\n(No entries yet. When lasting information comes up, write it with knowledge_memory_process.)');
    if (rules) parts.push(`### Rules\n${rules}`);
    // Data safety status: age of the local on-server backup (pass it on if the user asks)
    if (backup) parts.push(`### Status\n${backup}`);
    return parts.join('\n\n');
  };

  return { manifest, handlers, prompts, resources, instructions };
}
