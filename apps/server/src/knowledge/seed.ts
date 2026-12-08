import fs from 'node:fs/promises';
import path from 'node:path';
import type { KnowledgeInput } from './service.js';
import { KnowledgeService } from './service.js';

/**
 * knowledge/<slug>.md seeds: frontmatter (title, kind, description, tags, project,
 * toInstructions, toFile) + markdown body. If a knowledge/<slug>/ directory exists, the files
 * in it are attached to the document as attached files (such as references/x.md).
 * If the store already has the slug it is left alone (the user may have edited it in the panel); force overwrites it.
 */

interface Frontmatter {
  title?: string;
  kind?: string;
  description?: string;
  tags?: string[];
  project?: string;
  toInstructions?: boolean;
  toFile?: boolean;
  enabled?: boolean;
}

export function parseFrontmatter(raw: string): { meta: Frontmatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, unknown> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, valueRaw] = kv;
    let value: unknown = valueRaw!.trim();
    const v = value as string;
    if (v === 'true') value = true;
    else if (v === 'false') value = false;
    else if (v.startsWith('[') && v.endsWith(']')) {
      try {
        value = JSON.parse(v);
      } catch {
        value = v
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
      }
    } else if (/^".*"$/.test(v)) {
      try {
        value = JSON.parse(v);
      } catch {
        value = v.slice(1, -1);
      }
    } else if (/^'.*'$/.test(v)) value = v.slice(1, -1);
    meta[key!] = value;
  }
  return { meta: meta as Frontmatter, body: raw.slice(m[0].length) };
}

async function readTree(dir: string, base = ''): Promise<{ path: string; body: string }[]> {
  const out: { path: string; body: string }[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...(await readTree(path.join(dir, ent.name), rel)));
    else if (ent.isFile() && !ent.name.startsWith('.')) out.push({ path: rel, body: await fs.readFile(path.join(dir, ent.name), 'utf8') });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export async function readSeeds(dir: string): Promise<(KnowledgeInput & { slug: string })[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const seeds: (KnowledgeInput & { slug: string })[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
    const slug = ent.name.slice(0, -3);
    const raw = await fs.readFile(path.join(dir, ent.name), 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const files = await readTree(path.join(dir, slug));
    seeds.push({
      slug,
      title: meta.title ?? slug,
      kind: meta.kind ?? 'note',
      description: meta.description ?? '',
      body,
      files,
      tags: meta.tags ?? [],
      project: meta.project ?? null,
      enabled: meta.enabled,
      toInstructions: meta.toInstructions,
      toFile: meta.toFile,
    });
  }
  return seeds.sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function importSeeds(knowledge: KnowledgeService, dir: string, opts: { force?: boolean } = {}): Promise<{ imported: string[]; updated: string[]; skipped: string[] }> {
  const imported: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  for (const seed of await readSeeds(dir)) {
    // A trashed document counts as "existing" too: a seed the user deleted is not recreated
    if (!(await knowledge.exists(seed.slug))) {
      await knowledge.create(seed, 'seed');
      imported.push(seed.slug);
    } else if (opts.force && (await knowledge.get(seed.slug).catch(() => null))) {
      await knowledge.update(seed.slug, seed, 'seed');
      updated.push(seed.slug);
    } else skipped.push(seed.slug);
  }
  return { imported, updated, skipped };
}
