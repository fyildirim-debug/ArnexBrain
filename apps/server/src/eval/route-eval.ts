/**
 * Local tool finder measurement: ranks the labelled requests in eval/route-cases.json against the
 * real tool catalog (builtin skills + skills/*\/skill.json) and prints top-1, top-5 and clear-decision
 * (the case where brain_route runs the tool itself) accuracy. First lexical only, then hybrid
 * (lexical + e5, RRF k=60) if the semantic model can be loaded. It runs no tool and writes nothing to runtime/.
 *
 *   pnpm route:eval                      # model directory: ARNEX_MODEL_DIR or HF_HOME
 *   ARNEX_SEMANTIC=off pnpm route:eval      # lexical only
 *   pnpm route:eval --gate               # exit code 1 if below eval/baseline.json (CI)
 */
import fs from 'node:fs';
import path from 'node:path';

process.env.ARNEX_MASTER_KEY ??= 'eval-master-key-eval-master-key-0123456789';

interface Case { q: string; accept: string[]; kind: string }

const { config } = await import('../config.js');
const { manifestSchema } = await import('../skills/manifest.js');
const { vaultSkill } = await import('../vault/skill.js');
const { knowledgeSkill } = await import('../knowledge/skill.js');
const { imageSkill } = await import('../image/skill.js');
const { webSkill } = await import('../web/skill.js');
const { ToolIndex, localDecision, rankTools, toolCard } = await import('../routing/candidates.js');
const { SemanticMemoryIndex, semanticEnabled } = await import('../memory/vector.js');
const { redactText } = await import('../redact.js');
const { checkGate, loadBaseline, reportGate } = await import('./gate.js');

// The catalog is built from manifests (registry.load would copy the script directories to runtime/)
const stub = {} as never;
const manifests = [vaultSkill(stub).manifest, knowledgeSkill(stub, stub).manifest, imageSkill(stub).manifest, webSkill(stub).manifest];
for (const dir of fs.readdirSync(config.skillsDir, { withFileTypes: true })) {
  const file = path.join(config.skillsDir, dir.name, 'skill.json');
  if (dir.isDirectory() && fs.existsSync(file)) manifests.push(manifestSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))));
}
const cards = manifests.flatMap((m) => m.tools.map((t) => toolCard(`${m.name}_${t.name}`, m.title, t)));
const index = new ToolIndex(cards);
const names = new Set(cards.map((c) => c.name));

const data = JSON.parse(fs.readFileSync(path.join(config.serverRoot, 'eval', 'route-cases.json'), 'utf8')) as { cases: Case[] };
for (const c of data.cases) for (const a of c.accept) if (!names.has(a)) throw new Error(`Label not in the catalog: ${a} (${c.q})`);
const kinds = [...new Set(data.cases.map((c) => c.kind))];
const results: Record<string, Record<string, number> | undefined> = {};
const pct = (n: number, d: number) => `${d ? ((100 * n) / d).toFixed(1) : '0.0'}%`.padStart(6);

async function run(label: string, embed?: (kind: 'query' | 'passage', text: string, id?: string, version?: string) => Promise<ArrayLike<number>>): Promise<void> {
  const rows: Array<{ kind: string; top1: boolean; top5: boolean; clear: boolean; clearOk: boolean }> = [];
  let mode = '';
  const started = Date.now();
  for (const c of data.cases) {
    const request = redactText(c.q).slice(0, 4000); // same preprocessing as brain_route
    const ranking = await rankTools(request, index, { embed });
    mode = ranking.mode;
    // Tools that match on no path (appended at the end in catalog order) do not count as hits
    const top = ranking.ranked.filter((r) => r.lexicalRank !== null || r.semanticRank !== null).slice(0, 5).map((r) => r.name);
    const decision = localDecision(request, index);
    rows.push({ kind: c.kind, top1: c.accept.includes(top[0] ?? ''), top5: top.some((n) => c.accept.includes(n)), clear: !!decision?.clear, clearOk: !!decision?.clear && c.accept.includes(decision.choice) });
  }
  const count = (list: typeof rows, f: (r: (typeof rows)[number]) => boolean) => list.filter(f).length;
  const clear = rows.filter((r) => r.clear);
  const share = (n: number, d: number) => (d ? (100 * n) / d : Number.NaN);
  results[embed ? 'semantic' : 'lexical'] = { top1: share(count(rows, (r) => r.top1), rows.length), top5: share(count(rows, (r) => r.top5), rows.length), clearAccuracy: share(count(clear, (r) => r.clearOk), clear.length) };
  console.log(`${label.padEnd(7)} (${mode}) top-1 ${pct(count(rows, (r) => r.top1), rows.length)}  top-5 ${pct(count(rows, (r) => r.top5), rows.length)}  clear decisions ${clear.length}/${rows.length}, accuracy ${pct(count(clear, (r) => r.clearOk), clear.length)}  ~${Math.round((Date.now() - started) / rows.length)} ms/request`);
  for (const k of kinds) {
    const set = rows.filter((r) => r.kind === k);
    console.log(`${''.padEnd(7)}   ${k.padEnd(6)} top-1 ${pct(count(set, (r) => r.top1), set.length)}  top-5 ${pct(count(set, (r) => r.top5), set.length)}  (${set.length})`);
  }
}

console.log(`Tool finder measurement: ${cards.length} tools, ${data.cases.length} labelled requests`);
await run('lexical');
if (!semanticEnabled()) console.log('hybrid  skipped: ARNEX_SEMANTIC=off');
else {
  // Card vectors are kept in the process only (not written to disk)
  const semantic = new SemanticMemoryIndex(null);
  const ready = await semantic.embed('query', 'warm-up').then(() => null, (err: Error) => err.message);
  if (ready) console.log(`hybrid  skipped: could not load the semantic model (${ready})`);
  else await run('hybrid', (kind, text, id, version) => semantic.embed(kind, text, id, version));
}
if (process.argv.includes('--gate')) {
  const baseline = loadBaseline(config.serverRoot);
  reportGate('tool finder', checkGate(results, baseline.route, baseline.tolerance));
}
