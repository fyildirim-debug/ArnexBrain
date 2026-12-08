import { createHash } from 'node:crypto';
import { isPassive } from './passive.js';
import type { MemoryEntry } from './service.js';

/**
 * Memory galaxy: entries are clustered in semantic space (k-means, cosine), clusters are
 * laid out on a plane with PCA, and each cluster becomes a "constellation". The same clustering
 * is used for theme summaries too. Fully local and deterministic.
 */

export interface StoredTheme {
  id: string;
  name: string;
  summary: string;
  /** At most 300 keys, starting from the most central member */
  members: string[];
  conflicts: Array<{ a: string; b: string; reason: string }>;
  updatedAt: string;
  /** If the cluster changed and a new theme was written in its place: the row is not deleted, it is kept as stale */
  staleAt?: string;
  supersededBy?: string;
}

/** Top-level area summary (the shared picture of several themes) */
export interface StoredArea {
  id: string;
  name: string;
  summary: string;
  /** All entry keys in the area (for matching) */
  members: string[];
  updatedAt: string;
  /** If the area changed and a new summary was written in its place: the row is not deleted, it is kept as stale */
  staleAt?: string;
  supersededBy?: string;
}

export interface Cluster {
  index: number;
  members: MemoryEntry[];
  centroid: number[];
  /** Entry closest to the centroid */
  anchor: MemoryEntry;
}

export interface GalaxyNode {
  id: string;
  kind: 'memory' | 'vault' | 'doc';
  key: string;
  label: string;
  text: string;
  category: string | null;
  project: string | null;
  pinned: boolean;
  /** History of a system no longer running (retired); drawn faded on the map */
  passive?: boolean;
  uses: number;
  lastUsedAt: string | null;
  updatedAt: string | null;
  cluster: number;
  x: number;
  y: number;
  degree: number;
}

export interface GalaxyEdge {
  source: string;
  target: string;
  /**
   * related: approved by model/user · semantic: semantic neighbour · project: same project ·
   * keyword: shared rare concept · shared: linked to the same Vault entry/document · vault/doc: entry → Vault/document
   */
  kind: 'related' | 'semantic' | 'project' | 'keyword' | 'shared' | 'vault' | 'doc';
  weight: number;
  /** Typed relation (related only): the source stands in this relation to the target */
  rel?: 'depends_on' | 'part_of' | 'cause_of' | 'related';
}

export interface GalaxyCluster {
  id: number;
  x: number;
  y: number;
  radius: number;
  size: number;
  name: string;
  summary: string | null;
  keywords: string[];
  anchor: string;
  themeId: string | null;
  updatedAt: string | null;
  conflicts: Array<{ a: string; b: string; reason: string }>;
  /** The area it belongs to (id inside Galaxy.areas) */
  area: number | null;
}

export interface GalaxyArea {
  id: number;
  name: string;
  summary: string | null;
  clusters: number[];
  x: number;
  y: number;
  anchor: string;
  updatedAt: string | null;
}

export interface Galaxy {
  semantic: boolean;
  generatedAt: string;
  nodes: GalaxyNode[];
  edges: GalaxyEdge[];
  clusters: GalaxyCluster[];
  areas: GalaxyArea[];
}

/** Entry vector: the in-memory index holds Float32Array; centroids are number[] */
type Vec = ArrayLike<number>;

const dot = (a: Vec, b: Vec) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};
const norm = (v: Vec): number[] => {
  const n = Math.sqrt(dot(v, v)) || 1;
  return Array.from(v, (x) => x / n);
};

/** Repeatable randomness: the same entry set produces the same galaxy */
function rng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
const hashNum = (s: string) => createHash('sha1').update(s).digest().readUInt32BE(0);

export function clusterCount(n: number): number {
  if (n < 4) return 1;
  return Math.max(2, Math.min(48, Math.round(Math.sqrt(n / 2))));
}

/** Maximum number of members in a theme: larger clusters are split semantically (for accurate summaries) */
export const MAX_THEME = 16;

/** Id-bound number in (0,1): the same seed, step and id always give the same number; it does not change when another entry joins the cluster */
const unit = (seed: string, step: number, id: string) => (hashNum(`${seed}|${step}|${id}`) + 1) / 4294967298;

/**
 * Cosine k-means (k-means++ initialisation); returns the assignment and the centroids.
 *
 * Initial points are chosen with D² weighting, but the randomness is tied to the entry's id, not to its
 * position (Efraimidis–Spirakis: each point gets u^(1/weight), the largest is chosen). A position used to
 * be picked with `rand() * n`: adding a single entry to memory shifted the positions, entirely different
 * initial points were chosen and all clusters were redistributed. Once clusters overlapped the stored themes
 * by less than 80% all of them were re-summarised (~200 themes at 1,900 entries, 1-3 times a day; each summary
 * a new summary row and one edge per member). With id-bound selection a new entry changes the result only if
 * it is itself chosen as an initial point (with probability equal to its weight).
 */
function kmeans(vecs: Vec[], k: number, seed: string, ids: string[]): { assign: number[]; centroids: number[][] } {
  const first = ids.reduce((bi, id, i) => (unit(seed, 0, id) > unit(seed, 0, ids[bi]!) ? i : bi), 0);
  const centroids: number[][] = [Array.from(vecs[first]!)];
  const best = vecs.map((v) => 1 - dot(v, centroids[0]!));
  while (centroids.length < k) {
    const total = best.reduce((s, d) => s + Math.max(0, d) ** 2, 0);
    if (total <= 1e-12) break;
    let pick = -1;
    let top = -Infinity;
    for (let i = 0; i < best.length; i++) {
      const w = Math.max(0, best[i]!) ** 2;
      if (w <= 0) continue;
      // ordering by u^(1/w) is the same as ordering by log(u)/w
      const score = Math.log(unit(seed, centroids.length, ids[i]!)) / w;
      if (score > top) { top = score; pick = i; }
    }
    if (pick < 0) break;
    centroids.push(Array.from(vecs[pick]!));
    for (let i = 0; i < vecs.length; i++) best[i] = Math.min(best[i]!, 1 - dot(vecs[i]!, centroids.at(-1)!));
  }
  const assign = new Array<number>(vecs.length).fill(0);
  for (let iter = 0; iter < 12; iter++) {
    let moved = 0;
    for (let i = 0; i < vecs.length; i++) {
      let bi = 0;
      let bs = -Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const s = dot(vecs[i]!, centroids[c]!);
        if (s > bs) { bs = s; bi = c; }
      }
      if (assign[i] !== bi) { assign[i] = bi; moved++; }
    }
    for (let c = 0; c < centroids.length; c++) {
      const sum = new Array<number>(vecs[0]!.length).fill(0);
      let n = 0;
      for (let i = 0; i < vecs.length; i++) if (assign[i] === c) { n++; const v = vecs[i]!; for (let d = 0; d < v.length; d++) sum[d]! += v[d]!; }
      if (n) centroids[c] = norm(sum);
    }
    if (!moved && iter > 0) break;
  }
  return { assign, centroids };
}

/**
 * Semantic clusters (themes). First split into sqrt(n/2) clusters, then every cluster larger than
 * MAX_THEME is split in two semantically: accurate sub-themes instead of a 45-entry "everything" cluster.
 * Entries without a vector are skipped. The same entries produce the same clusters.
 */
export function clusterEntries(entries: MemoryEntry[], vectors: Map<string, Vec>): Cluster[] {
  const items = [...entries].filter((e) => vectors.has(e.key)).sort((a, b) => a.key.localeCompare(b.key));
  if (!items.length) return [];
  const build = (members: MemoryEntry[], centroid: number[]) => {
    const sorted = [...members].sort((a, b) => dot(vectors.get(b.key)!, centroid) - dot(vectors.get(a.key)!, centroid));
    return { index: 0, members: sorted, centroid, anchor: sorted[0]! };
  };
  const vecs = items.map((e) => vectors.get(e.key)!);
  const top = kmeans(vecs, Math.min(clusterCount(items.length), items.length), 'galaxy', items.map((e) => e.key));
  const queue: Cluster[] = [];
  for (let c = 0; c < top.centroids.length; c++) {
    const members = items.filter((_, i) => top.assign[i] === c);
    if (members.length) queue.push(build(members, top.centroids[c]!));
  }
  const out: Cluster[] = [];
  while (queue.length) {
    const cluster = queue.shift()!;
    if (cluster.members.length <= MAX_THEME) { out.push(cluster); continue; }
    // Fixed seed: even if the anchor changes (the cluster grew) the same members split the same way
    const sub = kmeans(cluster.members.map((m) => vectors.get(m.key)!), 2, 'split', cluster.members.map((m) => m.key));
    const parts = [0, 1].map((c) => cluster.members.filter((_, i) => sub.assign[i] === c));
    // If it cannot be split (all members point the same way) it stays as it is
    if (parts.some((p) => !p.length)) { out.push(cluster); continue; }
    parts.forEach((p, c) => queue.push(build(p, sub.centroids[c]!)));
  }
  return out.sort((a, b) => b.members.length - a.members.length || a.anchor.key.localeCompare(b.anchor.key)).map((c, i) => ({ ...c, index: i }));
}

export interface Area {
  index: number;
  /** Order of the clusters in the area (index in the clusterEntries output) */
  clusters: number[];
  centroid: number[];
  /** Anchor of the largest cluster: the stable id of the area is derived from it */
  anchor: string;
}

/** Groups themes into top-level areas (k-means over cluster centroids, ~sqrt(themes) areas) */
export function groupAreas(clusters: Cluster[]): Area[] {
  const usable = clusters.filter((c) => c.centroid.length);
  if (usable.length < 3) return [];
  const k = Math.max(2, Math.min(12, Math.round(Math.sqrt(usable.length))));
  const { assign, centroids } = kmeans(usable.map((c) => c.centroid), k, 'areas', usable.map((c) => c.anchor.key));
  const out: Area[] = [];
  for (let a = 0; a < centroids.length; a++) {
    const members = usable.filter((_, i) => assign[i] === a).sort((x, y) => y.members.length - x.members.length);
    if (!members.length) continue;
    out.push({ index: 0, clusters: members.map((c) => c.index), centroid: centroids[a]!, anchor: members[0]!.anchor.key });
  }
  return out.sort((x, y) => y.clusters.length - x.clusters.length).map((a, i) => ({ ...a, index: i }));
}

/** First two principal components (power iteration); rows are centred */
function pca2(rows: number[][]): Array<[number, number]> {
  if (rows.length === 0) return [];
  if (rows.length === 1) return [[0, 0]];
  const d = rows[0]!.length;
  const mean = new Array<number>(d).fill(0);
  for (const r of rows) for (let i = 0; i < d; i++) mean[i]! += r[i]! / rows.length;
  const X = rows.map((r) => r.map((x, i) => x - mean[i]!));
  const comps: number[][] = [];
  for (let c = 0; c < 2; c++) {
    const rand = rng(hashNum(`pca-${c}`));
    let v = norm(new Array<number>(d).fill(0).map(() => rand() - 0.5));
    for (let it = 0; it < 40; it++) {
      const xv = X.map((r) => dot(r, v));
      const next = new Array<number>(d).fill(0);
      for (let j = 0; j < X.length; j++) { const r = X[j]!; const s = xv[j]!; for (let i = 0; i < d; i++) next[i]! += r[i]! * s; }
      for (const prev of comps) { const p = dot(next, prev); for (let i = 0; i < d; i++) next[i]! -= p * prev[i]!; }
      v = norm(next);
    }
    comps.push(v);
  }
  return X.map((r) => [dot(r, comps[0]!), dot(r, comps[1]!)]);
}

const TR: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
const STOP = new Set([
  've', 'ile', 'bir', 'bu', 'icin', 'olarak', 'olan', 'da', 'de', 'the', 'and', 'for', 'with', 'kullanir', 'kullanilir', 'kayit', 'kaydi',
  'uzerinde', 'uzerinden', 'gibi', 'daha', 'cok', 'her', 'ise', 'veya', 'icin', 'olur', 'eder', 'edilir', 'yapilir', 'yapar', 'vardir', 'yoktur',
  'tum', 'butun', 'sonra', 'once', 'artik', 'hala', 'sadece', 'yalniz', 'ancak', 'fakat', 'ama', 'kadar', 'gore', 'ayni', 'diger', 'baska',
  'olan', 'olarak', 'oldu', 'olmali', 'gerekir', 'istenir', 'ister', 'istemez', 'calisir', 'bulunur', 'yer', 'alir', 'adresi', 'adresinde',
  'this', 'that', 'these', 'those', 'from', 'into', 'over', 'have', 'does', 'will', 'been', 'were', 'uses', 'used', 'using', 'runs', 'running', 'also', 'only', 'just',
  'still', 'after', 'before', 'until', 'same', 'other', 'another', 'each', 'every', 'more', 'most', 'very', 'than', 'then', 'when', 'where', 'which', 'while', 'should',
  'must', 'there', 'their', 'they', 'entry', 'record', 'address', 'however',
]);
const words = (t: string) => t.toLocaleLowerCase('tr-TR').replace(/[çğıöşü]/g, (c) => TR[c] ?? c).split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !STOP.has(w));

function keywords(members: MemoryEntry[], df: Map<string, number>, total: number): string[] {
  const tf = new Map<string, number>();
  for (const m of members) for (const w of new Set(words(`${m.text} ${m.project ?? ''}`))) tf.set(w, (tf.get(w) ?? 0) + 1);
  // A word that occurs once in the cluster does not describe it: in clusters of 3+ members it must occur in at least two
  const minTf = members.length >= 3 ? 2 : 1;
  const ranked = [...tf.entries()].filter(([, n]) => n >= minTf);
  return (ranked.length ? ranked : [...tf.entries()])
    .map(([w, n]) => [w, n * Math.log(1 + total / (df.get(w) ?? 1))] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([w]) => w);
}

export const jaccard = (a: string[], b: Set<string>) => {
  let common = 0;
  for (const x of a) if (b.has(x)) common++;
  return common / (a.length + b.size - common || 1);
};

/** Cluster ↔ stored theme matching (member overlap ≥ 0.5) */
export function matchThemes(clusters: Cluster[], themes: StoredTheme[]): Array<{ cluster: Cluster; theme: StoredTheme | null; overlap: number }> {
  const used = new Set<string>();
  return clusters.map((cluster) => {
    const keys = new Set(cluster.members.map((m) => m.key));
    let best: StoredTheme | null = null;
    let overlap = 0;
    for (const t of themes) {
      if (used.has(t.id)) continue;
      const o = jaccard(t.members, keys);
      if (o > overlap) { overlap = o; best = t; }
    }
    if (best && overlap >= 0.5) { used.add(best.id); return { cluster, theme: best, overlap }; }
    return { cluster, theme: null, overlap: 0 };
  });
}

/** Area ↔ stored area summary matching (entry overlap ≥ 0.5) */
export function matchAreas(areas: Area[], clusters: Cluster[], stored: StoredArea[]): Array<{ area: Area; members: string[]; stored: StoredArea | null; overlap: number }> {
  const used = new Set<string>();
  return areas.map((area) => {
    const members = area.clusters.flatMap((ci) => clusters.find((c) => c.index === ci)?.members.map((m) => m.key) ?? []);
    const keys = new Set(members);
    let best: StoredArea | null = null;
    let overlap = 0;
    for (const t of stored) {
      if (used.has(t.id)) continue;
      const o = jaccard(t.members, keys);
      if (o > overlap) { overlap = o; best = t; }
    }
    if (best && overlap >= 0.5) { used.add(best.id); return { area, members, stored: best, overlap }; }
    return { area, members, stored: null, overlap: 0 };
  });
}

export interface GalaxyInput {
  entries: MemoryEntry[];
  vectors: Map<string, Vec> | null;
  usage: (key: string) => { lastUsedAt: string | null; uses: number };
  themes: StoredTheme[];
  areas?: StoredArea[];
  vault: Array<{ id: string; title: string; type: string; project: string | null }>;
  docs: Array<{ slug: string; title: string; kind: string; project: string | null }>;
  /** Semantic link threshold [lower bound, span up to full weight]; comes from the embedding model's profile (default e5) */
  edge?: [number, number];
}

export function buildGalaxy(input: GalaxyInput): Galaxy {
  const { entries } = input;
  const [edgeMin, edgeSpan] = input.edge ?? [0.82, 0.14];
  const semantic = !!input.vectors && entries.every((e) => input.vectors!.has(e.key));
  // Clusters: k-means when there is a semantic model, otherwise project/category
  let clusters: Cluster[];
  if (semantic) clusters = clusterEntries(entries, input.vectors!);
  else {
    const groups = new Map<string, MemoryEntry[]>();
    for (const e of entries) { const g = e.project || e.category || 'other'; groups.set(g, [...(groups.get(g) ?? []), e]); }
    clusters = [...groups.values()].sort((a, b) => b.length - a.length).map((members, index) => ({ index, members, centroid: [], anchor: members[0]! }));
  }
  const matched = matchThemes(clusters, input.themes);
  const areaList = semantic ? matchAreas(groupAreas(clusters), clusters, input.areas ?? []) : [];
  const areaOf = new Map<number, number>();
  areaList.forEach(({ area }) => area.clusters.forEach((ci) => areaOf.set(ci, area.index)));
  const df = new Map<string, number>();
  for (const e of entries) for (const w of new Set(words(`${e.text} ${e.project ?? ''}`))) df.set(w, (df.get(w) ?? 0) + 1);

  // Cluster centres: PCA of the centroids (semantically close clusters stay close), then repulsion for spacing
  const centers: Array<[number, number]> = semantic && clusters.length > 2 ? pca2(clusters.map((c) => c.centroid)) : clusters.map((_, i) => {
    const a = i * 2.399963; // golden angle
    const r = Math.sqrt(i + 0.5);
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const scale = Math.max(1e-6, ...centers.map(([x, y]) => Math.hypot(x, y)));
  const pos = centers.map(([x, y]) => [x / scale, y / scale] as [number, number]);
  const radius = clusters.map((c) => 0.05 + 0.028 * Math.sqrt(c.members.length));
  for (let it = 0; it < 200; it++) {
    for (let i = 0; i < pos.length; i++) for (let j = i + 1; j < pos.length; j++) {
      const dx = pos[j]![0] - pos[i]![0];
      const dy = pos[j]![1] - pos[i]![1];
      const dist = Math.hypot(dx, dy) || 1e-3;
      const min = (radius[i]! + radius[j]!) * 1.35;
      if (dist < min) {
        const push = (min - dist) / 2;
        const ux = dx / dist, uy = dy / dist;
        pos[i]![0] -= ux * push; pos[i]![1] -= uy * push;
        pos[j]![0] += ux * push; pos[j]![1] += uy * push;
      }
    }
  }

  const nodes: GalaxyNode[] = [];
  const nodeIndex = new Map<string, GalaxyNode>();
  const galaxyClusters: GalaxyCluster[] = [];
  for (const { cluster, theme } of matched) {
    const [cx, cy] = pos[cluster.index]!;
    const r = radius[cluster.index]!;
    const members = cluster.members;
    // Layout inside a cluster: PCA of the members' offsets from the centroid; otherwise a golden-angle spiral
    const local: Array<[number, number]> = semantic && members.length >= 3
      ? pca2(members.map((m) => Array.from(input.vectors!.get(m.key)!, (x, i) => x - cluster.centroid[i]!)))
      : members.map((_, i) => { const a = i * 2.399963; const rr = Math.sqrt(i + 0.3); return [Math.cos(a) * rr, Math.sin(a) * rr]; });
    const lscale = Math.max(1e-6, ...local.map(([x, y]) => Math.hypot(x, y)));
    const rand = rng(hashNum(cluster.anchor.key));
    members.forEach((m, i) => {
      let [x, y] = local[i]!;
      x = (x / lscale) * r; y = (y / lscale) * r;
      // Slight spiral twist and jitter: clusters should look like nebulae
      const d = Math.hypot(x, y);
      const twist = d * 3.2;
      const tx = x * Math.cos(twist) - y * Math.sin(twist);
      const ty = x * Math.sin(twist) + y * Math.cos(twist);
      const u = input.usage(m.key);
      const node: GalaxyNode = {
        id: m.key, kind: 'memory', key: m.key, label: m.text.slice(0, 80), text: m.text, category: m.category, project: m.project, pinned: m.pinned,
        ...(isPassive(m) ? { passive: true } : {}),
        uses: u.uses, lastUsedAt: u.lastUsedAt, updatedAt: m.updatedAt, cluster: cluster.index,
        x: cx + tx + (rand() - 0.5) * r * 0.12, y: cy + ty + (rand() - 0.5) * r * 0.12, degree: 0,
      };
      nodes.push(node);
      nodeIndex.set(node.id, node);
    });
    galaxyClusters.push({
      id: cluster.index, x: cx, y: cy, radius: r, size: members.length,
      name: theme?.name || keywords(members, df, entries.length).slice(0, 2).join(' · ') || cluster.anchor.key,
      summary: theme?.summary ?? null, keywords: keywords(members, df, entries.length), anchor: cluster.anchor.key,
      themeId: theme?.id ?? null, updatedAt: theme?.updatedAt ?? null, conflicts: theme?.conflicts ?? [],
      area: areaOf.get(cluster.index) ?? null,
    });
  }

  const edges: GalaxyEdge[] = [];
  const seen = new Set<string>();
  const addEdge = (a: string, b: string, kind: GalaxyEdge['kind'], weight: number, rel?: GalaxyEdge['rel']) => {
    if (a === b || !nodeIndex.has(a) || !nodeIndex.has(b)) return;
    const id = [a, b].sort().join('\u0000');
    if (seen.has(id)) return;
    seen.add(id);
    edges.push({ source: a, target: b, kind, weight, ...(rel ? { rel } : {}) });
    nodeIndex.get(a)!.degree++;
    nodeIndex.get(b)!.degree++;
  };
  // Typed relations first (directed: source → target), then plain approved links
  for (const e of entries) for (const t of e.tags) {
    const m = /^rel:(depends_on|part_of|cause_of):(.+)$/.exec(t);
    if (m) addEdge(e.key, m[2]!, 'related', 1, m[1] as GalaxyEdge['rel']);
  }
  for (const e of entries) for (const t of e.tags) if (t.startsWith('related:')) addEdge(e.key, t.slice(8), 'related', 1);

  // Vault and document stars: only those linked to memory, only title/type
  const vaultById = new Map(input.vault.map((v) => [v.id, v]));
  const docBySlug = new Map(input.docs.map((d) => [d.slug, d]));
  for (const e of entries) {
    const host = nodeIndex.get(e.key);
    if (!host) continue;
    for (const t of e.tags) {
      const isVault = t.startsWith('vault:');
      const isDoc = t.startsWith('doc:');
      if (!isVault && !isDoc) continue;
      const ref = t.slice(isVault ? 6 : 4);
      const meta = isVault ? vaultById.get(ref) : docBySlug.get(ref);
      if (!meta) continue;
      const id = t;
      if (!nodeIndex.has(id)) {
        const rand = rng(hashNum(id));
        const angle = rand() * Math.PI * 2;
        const node: GalaxyNode = {
          id, kind: isVault ? 'vault' : 'doc', key: ref, label: (meta as { title: string }).title, text: (meta as { title: string }).title,
          category: isVault ? (meta as { type: string }).type : (meta as { kind: string }).kind, project: meta.project, pinned: false, uses: 0, lastUsedAt: null, updatedAt: null,
          cluster: host.cluster, x: host.x + Math.cos(angle) * 0.035, y: host.y + Math.sin(angle) * 0.035, degree: 0,
        };
        nodes.push(node);
        nodeIndex.set(id, node);
      }
      addEdge(e.key, id, isVault ? 'vault' : 'doc', 0.8);
    }
  }

  // Semantic links: the 5 nearest neighbours of each entry; the candidate pool is its own cluster + the 3 semantically
  // nearest clusters (avoids an n² scan with thousands of entries). Long links between clusters arise this way too.
  if (semantic) {
    const nearClusters = clusters.map((c) => clusters
      .filter((o) => o !== c)
      .map((o) => ({ o, s: dot(c.centroid, o.centroid) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 3)
      .map((x) => x.o));
    for (const c of clusters) {
      const pool = [c, ...nearClusters[c.index]!].flatMap((x) => x.members);
      for (const m of c.members) {
        const v = input.vectors!.get(m.key)!;
        const near = pool
          .filter((o) => o.key !== m.key)
          .map((o) => ({ key: o.key, s: dot(v, input.vectors!.get(o.key)!) }))
          .sort((a, b) => b.s - a.s)
          .slice(0, 5);
        for (const n of near) if (n.s >= edgeMin) addEdge(m.key, n.key, 'semantic', Math.max(0.1, Math.min(1, (n.s - edgeMin) / edgeSpan)));
      }
    }
  }

  // Same project: each entry links to the two nearest entries in the project (semantically or in order)
  const byProject = new Map<string, MemoryEntry[]>();
  for (const e of entries) if (e.project) { const k = e.project.toLowerCase(); byProject.set(k, [...(byProject.get(k) ?? []), e]); }
  for (const list of byProject.values()) {
    if (list.length < 2) continue;
    for (const m of list) {
      const others = list.filter((o) => o.key !== m.key);
      const ranked = semantic
        ? others.map((o) => ({ o, s: dot(input.vectors!.get(m.key)!, input.vectors!.get(o.key)!) })).sort((a, b) => b.s - a.s).map((x) => x.o)
        : others;
      for (const o of ranked.slice(0, 2)) addEdge(m.key, o.key, 'project', 0.5);
    }
  }

  // Shared rare concept: entries sharing a word that occurs in at most 6 entries
  const byWord = new Map<string, string[]>();
  for (const e of entries) for (const w of new Set(words(e.text))) byWord.set(w, [...(byWord.get(w) ?? []), e.key]);
  for (const keys of byWord.values()) {
    if (keys.length < 2 || keys.length > 6) continue;
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) addEdge(keys[i]!, keys[j]!, 'keyword', 0.4);
  }

  // Entries linked to the same Vault entry or document are linked to each other too
  const byRef = new Map<string, string[]>();
  for (const e of entries) for (const t of e.tags) if (t.startsWith('vault:') || t.startsWith('doc:')) byRef.set(t, [...(byRef.get(t) ?? []), e.key]);
  for (const keys of byRef.values()) for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) addEdge(keys[i]!, keys[j]!, 'shared', 0.7);

  // Fit the coordinates into the [-1, 1] box
  const extent = Math.max(1e-6, ...nodes.map((n) => Math.max(Math.abs(n.x), Math.abs(n.y))));
  for (const n of nodes) { n.x /= extent; n.y /= extent; }
  for (const c of galaxyClusters) { c.x /= extent; c.y /= extent; c.radius /= extent; }
  // Areas: at the weighted centre of their clusters; named after the stored summary or their largest theme
  const areas: GalaxyArea[] = areaList.map(({ area, stored }) => {
    const cs = galaxyClusters.filter((c) => area.clusters.includes(c.id));
    const total = cs.reduce((n, c) => n + c.size, 0) || 1;
    const biggest = [...cs].sort((a, b) => b.size - a.size)[0];
    return {
      id: area.index, clusters: area.clusters, anchor: area.anchor,
      x: cs.reduce((n, c) => n + c.x * c.size, 0) / total, y: cs.reduce((n, c) => n + c.y * c.size, 0) / total,
      name: stored?.name ?? biggest?.name ?? area.anchor, summary: stored?.summary ?? null, updatedAt: stored?.updatedAt ?? null,
    };
  });
  return { semantic, generatedAt: new Date().toISOString(), nodes, edges, clusters: galaxyClusters, areas };
}
