/**
 * Vector index: Float32Array memory format, lossless reading of old files, query LRU cache.
 * A fake pipeline instead of the model: a 4-dimensional vector derived from the characters of the text.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { rmTemp } from '../test/tmp.js';

const embedded: string[] = [];
const loaded: Array<{ id: string; opts: Record<string, unknown> }> = [];
const pooled: string[] = [];
vi.mock('@huggingface/transformers', () => ({
  env: {},
  pipeline: async (_task: string, id: string, opts: Record<string, unknown>) => async (text: string, o: { pooling: string }) => {
    if (!loaded.some((l) => l.id === id)) loaded.push({ id, opts });
    pooled.push(o.pooling);
    embedded.push(text);
    const v = new Float32Array(4);
    for (let i = 0; i < text.length; i++) v[i % 4]! += text.charCodeAt(i) / 1000;
    return { data: v };
  },
}));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-vector-'));
beforeAll(() => {
  // The vitest configuration turns the model off; this file turns it on with a fake model
  process.env.ARNEX_SEMANTIC = 'on';
  process.env.HF_HOME = dir;
});
afterAll(() => {
  process.env.ARNEX_SEMANTIC = 'off';
  rmTemp(dir);
});

const entry = (key: string, text: string) => ({ id: key, key, text, category: 'fact', project: null, tags: [], pinned: false, source: 'test', revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' });

describe('SemanticMemoryIndex', () => {
  it('vectors are Float32Array; query vectors sit in an LRU cache (256), the oldest drops out', async () => {
    const { SemanticMemoryIndex } = await import('./vector.js');
    const index = new SemanticMemoryIndex(null);
    const a = await index.embed('query', 'first question');
    expect(a).toBeInstanceOf(Float32Array);
    const calls = embedded.length;
    expect(await index.embed('query', 'first question')).toBe(a);
    expect(embedded.length).toBe(calls);
    for (let i = 0; i < 256; i++) await index.embed('query', `question ${i}`);
    expect(embedded.length).toBe(calls + 256);
    // "first question" is the oldest entry: it dropped out at the 257th distinct query and is embedded again
    await index.embed('query', 'first question');
    expect(embedded.length).toBe(calls + 257);
    // The most recently used one stays
    await index.embed('query', 'question 255');
    expect(embedded.length).toBe(calls + 257);
  });

  it('reads an old-format file without loss; a corrupt vector is skipped and recomputed from the text', async () => {
    // The old file is an e5 file: it is read with the e5 profile
    process.env.ARNEX_EMBED_MODEL = 'e5-small';
    onTestFinished(() => { delete process.env.ARNEX_EMBED_MODEL; });
    const { SemanticMemoryIndex } = await import('./vector.js');
    const file = path.join(dir, 'vectors', 'memory-e5.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The format the previous version wrote: number[] → Float32Array bytes → base64
    const old = [0.25, -0.5, 0.125, 1];
    const b64 = Buffer.from(new Float32Array(old).buffer).toString('base64');
    fs.writeFileSync(file, JSON.stringify({ model: 'Xenova/multilingual-e5-small', items: { 'memory:intact': ['1:2026-01-01', b64], 'memory:corrupt': ['1:2026-01-01', 'AAA'] } }));
    const index = new SemanticMemoryIndex(file);
    const before = embedded.length;
    const vectors = await index.vectorsFor([entry('intact', 'intact entry'), entry('corrupt', 'corrupt entry')]);
    expect(Array.from(vectors.get('intact')!)).toEqual(old);
    expect(vectors.get('intact')).toBeInstanceOf(Float32Array);
    // Only the corrupt one was embedded again
    expect(embedded.length).toBe(before + 1);
    expect(vectors.get('corrupt')!.length).toBe(4);
    // The saved file has the same format and carries both vectors
    await index.save();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { items: Record<string, [string, string]> };
    expect(Object.keys(saved.items).sort()).toEqual(['memory:corrupt', 'memory:intact']);
    expect(saved.items['memory:intact']![1]).toBe(b64);
    const reloaded = new SemanticMemoryIndex(file);
    const again = await reloaded.vectorsFor([entry('intact', 'intact entry'), entry('corrupt', 'corrupt entry')]);
    expect(embedded.length).toBe(before + 1);
    expect(Array.from(again.get('corrupt')!)).toEqual(Array.from(vectors.get('corrupt')!));
  });

  it('tool card vectors are cached by id + version; a changed card is embedded again', async () => {
    const { SemanticMemoryIndex } = await import('./vector.js');
    const index = new SemanticMemoryIndex(null);
    const before = embedded.length;
    await index.embed('passage', 'card a', 'tool:a', 'v1');
    await index.embed('passage', 'card a', 'tool:a', 'v1');
    await index.embed('passage', 'card b', 'tool:b', 'v1');
    expect(embedded.length).toBe(before + 2);
    await index.embed('passage', 'card a changed', 'tool:a', 'v2');
    expect(embedded.length).toBe(before + 3);
    expect(index.size).toBe(2);
  });

  it('the default profile is bge-m3: no prefix, CLS pooling, bounded threads; thresholds depend on the model', async () => {
    const { SemanticMemoryIndex, embedProfile, EMBED_PROFILES, semanticStatus } = await import('./vector.js');
    expect(embedProfile().key).toBe('bge-m3');
    const index = new SemanticMemoryIndex(null);
    await index.embed('query', 'prefix check');
    // One model is loaded per process: whichever loaded first stays; prefix and pooling come from the profile
    expect(embedded.at(-1)).toBe(`${embedProfile().prefix.query}prefix check`);
    expect(embedProfile().prefix.query).toBe('');
    expect(EMBED_PROFILES['e5-small'].prefix.query).toBe('query: ');
    expect(pooled.at(-1)).toBe(loaded[0]!.id === 'Xenova/bge-m3' ? 'cls' : 'mean');
    expect((loaded[0]!.opts.session_options as { intraOpNumThreads: number }).intraOpNumThreads).toBe(4);
    expect(semanticStatus().model).toBe('bge-m3');
    // bge-m3 cosines are far lower than e5: the thresholds must stay below the e5 values
    const [b, e] = [EMBED_PROFILES['bge-m3'].thresholds, EMBED_PROFILES['e5-small'].thresholds];
    for (const k of ['search', 'link', 'neighbour'] as const) expect(b[k]).toBeLessThan(e[k]);
    expect(b.edge[0]).toBeLessThan(e.edge[0]);
    process.env.ARNEX_EMBED_MODEL = 'unknown';
    expect(embedProfile().key).toBe('bge-m3');
    process.env.ARNEX_EMBED_MODEL = 'E5-SMALL';
    expect(embedProfile().key).toBe('e5-small');
    delete process.env.ARNEX_EMBED_MODEL;
  });

  it('the vector file of another model is not read (dimensions do not mix); vectors are embedded again from the text', async () => {
    const { SemanticMemoryIndex } = await import('./vector.js');
    const file = path.join(dir, 'vectors', 'memory-bge-m3.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const b64 = Buffer.from(new Float32Array([1, 0, 0]).buffer).toString('base64');
    fs.writeFileSync(file, JSON.stringify({ model: 'Xenova/multilingual-e5-small', items: { 'memory:x': ['1:2026-01-01', b64] } }));
    const index = new SemanticMemoryIndex(file);
    const before = embedded.length;
    const vectors = await index.vectorsFor([entry('x', 'entry x')]);
    expect(embedded.length).toBe(before + 1);
    expect(vectors.get('x')!.length).toBe(4);
    await index.save();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).model).toBe('Xenova/bge-m3');
  });
});
