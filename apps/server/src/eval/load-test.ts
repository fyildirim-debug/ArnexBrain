/**
 * Load test ("load test with 100k synthetic chunks, p50 < 50 ms"). No model, no network:
 * the lexical arm measures the real BM25 index (MemoryIndex + prefix-5 analyzer), the semantic arm
 * measures brute-force cosine over random unit vectors of the real size (bge-m3: 1024). The semantic
 * model's own time (query embedding) is not part of the measurement; it is constant per query and independent of the entry count.
 *
 *   pnpm memory:load                 # 100,000 chunks
 *   ARNEX_LOAD_N=20000 pnpm memory:load # the first step of the vector ladder
 *   pnpm memory:load --gate          # exit code 1 if the two-stage search misses the target
 */
import { ProjectedIndex } from '../memory/ann.js';
import { MemoryIndex } from '../memory/retrieval.js';
import type { MemoryEntry } from '../memory/service.js';
import { analyze } from '../search/analyzer.js';

const N = Number(process.env.ARNEX_LOAD_N ?? 100_000);
const DIM = 1024;
const QUERIES = 50;
const TARGET_P50_MS = 50;

// Deterministic pseudo-random (the same corpus on every run)
let seed = 42;
const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) >>> 0) / 2 ** 32);
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;

const NOUNS = ['server', 'backup', 'domain', 'certificate', 'database', 'mailbox', 'channel', 'project', 'panel', 'key', 'invoice', 'subscription', 'repository', 'branch', 'user', 'theme', 'entry', 'model', 'budget', 'log'];
const VERBS = ['installed', 'moved', 'updated', 'deleted', 'backed up', 'renewed', 'verified', 'connected', 'closed', 'opened'];
const NAMES = ['acme', 'globex', 'myserver', 'appwrite', 'postgres', 'redis', 'nginx', 'dokploy', 'cloudflare', 'grafana', 'traefik', 'arnexbrain'];

function sentence(i: number): string {
  return `${pick(NAMES)} ${pick(NOUNS)} ${pick(VERBS)}; ${pick(NOUNS)} ${pick(VERBS)} on ${pick(NAMES)} (${2020 + (i % 7)}-0${1 + (i % 9)}-1${i % 10}).`;
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const fmt = (ms: number) => `${ms.toFixed(1)} ms`;

console.log(`Load test: ${N.toLocaleString('en-US')} synthetic chunks, ${QUERIES} queries, target p50 < ${TARGET_P50_MS} ms`);

// Lexical arm
let t = performance.now();
const entries: MemoryEntry[] = Array.from({ length: N }, (_, i) => ({ id: `k${i}`, key: `k${i}`, text: sentence(i), category: 'fact', project: pick(NAMES), tags: [], pinned: false, source: 'load', revision: 1, createdAt: '2026-09-25T00:00:00Z', updatedAt: '2026-09-25T00:00:00Z' }));
const index = new MemoryIndex(entries, analyze);
const buildMs = performance.now() - t;
const queries = Array.from({ length: QUERIES }, () => `when was the ${pick(NAMES)} ${pick(NOUNS)} ${pick(VERBS)}`);
const lexical: number[] = [];
for (const q of queries) {
  t = performance.now();
  index.rank(q, 50);
  lexical.push(performance.now() - t);
}
console.log(`lexical  index ${fmt(buildMs)} · query p50 ${fmt(pct(lexical, 50))} · p95 ${fmt(pct(lexical, 95))}`);

// Semantic arm: a single contiguous Float32Array (N × 1024), brute-force dot product (cosine for unit vectors)
t = performance.now();
const matrix = new Float32Array(N * DIM);
// Real embeddings cluster: vectors are generated around 400 centers with noise (unit length)
const CENTERS = 400;
const centers = Array.from({ length: CENTERS }, () => Float32Array.from({ length: DIM }, () => rand() - 0.5));
for (let i = 0; i < N; i++) {
  const c = centers[i % CENTERS]!;
  let norm = 0;
  for (let d = 0; d < DIM; d++) { const v = c[d]! + 0.9 * (rand() - 0.5); matrix[i * DIM + d] = v; norm += v * v; }
  norm = Math.sqrt(norm);
  for (let d = 0; d < DIM; d++) matrix[i * DIM + d]! /= norm;
}
const fillMs = performance.now() - t;
const dense: number[] = [];
const exactTop: string[][] = [];
// Queries are made by adding noise to a vector from the corpus (not an exact copy)
const queryVecs = Array.from({ length: QUERIES }, (_, q) => {
  const at = (q * 7919) % N;
  const v = new Float32Array(DIM);
  let norm = 0;
  for (let d = 0; d < DIM; d++) { v[d] = matrix[at * DIM + d]! + 0.02 * (rand() - 0.5); norm += v[d]! * v[d]!; }
  norm = Math.sqrt(norm);
  for (let d = 0; d < DIM; d++) v[d]! /= norm;
  return v;
});
for (let q = 0; q < QUERIES; q++) {
  const query = queryVecs[q]!;
  t = performance.now();
  const top: Array<[number, number]> = [];
  let floor = -Infinity;
  for (let i = 0; i < N; i++) {
    let s = 0;
    const base = i * DIM;
    for (let d = 0; d < DIM; d++) s += matrix[base + d]! * query[d]!;
    if (top.length < 50 || s > floor) {
      top.push([i, s]);
      if (top.length > 50) { top.sort((a, b) => b[1] - a[1]); top.length = 50; floor = top[49]![1]; }
    }
  }
  dense.push(performance.now() - t);
  exactTop.push(top.sort((a, b) => b[1] - a[1]).slice(0, 10).map(([i]) => `k${i}`));
}
console.log(`semantic ${(N * DIM * 4 / 2 ** 20).toFixed(0)} MB of vectors (fill ${fmt(fillMs)}) · brute force p50 ${fmt(pct(dense, 50))} · p95 ${fmt(pct(dense, 95))}`);
const brute = pct(lexical, 50) + pct(dense, 50);
console.log(`total    p50 with brute force ≈ ${fmt(brute)} → ${brute < TARGET_P50_MS ? 'on target' : 'target missed'}`);

// Two-stage search (ann.ts): projection index, query p50 and top-10 recall (relative to brute force)
t = performance.now();
const ann = new ProjectedIndex(DIM);
for (let i = 0; i < N; i++) ann.set(`k${i}`, matrix.subarray(i * DIM, i * DIM + DIM));
const annBuild = performance.now() - t;
const annMs: number[] = [];
let hit = 0;
for (let q = 0; q < QUERIES; q++) {
  t = performance.now();
  const got = ann.search(queryVecs[q]!, 10);
  annMs.push(performance.now() - t);
  const want = new Set(exactTop[q]);
  hit += got.filter((g) => want.has(g.id)).length;
}
const recall = (100 * hit) / (QUERIES * 10);
const staged = pct(lexical, 50) + pct(annMs, 50);
console.log(`two-stage index ${fmt(annBuild)} · query p50 ${fmt(pct(annMs, 50))} · p95 ${fmt(pct(annMs, 95))} · top-10 recall ${recall.toFixed(1)}%`);
console.log(`total    p50 with two stages ≈ ${fmt(staged)} → ${staged < TARGET_P50_MS && recall >= 95 ? 'ON TARGET' : 'TARGET MISSED'}`);
if (process.argv.includes('--gate') && !(staged < TARGET_P50_MS && recall >= 95)) process.exitCode = 1;
