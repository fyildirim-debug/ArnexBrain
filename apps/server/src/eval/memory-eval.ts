/**
 * Memory retrieval measurement: synthetic data. The ~60 facts in eval/memory-cases.json are written to a
 * temporary SqliteStore; the questions are measured first with lexical search only (BM25, Turkish-aware
 * analyzer), then, if the semantic model can be loaded, with hybrid search (e5 + BM25, weighted RRF).
 * No model calls, no live data, and nothing is written to the store or to runtime/.
 *
 *   pnpm memory:eval                      # model directory: ARNEX_MODEL_DIR or HF_HOME
 *   ARNEX_SEMANTIC=off pnpm memory:eval      # lexical only
 *   pnpm memory:eval --gate               # exit code 1 if below eval/baseline.json (CI)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ARNEX_MASTER_KEY ??= 'eval-master-key-eval-master-key-0123456789';

interface Fact { key: string; text: string; category: string; project: string | null; tags: string[] }
interface Case { q: string; keys: string[]; kind: string }

const { config } = await import('../config.js');
const { SqliteStore } = await import('../store/sqlite.js');
const { MemoryService } = await import('../memory/service.js');
const { measure } = await import('../memory/eval.js');
const { semanticEnabled } = await import('../memory/vector.js');
const { checkGate, loadBaseline, reportGate } = await import('./gate.js');

const file = path.join(config.serverRoot, 'eval', 'memory-cases.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: string; facts: Fact[]; cases: Case[] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-mem-eval-'));
const store = new SqliteStore(path.join(dir, 'store.db'));
await store.init();
// Vectors are not written to disk: the measurement does not touch the live cache
const memory = new MemoryService(store, { vectorPath: null });
for (const f of data.facts) await memory.save({ text: f.text, key: f.key, category: f.category, project: f.project, tags: f.tags }, 'eval');

const now = new Date().toISOString();
const answerable = data.cases.filter((c) => c.keys.length);
const unanswerable = data.cases.filter((c) => !c.keys.length);
const kinds = [...new Set(answerable.map((c) => c.kind))];
const toEval = (list: Case[]) => list.map((c, i) => ({ id: String(i), question: c.q, keys: c.keys, source: 'panel' as const, createdAt: now }));

const results: Record<string, Record<string, number> | undefined> = {};

async function run(label: string, semantic: boolean, arm = semantic ? 'semantic' : 'lexical'): Promise<void> {
  const all = await measure(memory, toEval(answerable), { semantic });
  results[arm] = { recall5: all.recall5, mrr: all.mrr, inContext: all.inContext };
  const rows = [`${label.padEnd(8)} all         recall@5 ${all.recall5.toFixed(1).padStart(5)}%  MRR ${all.mrr.toFixed(3)}  in context ${all.inContext.toFixed(1)}%  (${all.valid} questions)`];
  for (const kind of kinds) {
    const r = await measure(memory, toEval(answerable.filter((c) => c.kind === kind)), { semantic });
    rows.push(`${''.padEnd(8)} ${kind.padEnd(11)} recall@5 ${r.recall5.toFixed(1).padStart(5)}%  MRR ${r.mrr.toFixed(3)}  (${r.valid})`);
  }
  let empty = 0;
  for (const c of unanswerable) if (!(await memory.contextFor(c.q, 8000, { semantic })).length) empty++;
  rows.push(`${''.padEnd(8)} unanswerable empty context ${empty}/${unanswerable.length} (in hybrid search the semantic arm always brings candidates)`);
  console.log(rows.join('\n'));
  if (process.argv.includes('--misses')) for (const m of all.misses) console.log(`  ✗ ${m.question} → expected ${m.expected}; got ${m.got.join(', ') || '(empty)'}`);
}

console.log(`Memory measurement ${data.version}: ${data.facts.length} facts, ${answerable.length} answerable + ${unanswerable.length} unanswerable questions (no model calls)`);
const semanticReady = !semanticEnabled() ? 'ARNEX_SEMANTIC=off' : await memory.semantic.embed('query', 'warm-up').then(() => null, (err: Error) => err.message);
await run('lexical', false);
if (semanticReady) console.log(`hybrid   skipped: ${semanticReady === 'ARNEX_SEMANTIC=off' ? semanticReady : `could not load the semantic model (${semanticReady})`}`);
else await run('hybrid', true);

// Search hints (memory/hints.ts): the same questions with hints of the kind the brain would write (eval/memory-hints.json)
const hintsFile = JSON.parse(fs.readFileSync(path.join(config.serverRoot, 'eval', 'memory-hints.json'), 'utf8')) as { hints: Record<string, string[]> };
for (const e of await memory.all()) if (hintsFile.hints[e.key]) memory.hints.set(e, hintsFile.hints[e.key]!);
await run('lex+hint', false, 'lexicalHints');
if (!semanticReady) await run('hyb+hint', true, 'semanticHints');
fs.rmSync(dir, { recursive: true, force: true });
if (process.argv.includes('--gate')) {
  const baseline = loadBaseline(config.serverRoot);
  reportGate('memory', checkGate(results, baseline.memory, baseline.tolerance));
}
