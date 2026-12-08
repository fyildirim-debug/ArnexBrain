import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtAgo, type Galaxy as GalaxyData, type GalaxyArea, type GalaxyCluster, type GalaxyEdge, type GalaxyNode } from '../api';
import { Link } from '../router';

/**
 * Memory sky: every entry is a star. Position comes from meaning (entries close in meaning sit
 * side by side), colour from the category (like stellar spectral classes), brightness from usage.
 * Nebulae are the themes summarized by the model; Vault records are pulsars, documents are rings.
 */

type Kind = GalaxyEdge['kind'];

const SPECTRAL: Record<string, { label: string; color: string; cls: string }> = {
  infrastructure: { label: 'Infrastructure', color: '#6f8cff', cls: 'O' },
  project: { label: 'Project', color: '#8fd3ff', cls: 'B' },
  tool: { label: 'Tool', color: '#b6f0e3', cls: 'A' },
  fact: { label: 'Fact', color: '#ece8ff', cls: 'F' },
  person: { label: 'Person', color: '#ffe28a', cls: 'G' },
  preference: { label: 'Preference', color: '#ffb36b', cls: 'K' },
  decision: { label: 'Decision', color: '#ff6f5e', cls: 'M' },
  insight: { label: 'Insight', color: '#c9f76f', cls: 'W' },
};
const VAULT = '#5ef2ff';
const DOC = '#d58cff';
const EDGE_STYLE: Record<Kind, { color: string; label: string; group: Group }> = {
  related: { color: '255,111,94', label: 'Approved link', group: 'related' },
  semantic: { color: '236,232,255', label: 'Semantic link', group: 'semantic' },
  project: { color: '255,211,138', label: 'Same project', group: 'project' },
  keyword: { color: '143,211,255', label: 'Shared concept', group: 'keyword' },
  shared: { color: '94,242,255', label: 'Same Vault record/document', group: 'refs' },
  vault: { color: '94,242,255', label: 'Vault', group: 'refs' },
  doc: { color: '213,140,255', label: 'Document', group: 'refs' },
};
type Group = 'related' | 'semantic' | 'project' | 'keyword' | 'refs';
const GROUPS: Array<{ key: Group; label: string; color: string }> = [
  { key: 'related', label: 'Approved links', color: '255,111,94' },
  { key: 'semantic', label: 'Semantic links', color: '236,232,255' },
  { key: 'project', label: 'Same project', color: '255,211,138' },
  { key: 'keyword', label: 'Shared concept', color: '143,211,255' },
  { key: 'refs', label: 'Vault & documents', color: '94,242,255' },
];

const colorOf = (n: GalaxyNode) => (n.kind === 'vault' ? VAULT : n.kind === 'doc' ? DOC : SPECTRAL[n.category ?? '']?.color ?? '#ece8ff');
const TR: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' };
const fold = (s: string) => s.toLocaleLowerCase('tr-TR').replace(/[çğıöşü]/g, (c) => TR[c] ?? c);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** Stable 0–1 value from a string (murmur mix: consecutive keys must not line up) */
const hash = (s: string) => {
  let h = 1779033703 ^ s.length;
  for (let i = 0; i < s.length; i++) { h = Math.imul(h ^ s.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^= h >>> 16) >>> 0) / 4294967296;
};
function seeded(seed: number) {
  let t = seed >>> 0;
  return () => { t = (t + 0x6d2b79f5) >>> 0; let r = Math.imul(t ^ (t >>> 15), 1 | t); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
}

/** Glow drawn once per colour: drawImage instead of a gradient for thousands of stars */
const spriteCache = new Map<string, HTMLCanvasElement>();
function sprite(color: string): HTMLCanvasElement {
  const hit = spriteCache.get(color);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.12, color);
  grad.addColorStop(0.35, `${color}55`);
  grad.addColorStop(1, `${color}00`);
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  spriteCache.set(color, c);
  return c;
}

/** Nebula: drawn once per colour and density; no gradient is built on every frame */
const nebulaCache = new Map<string, HTMLCanvasElement>();
function nebula(color: string, core: string, mid: string): HTMLCanvasElement {
  const key = `${color}|${core}|${mid}`;
  const hit = nebulaCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, `${color}${core}`);
  grad.addColorStop(0.6, `${color}${mid}`);
  grad.addColorStop(1, `${color}00`);
  g.fillStyle = grad;
  g.beginPath();
  g.arc(64, 64, 64, 0, Math.PI * 2);
  g.fill();
  nebulaCache.set(key, c);
  return c;
}
const smooth = (from: number, to: number, x: number) => { const t = Math.min(1, Math.max(0, (x - from) / (to - from))); return t * t * (3 - 2 * t); };
/** Level-of-detail thresholds (zoom): below, links between clusters are bundled lines; above, they are drawn one by one */
const LOD_FROM = 1.35;
const LOD_TO = 2.1;
/** Constant share of a star's brightness (base layer); the rest twinkles on the top layer */
const TWINKLE_BASE = 0.7;
/** The group's representative link kind, for the colour and stroke of a bundled line */
const GROUP_KIND: Record<Group, Kind> = { related: 'related', semantic: 'semantic', project: 'project', keyword: 'keyword', refs: 'shared' };
const GROUP_KEYS: Group[] = ['related', 'semantic', 'project', 'keyword', 'refs'];

interface Camera { x: number; y: number; z: number; rot: number }
const easeOut = (t: number) => 1 - Math.pow(1 - t, 4);
/** In a still scene only the top layer's twinkle is drawn; ~6 frames a second are enough for the slow wave */
const AMBIENT_MS = 160;

/** Follows a CSS media query live (reduced-motion preference, narrow screen) */
function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const sync = () => setOn(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, [query]);
  return on;
}

export function Galaxy() {
  const [data, setData] = useState<GalaxyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // The focused cluster is tracked by its anchor, not its number: the same theme stays in focus even if numbers change on refresh
  const [focusAnchor, setFocusAnchor] = useState<string | null>(null);
  // Whether the bottom panel is open on a narrow screen (≤860px); a selection opens it, the button toggles it by hand
  const [sheet, setSheet] = useState(false);
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const [query, setQuery] = useState('');
  const [edgesOn, setEdgesOn] = useState<Record<Group, boolean>>({ related: true, semantic: true, project: true, keyword: true, refs: true });
  const [hiddenCats, setHiddenCats] = useState<Set<string>>(new Set());
  // The map does not rotate on its own; the user turns rotation on
  const [rotate, setRotate] = useState(false);
  const [loading, setLoading] = useState(true);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** Top layer: twinkle, signal, pulse (passes events through to the base canvas) */
  const fxRef = useRef<HTMLCanvasElement>(null);
  /** The tooltip follows the cursor directly: no React render on every mouse move */
  const tipRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cam = useRef<Camera>({ x: 0, y: 0, z: 1, rot: 0 });
  const flight = useRef<{ from: Camera; to: Camera; t0: number; ms: number } | null>(null);
  const screen = useRef<{ sx: Float32Array; sy: Float32Array; sr: Float32Array }>({ sx: new Float32Array(0), sy: new Float32Array(0), sr: new Float32Array(0) });
  const labelBoxes = useRef<Array<{ id: number; x: number; y: number; w: number; h: number }>>([]);
  /** Boxes of the UI layers (header, search, legend, panel) over the canvas: labels are not drawn under them */
  const obstacles = useRef<Array<{ x: number; y: number; w: number; h: number }>>([]);
  const headRef = useRef<HTMLElement>(null);
  const searchBoxRef = useRef<HTMLFormElement>(null);
  const legendRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const reduced = useMedia('(prefers-reduced-motion: reduce)');
  const narrow = useMedia('(max-width: 860px)');
  // Wakes the draw loop (bound once the effect is set up): a frame is drawn only when something changes or while there is motion
  const wake = useRef<() => void>(() => undefined);
  const requestDraw = useCallback(() => wake.current(), []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.memoryGalaxy());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** Summarizes the cluster right away, refreshes the map and keeps the same cluster (by its anchor) in focus */
  const summarizeCluster = useCallback(async (anchor: string) => {
    await api.memorySummarize(anchor);
    const fresh = await api.memoryGalaxy();
    setData(fresh);
    const again = fresh.clusters.find((c) => c.anchor === anchor) ?? fresh.clusters.find((c) => fresh.nodes.some((n) => n.key === anchor && n.cluster === c.id));
    setFocusAnchor(again ? again.anchor : null);
  }, []);
  useEffect(() => { if (reduced) setRotate(false); }, [reduced]);

  // Derived structures
  const index = useMemo(() => new Map((data?.nodes ?? []).map((n, i) => [n.id, i])), [data]);
  /** The focused cluster: the same anchor first; if the anchor changed, the cluster that holds the anchor entry */
  const focus = useMemo(() => {
    if (!focusAnchor || !data) return null;
    return data.clusters.find((c) => c.anchor === focusAnchor) ?? data.clusters.find((c) => data.nodes.some((n) => n.key === focusAnchor && n.cluster === c.id)) ?? null;
  }, [focusAnchor, data]);
  const focusCluster = focus?.id ?? null;
  // After a refresh a star/cluster that no longer exists must not stay selected (empty panel, ghost ring)
  useEffect(() => {
    if (!data) return;
    if (selected && !index.has(selected)) setSelected(null);
    if (focusAnchor && !focus) setFocusAnchor(null);
    setHover((h) => (h && !index.has(h.id) ? null : h));
  }, [data, index, selected, focusAnchor, focus]);
  const adjacency = useMemo(() => {
    const m = new Map<string, Array<{ id: string; kind: Kind; weight: number }>>();
    for (const e of data?.edges ?? []) {
      (m.get(e.source) ?? m.set(e.source, []).get(e.source)!).push({ id: e.target, kind: e.kind, weight: e.weight });
      (m.get(e.target) ?? m.set(e.target, []).get(e.target)!).push({ id: e.source, kind: e.kind, weight: e.weight });
    }
    return m;
  }, [data]);
  const clusterColor = useMemo(() => {
    const out = new Map<number, string>();
    for (const c of data?.clusters ?? []) {
      const counts = new Map<string, number>();
      for (const n of data!.nodes) if (n.cluster === c.id && n.kind === 'memory') counts.set(n.category ?? 'fact', (counts.get(n.category ?? 'fact') ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'fact';
      out.set(c.id, SPECTRAL[top]?.color ?? '#ece8ff');
    }
    return out;
  }, [data]);
  const matches = useMemo(() => {
    const q = fold(query.trim());
    if (!q || !data) return new Set<string>();
    return new Set(data.nodes.filter((n) => fold(`${n.key} ${n.text} ${n.project ?? ''} ${n.category ?? ''}`).includes(q)).map((n) => n.id));
  }, [query, data]);
  const neighbourSet = useMemo(() => new Set((selected ? adjacency.get(selected) ?? [] : []).map((a) => a.id)), [selected, adjacency]);
  const catCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of data?.nodes ?? []) if (n.kind === 'memory') m.set(n.category ?? 'fact', (m.get(n.category ?? 'fact') ?? 0) + 1);
    return m;
  }, [data]);

  /** Star index of each link end: no Map lookup on every frame */
  const edgeIdx = useMemo(() => {
    const edges = data?.edges ?? [];
    const a = new Int32Array(edges.length), b = new Int32Array(edges.length);
    edges.forEach((e, i) => { a[i] = index.get(e.source) ?? -1; b[i] = index.get(e.target) ?? -1; });
    return { a, b };
  }, [data, index]);
  const clusterById = useMemo(() => new Map((data?.clusters ?? []).map((c) => [c.id, c])), [data]);
  /**
   * Summary for the far view (no link is dropped): links between clusters are counted per cluster pair
   * and group, links inside a cluster per cluster. Links to stars of hidden categories are not counted.
   */
  const { bundles, intra } = useMemo(() => {
    const out = new Map<string, { ca: number; cb: number; counts: Record<Group, number> }>();
    const inner = new Map<number, number>();
    if (!data) return { bundles: [], intra: inner };
    const hidden = (n: GalaxyNode) => n.kind === 'memory' && hiddenCats.has(n.category ?? 'fact');
    data.edges.forEach((e, i) => {
      const na = data.nodes[edgeIdx.a[i]!], nb = data.nodes[edgeIdx.b[i]!];
      if (!na || !nb || hidden(na) || hidden(nb)) return;
      if (na.cluster === nb.cluster) { inner.set(na.cluster, (inner.get(na.cluster) ?? 0) + 1); return; }
      // One bundled line per cluster pair; group counts are kept apart (for the on/off group filter)
      const ca = Math.min(na.cluster, nb.cluster), cb = Math.max(na.cluster, nb.cluster);
      const key = `${ca}|${cb}`;
      let hit = out.get(key);
      if (!hit) out.set(key, (hit = { ca, cb, counts: { related: 0, semantic: 0, project: 0, keyword: 0, refs: 0 } }));
      hit.counts[EDGE_STYLE[e.kind].group]++;
    });
    return { bundles: [...out.values()], intra: inner };
  }, [data, hiddenCats, edgeIdx]);

  // Hand the live values to the draw loop through a ref (no React render on every frame)
  const live = useRef({ data, selected, focusCluster, hover, edgesOn, hiddenCats, rotate, matches, neighbourSet, index, clusterColor, edgeIdx, bundles, clusterById, intra, adjacency });
  live.current = { data, selected, focusCluster, hover, edgesOn, hiddenCats, rotate, matches, neighbourSet, index, clusterColor, edgeIdx, bundles, clusterById, intra, adjacency };

  const base = () => {
    const c = canvasRef.current;
    return c ? Math.min(c.clientWidth, c.clientHeight) * 0.46 : 300;
  };
  const toWorld = (sx: number, sy: number) => {
    const c = canvasRef.current!;
    const { x, y, z, rot } = cam.current;
    const dx = (sx - c.clientWidth / 2) / (base() * z);
    const dy = (sy - c.clientHeight / 2) / (base() * z);
    const cos = Math.cos(-rot), sin = Math.sin(-rot);
    return { x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos };
  };
  const flyTo = useCallback((to: Partial<Camera>, ms = 900) => {
    const from = { ...cam.current };
    flight.current = { from, to: { ...from, ...to }, t0: performance.now(), ms: reduced ? 1 : ms };
    requestDraw();
  }, [reduced, requestDraw]);

  const selectNode = useCallback((id: string | null, fly = true) => {
    setSelected(id);
    setFocusAnchor(null);
    if (id && fly) {
      const n = live.current.data?.nodes[live.current.index.get(id) ?? -1];
      if (n) flyTo({ x: n.x, y: n.y, z: Math.max(cam.current.z, 3.2) });
    }
  }, [flyTo]);
  const selectCluster = useCallback((c: GalaxyCluster) => {
    setSelected(null);
    setFocusAnchor(c.anchor);
    flyTo({ x: c.x, y: c.y, z: Math.min(8, Math.max(1.6, 0.34 / Math.max(c.radius, 0.02))) });
  }, [flyTo]);

  // Distant star dust: fixed, shifts with parallax (no twinkle: a still scene must not need a full redraw)
  const dust = useMemo(() => { const r = seeded(7); return Array.from({ length: 700 }, () => ({ x: r(), y: r(), r: 0.3 + r() * 0.9, a: 0.12 + r() * 0.45, d: 0.05 + r() * 0.25 })); }, []);

  // Two layers. The base canvas (dust, nebulae, links, stars, labels) is drawn only when something
  // changes: data, selection, filter, camera, size. The top canvas is cheap: star twinkle, the signal
  // running along the links of the selected star and the pulse ring. In a still scene only the top layer
  // is drawn, at sparse frames (twinkle), and not at all with the reduced-motion preference. No frame
  // is drawn while the canvas is off screen or the tab is hidden.
  useEffect(() => {
    const canvas = canvasRef.current;
    const fx = fxRef.current;
    if (!canvas || !fx) return;
    const ctx = canvas.getContext('2d')!;
    const fctx = fx.getContext('2d')!;
    let raf = 0;
    let idle = 0;
    let last = performance.now();
    let onScreen = true;
    let alive = true;
    /** Whether the base layer needs a redraw (state or camera changed) */
    let dirty = true;
    /** Stars drawn on screen in the last base draw and their brightness: the top layer's twinkle uses these */
    let starIdx = new Int32Array(0);
    let starAlpha = new Float32Array(0);
    let starCount = 0;
    const schedule = (base: boolean) => {
      if (base) dirty = true;
      if (!alive || raf || !onScreen || document.hidden) return;
      if (idle) { clearTimeout(idle); idle = 0; }
      raf = requestAnimationFrame(frame);
    };
    const frame = (now: number) => {
      raf = 0;
      const dt = Math.min(64, now - last);
      last = now;
      const moving = advance(now, dt);
      const changed = dirty || moving;
      if (changed) { drawBase(now); dirty = false; }
      // No twinkle while the camera or the state changes: on motion frames the work is on the base layer only
      drawFx(now, !changed);
      if (moving || (!!live.current.selected && !reduced)) schedule(false);
      else if (!reduced) idle = window.setTimeout(() => { idle = 0; schedule(false); }, AMBIENT_MS);
    };
    /** Camera flight and slow rotation; true if the camera changed on this frame */
    const advance = (now: number, dt: number): boolean => {
      const { selected, focusCluster, rotate } = live.current;
      if (flight.current) {
        const f = flight.current;
        const t = Math.min(1, (now - f.t0) / f.ms);
        const k = easeOut(t);
        const zk = Math.exp(Math.log(f.from.z) + (Math.log(f.to.z) - Math.log(f.from.z)) * k);
        cam.current = { x: f.from.x + (f.to.x - f.from.x) * k, y: f.from.y + (f.to.y - f.from.y) * k, z: zk, rot: f.from.rot + (f.to.rot - f.from.rot) * k };
        if (t >= 1) flight.current = null;
        return true;
      }
      if (rotate && !reduced && !selected && focusCluster === null && !dragging.current) {
        cam.current.rot += dt * 0.000035;
        return true;
      }
      return false;
    };
    const fit = (c: HTMLCanvasElement, g: CanvasRenderingContext2D) => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = c.clientWidth, h = c.clientHeight;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      return { w, h };
    };

    const drawBase = (now: number) => {
      const { data, selected, focusCluster, hover, edgesOn, hiddenCats, matches, neighbourSet, clusterColor, edgeIdx, bundles, clusterById, intra } = live.current;
      const { w, h } = fit(canvas, ctx);
      const { x: cx, y: cy, z, rot } = cam.current;
      const B = Math.min(w, h) * 0.46 * z;
      const cos = Math.cos(rot), sin = Math.sin(rot);
      const px = (x: number, y: number): [number, number] => {
        const dx = x - cx, dy = y - cy;
        return [w / 2 + (dx * cos - dy * sin) * B, h / 2 + (dx * sin + dy * cos) * B];
      };
      /** A line with both end points off the same side of the screen is invisible: not drawn at all */
      const off = (x1: number, y1: number, x2: number, y2: number) => (x1 < 0 && x2 < 0) || (x1 > w && x2 > w) || (y1 < 0 && y2 < 0) || (y1 > h && y2 > h);

      // Space: dust in brightness buckets with one fill each (6 state changes instead of 700)
      ctx.fillStyle = '#040406';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#dfe3ff';
      for (let bucket = 0; bucket < 6; bucket++) {
        ctx.globalAlpha = 0.1 + bucket * 0.08;
        ctx.beginPath();
        for (const s of dust) {
          if (Math.min(5, Math.floor((s.a - 0.12) / 0.075)) !== bucket) continue;
          ctx.rect(((s.x * w - cx * B * s.d) % w + w) % w, ((s.y * h - cy * B * s.d) % h + h) % h, s.r, s.r);
        }
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      starCount = 0;
      if (!data) return;

      // Galaxy core
      ctx.globalCompositeOperation = 'lighter';
      const [gx, gy] = px(0, 0);
      const core = ctx.createRadialGradient(gx, gy, 0, gx, gy, B * 0.9);
      core.addColorStop(0, 'rgba(255,190,150,0.10)');
      core.addColorStop(0.35, 'rgba(160,140,255,0.05)');
      core.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = core;
      ctx.fillRect(0, 0, w, h);

      // Nebulae (themes): an image drawn in advance per colour and density
      for (const c of data.clusters) {
        const [x, y] = px(c.x, c.y);
        const r = Math.max(24, c.radius * B * 2.1);
        if (x + r < 0 || y + r < 0 || x - r > w || y - r > h) continue;
        const on = focusCluster === c.id;
        ctx.drawImage(nebula(clusterColor.get(c.id) ?? '#ece8ff', on ? '38' : c.summary ? '22' : '14', on ? '14' : '08'), x - r, y - r, r * 2, r * 2);
      }

      // Screen position of the stars (the hit test and the top layer use it too)
      const n = data.nodes.length;
      if (screen.current.sx.length !== n) screen.current = { sx: new Float32Array(n), sy: new Float32Array(n), sr: new Float32Array(n) };
      if (starIdx.length !== n) { starIdx = new Int32Array(n); starAlpha = new Float32Array(n); }
      const { sx, sy, sr } = screen.current;
      const zScale = Math.min(3, Math.max(0.65, Math.sqrt(z)));
      for (let i = 0; i < n; i++) {
        const node = data.nodes[i]!;
        const [x, y] = px(node.x, node.y);
        sx[i] = x; sy[i] = y;
        sr[i] = (node.kind === 'memory' ? 1.5 + Math.sqrt(node.uses) * 0.7 + Math.min(node.degree, 14) * 0.28 + (node.pinned ? 1.2 : 0) : 2.2) * zScale;
      }
      const visible = (node: GalaxyNode) => !(node.kind === 'memory' && hiddenCats.has(node.category ?? 'fact'));
      const lit = (id: string) => !selected || id === selected || neighbourSet.has(id);

      // Links. Detail depends on zoom: far away, links between clusters are one bundled line per
      // cluster pair (thickness = link count) and the count of links inside a cluster is in its label;
      // on zooming in the bundled lines fade and the links appear one by one. The links of the selected
      // star and of the focused theme are drawn one by one at every zoom. Links are collected in
      // buckets of the same style and drawn together.
      const reveal = smooth(LOD_FROM, LOD_TO, z);
      const buckets = new Map<string, { kind: Kind; bundle: boolean; alpha: number; width: number; pts: number[] }>();
      const push = (kind: Kind, bundle: boolean, alpha: number, width: number, x1: number, y1: number, x2: number, y2: number) => {
        if (alpha < 0.012) return;
        // A straight line is clipped to the screen (Liang–Barsky): zoomed in, lines whose ends ran thousands
        // of pixels off screen slowed the software raster down (frames got 27% faster at z=8). Arcs (approved links) are not clipped.
        if (bundle || kind !== 'related') {
          const dx = x2 - x1, dy = y2 - y1;
          let t0 = 0, t1 = 1;
          for (const [pp, q] of [[-dx, x1 + 2], [dx, w + 2 - x1], [-dy, y1 + 2], [dy, h + 2 - y1]] as const) {
            if (pp === 0) { if (q < 0) return; continue; }
            const t = q / pp;
            if (pp < 0) { if (t > t1) return; if (t > t0) t0 = t; } else { if (t < t0) return; if (t < t1) t1 = t; }
          }
          if (t0 > 0 || t1 < 1) { const ox = x1, oy = y1; x1 = ox + dx * t0; y1 = oy + dy * t0; x2 = ox + dx * t1; y2 = oy + dy * t1; }
        }
        const qa = Math.round(Math.min(1, alpha) * 40) / 40;
        const qw = Math.round(width * 4) / 4;
        const key = `${kind}|${bundle ? 1 : 0}|${qa}|${qw}`;
        let bk = buckets.get(key);
        if (!bk) buckets.set(key, (bk = { kind, bundle, alpha: qa, width: qw, pts: [] }));
        bk.pts.push(x1, y1, x2, y2);
      };
      if (reveal < 1) {
        for (const bd of bundles) {
          // Total links in the groups that are on; the colour comes from the on group with the most links
          let count = 0, top: Group = 'semantic', topN = -1;
          for (const g of GROUP_KEYS) if (edgesOn[g] && bd.counts[g]) { count += bd.counts[g]; if (bd.counts[g] > topN) { topN = bd.counts[g]; top = g; } }
          if (!count) continue;
          const c1 = clusterById.get(bd.ca), c2 = clusterById.get(bd.cb);
          if (!c1 || !c2) continue;
          const [x1, y1] = px(c1.x, c1.y), [x2, y2] = px(c2.x, c2.y);
          if (off(x1, y1, x2, y2)) continue;
          let alpha = (0.05 + Math.min(0.3, Math.sqrt(count) * 0.042)) * (1 - reveal);
          if (selected) alpha *= 0.3;
          else if (focusCluster !== null) alpha *= bd.ca === focusCluster || bd.cb === focusCluster ? 1.5 : 0.3;
          push(GROUP_KIND[top], true, alpha, (0.5 + Math.log2(1 + count) * 0.5) * Math.min(2, zScale), x1, y1, x2, y2);
        }
      }
      const edges = data.edges;
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i]!;
        if (!edgesOn[EDGE_STYLE[e.kind].group]) continue;
        const a = edgeIdx.a[i]!, b = edgeIdx.b[i]!;
        if (a < 0 || b < 0) continue;
        const na = data.nodes[a]!, nb = data.nodes[b]!;
        if (!visible(na) || !visible(nb)) continue;
        const touching = !!selected && (e.source === selected || e.target === selected);
        const inFocus = focusCluster !== null && na.cluster === focusCluster && nb.cluster === focusCluster;
        const shown = touching || inFocus ? 1 : reveal;
        if (shown <= 0) continue;
        if (off(sx[a]!, sy[a]!, sx[b]!, sy[b]!)) continue;
        let alpha = e.kind === 'related' ? 0.55 : e.kind === 'semantic' ? 0.12 + e.weight * 0.26 : e.kind === 'project' ? 0.16 : e.kind === 'keyword' ? 0.14 : e.kind === 'shared' ? 0.34 : 0.5;
        if (selected) alpha = touching ? (e.kind === 'related' ? 1 : 0.8) : alpha * 0.14;
        else if (focusCluster !== null) alpha = inFocus ? alpha * 2.2 : alpha * 0.25;
        push(e.kind, false, alpha * shown, (e.kind === 'related' ? 1.4 : e.kind === 'semantic' ? 0.8 : 0.7) * Math.min(2, zScale) * (touching ? 1.6 : 1), sx[a]!, sy[a]!, sx[b]!, sy[b]!);
      }
      // The style is set once per bucket and the links are drawn as consecutive single lines. Measured (4681 links):
      // with GPU drawing consecutive lines of the same style are batched, ~4.5 times faster than changing the
      // style on every line; one big path was slower than single lines with CPU drawing (software raster)
      for (const bk of buckets.values()) {
        ctx.strokeStyle = `rgba(${EDGE_STYLE[bk.kind].color},${bk.alpha})`;
        ctx.lineWidth = bk.width;
        ctx.setLineDash(bk.bundle ? [] : bk.kind === 'vault' || bk.kind === 'doc' || bk.kind === 'shared' ? [3, 4] : bk.kind === 'keyword' ? [1, 3] : []);
        const p = bk.pts;
        for (let j = 0; j < p.length; j += 4) {
          ctx.beginPath();
          ctx.moveTo(p[j]!, p[j + 1]!);
          if (bk.kind === 'related' && !bk.bundle) {
            // Approved links draw a slight arc, to stand apart from the straight lines
            const mx = (p[j]! + p[j + 2]!) / 2, my = (p[j + 1]! + p[j + 3]!) / 2;
            ctx.quadraticCurveTo(mx - (p[j + 3]! - p[j + 1]!) * 0.12, my + (p[j + 2]! - p[j]!) * 0.12, p[j + 2]!, p[j + 3]!);
          } else ctx.lineTo(p[j + 2]!, p[j + 3]!);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      // Stars (the changing share of the twinkle is on the top layer)
      for (let i = 0; i < n; i++) {
        const node = data.nodes[i]!;
        const x = sx[i]!, y = sy[i]!, r = sr[i]!;
        if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;
        if (!visible(node)) continue;
        let alpha = lit(node.id) ? 1 : 0.12;
        if (!selected && focusCluster !== null && node.cluster !== focusCluster) alpha = 0.22;
        if (matches.size && !matches.has(node.id)) alpha *= 0.25;
        // Retired (history of a system no longer running) shines dimly
        if (node.passive) alpha *= 0.35;
        starIdx[starCount] = i;
        starAlpha[starCount++] = alpha;
        ctx.globalAlpha = alpha * TWINKLE_BASE;
        const size = r * 7;
        ctx.drawImage(sprite(colorOf(node)), x - size / 2, y - size / 2, size, size);
        ctx.globalAlpha = alpha;
        if (node.kind === 'vault') {
          // Pulsar: a beam at a fixed angle (rotating it would redraw the whole scene on every frame)
          const ang = hash(node.id) * 6.28;
          ctx.strokeStyle = `rgba(94,242,255,${0.55 * alpha})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x - Math.cos(ang) * r * 5, y - Math.sin(ang) * r * 5);
          ctx.lineTo(x + Math.cos(ang) * r * 5, y + Math.sin(ang) * r * 5);
          ctx.stroke();
        } else if (node.kind === 'doc') {
          ctx.strokeStyle = `rgba(213,140,255,${0.7 * alpha})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(x, y, r * 2.4, 0, Math.PI * 2);
          ctx.stroke();
        } else if (node.pinned) {
          // Pinned entry: diffraction spikes
          ctx.strokeStyle = `rgba(255,255,255,${0.45 * alpha})`;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(x - r * 6, y); ctx.lineTo(x + r * 6, y);
          ctx.moveTo(x, y - r * 6); ctx.lineTo(x, y + r * 6);
          ctx.stroke();
        }
        if (node.id !== selected && (matches.has(node.id) || hover?.id === node.id)) {
          ctx.strokeStyle = 'rgba(242,240,236,0.6)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(x, y, r * 2.6 + 4, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';

      // Labels: constellation names from afar, star names up close. An overlapping label is not drawn.
      labelBoxes.current = [];
      const placed = [...obstacles.current];
      const fits = (b: { x: number; y: number; w: number; h: number }) => !placed.some((o) => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
      ctx.textBaseline = 'middle';
      if (z < 4.5) {
        const order = [...data.clusters].sort((a, b) => (b.id === focusCluster ? 1 : 0) - (a.id === focusCluster ? 1 : 0) || b.size - a.size);
        for (const c of order) {
          if (c.size < 2 && data.clusters.length > 6) continue;
          const [x, y] = px(c.x, c.y);
          const r = Math.max(24, c.radius * B * 2.1);
          const ly = y - Math.min(r * 0.75, 90);
          if (x < -100 || x > w + 100 || ly < -20 || ly > h + 20) continue;
          const on = focusCluster === c.id;
          ctx.font = `400 ${on ? 15 : 12}px Anton, Impact, sans-serif`;
          ctx.textAlign = 'center';
          const name = c.name.toLocaleUpperCase();
          const tw = ctx.measureText(name).width;
          const box = { x: x - Math.max(tw, 90) / 2 - 6, y: ly - 12, w: Math.max(tw, 90) + 12, h: 32 };
          if (!fits(box)) continue;
          placed.push(box);
          ctx.fillStyle = `rgba(242,240,236,${on ? 0.95 : c.summary ? 0.72 : 0.45})`;
          ctx.fillText(name, x, ly);
          ctx.font = '300 10px "IBM Plex Mono", monospace';
          ctx.fillStyle = 'rgba(242,240,236,0.4)';
          // Links inside a cluster that are not drawn one by one from afar show as a number: no data is lost
          const inner = intra.get(c.id) ?? 0;
          ctx.fillText(`${plural(c.size, 'star')}${inner ? ` · ${plural(inner, 'inner link')}` : ''}${c.summary ? '' : ' · awaiting summary'}`, x, ly + 14);
          labelBoxes.current.push({ id: c.id, ...box });
        }
      }
      // Areas when seen from afar (only those the model has summarized): the big picture above the themes, faint wide lettering;
      // placed after cluster labels and UI layers, not drawn if it overlaps
      if (z < 1.6 && data.areas?.length) {
        ctx.textAlign = 'center';
        ctx.font = '400 18px Anton, Impact, sans-serif';
        for (const a of data.areas) {
          if (!a.summary) continue;
          const [x, y] = px(a.x, a.y);
          const name = a.name.toLocaleUpperCase().split('').join(' ');
          const tw = ctx.measureText(name).width;
          const box = { x: x - tw / 2 - 8, y: y - 14, w: tw + 16, h: 28 };
          if (x < -150 || x > w + 150 || y < -30 || y > h + 30 || !fits(box)) continue;
          placed.push(box);
          ctx.fillStyle = 'rgba(155,124,255,0.34)';
          ctx.fillText(name, x, y);
        }
      }
      const idx = live.current.index;
      const labelIds = new Set<string>();
      if (selected) { labelIds.add(selected); for (const id of neighbourSet) labelIds.add(id); }
      if (hover) labelIds.add(hover.id);
      if (z >= 3) {
        const ranked: number[] = [];
        for (let i = 0; i < n; i++) if (sx[i]! > 0 && sx[i]! < w && sy[i]! > 0 && sy[i]! < h) ranked.push(i);
        ranked.sort((a, b) => sr[b]! - sr[a]!);
        for (const i of ranked.slice(0, Math.round(12 * Math.min(z, 8)))) labelIds.add(data.nodes[i]!.id);
      }
      ctx.font = '300 11px "IBM Plex Mono", monospace';
      ctx.textAlign = 'left';
      // The label of the selected star is always placed first
      const labelOrder = [...labelIds].sort((a, b) => (b === selected ? 1 : 0) - (a === selected ? 1 : 0) || (b === hover?.id ? 1 : 0) - (a === hover?.id ? 1 : 0));
      for (const id of labelOrder) {
        const i = idx.get(id);
        if (i === undefined) continue;
        const node = data.nodes[i]!;
        if (!visible(node)) continue;
        const raw = node.kind === 'memory' ? node.key : node.label;
        const text = raw.length > 36 ? `${raw.slice(0, 35)}…` : raw;
        const x = sx[i]! + sr[i]! * 2.4 + 6, y = sy[i]!;
        const box = { x: x - 2, y: y - 8, w: ctx.measureText(text).width + 4, h: 16 };
        if (id !== selected && !fits(box)) continue;
        placed.push(box);
        ctx.fillStyle = id === selected ? 'rgba(255,255,255,0.98)' : `rgba(242,240,236,${lit(id) ? 0.78 : 0.3})`;
        ctx.fillText(text, x, y);
      }
    };

    /** Top layer: the changing share of the twinkle, the signal of the selected star and the pulse ring */
    let fxEmpty = false;
    const drawFx = (now: number, twinkle: boolean) => {
      const { data, selected, edgesOn, hiddenCats, adjacency } = live.current;
      const busy = !!data && (twinkle && !reduced || !!selected);
      // With nothing to draw the top layer is cleared once and then left alone
      if (!busy && fxEmpty) return;
      const { w, h } = fit(fx, fctx);
      fctx.clearRect(0, 0, w, h);
      fxEmpty = !busy;
      // An empty top layer is hidden: the compositor must not blend an extra full-screen layer on every frame
      fx.style.visibility = busy ? 'visible' : 'hidden';
      if (!data || !busy) return;
      const time = reduced ? 0 : now / 1000;
      const { sx, sy, sr } = screen.current;
      fctx.globalCompositeOperation = 'lighter';
      if (!reduced && twinkle) {
        for (let k = 0; k < starCount; k++) {
          const i = starIdx[k]!;
          const node = data.nodes[i];
          if (!node) continue;
          const wave = node.kind === 'memory' ? 0.5 + 0.5 * Math.sin(time * (0.8 + (node.uses > 0 ? 1.4 : 0)) + hash(node.id) * 6.28) : 0.5 + 0.5 * Math.sin(time * 3 + hash(node.id) * 6.28);
          fctx.globalAlpha = starAlpha[k]! * (1 - TWINKLE_BASE) * wave;
          const size = sr[i]! * 7;
          fctx.drawImage(sprite(colorOf(node)), sx[i]! - size / 2, sy[i]! - size / 2, size, size);
        }
      }
      const s = selected ? live.current.index.get(selected) : undefined;
      if (s !== undefined && sx.length > s) {
        // The signal running along the links of the selected star
        if (!reduced) {
          for (const link of adjacency.get(selected!) ?? []) {
            if (!edgesOn[EDGE_STYLE[link.kind].group]) continue;
            const o = live.current.index.get(link.id);
            if (o === undefined) continue;
            const other = data.nodes[o]!;
            if (other.kind === 'memory' && hiddenCats.has(other.category ?? 'fact')) continue;
            const t = (time * 0.5 + hash(selected! + link.id)) % 1;
            const qx = sx[s]! + (sx[o]! - sx[s]!) * t, qy = sy[s]! + (sy[o]! - sy[s]!) * t;
            if (qx < -10 || qy < -10 || qx > w + 10 || qy > h + 10) continue;
            fctx.globalAlpha = 1;
            fctx.drawImage(sprite(`#${rgbHex(EDGE_STYLE[link.kind].color)}`), qx - 7, qy - 7, 14, 14);
          }
        }
        fctx.globalCompositeOperation = 'source-over';
        fctx.globalAlpha = 1;
        fctx.strokeStyle = 'rgba(255,111,94,0.95)';
        fctx.lineWidth = 1;
        fctx.beginPath();
        fctx.arc(sx[s]!, sy[s]!, sr[s]! * 2.6 + (reduced ? 0 : Math.sin(time * 3) * 1.5) + 4, 0, Math.PI * 2);
        fctx.stroke();
      }
      fctx.globalAlpha = 1;
      fctx.globalCompositeOperation = 'source-over';
    };

    wake.current = () => schedule(true);
    // Draw no frames for a canvas that is off screen (scrolled away); one frame is enough once it is visible
    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
        onScreen = entries.some((e) => e.isIntersecting);
        if (onScreen) schedule(true);
        else { cancelAnimationFrame(raf); raf = 0; clearTimeout(idle); idle = 0; }
      })
      : null;
    io?.observe(canvas);
    const onVisible = () => { if (!document.hidden) schedule(true); };
    document.addEventListener('visibilitychange', onVisible);
    const ro = new ResizeObserver(() => schedule(true));
    ro.observe(canvas);
    // Once Anton/Plex have loaded, redraw the labels in the right font (a still scene would not do it by itself)
    void document.fonts?.ready.then(() => schedule(true));
    schedule(true);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      clearTimeout(idle);
      io?.disconnect();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      wake.current = () => undefined;
    };
  }, [dust, reduced]);

  // Ask for one frame when state that affects the drawing changes (live values are read from the live ref)
  useEffect(() => { requestDraw(); }, [data, selected, focusCluster, hover?.id, edgesOn, hiddenCats, rotate, matches, neighbourSet, clusterColor, bundles, requestDraw]);

  useEffect(() => {
    const measure = () => {
      const c = canvasRef.current?.getBoundingClientRect();
      if (!c) return;
      obstacles.current = [headRef.current, searchBoxRef.current, legendRef.current, panelRef.current]
        .map((el) => el?.getBoundingClientRect())
        .filter((r): r is DOMRect => !!r && r.width > 0)
        .map((r) => ({ x: r.left - c.left - 6, y: r.top - c.top - 6, w: r.width + 12, h: r.height + 12 }));
      requestDraw();
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const el of [canvasRef.current, headRef.current, searchBoxRef.current, legendRef.current, panelRef.current]) if (el) ro.observe(el);
    // On a narrow screen the panel slides with a transform; ResizeObserver does not see that, measure again when the transition ends
    const panel = panelRef.current;
    panel?.addEventListener('transitionend', measure);
    return () => {
      ro.disconnect();
      panel?.removeEventListener('transitionend', measure);
    };
  }, [data, selected, focusCluster, sheet, requestDraw]);

  // Interaction: drag, pinch, wheel, click, double click
  const dragging = useRef(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const downAt = useRef<{ x: number; y: number; t: number } | null>(null);
  const pinch = useRef<number | null>(null);

  const hit = (x: number, y: number): string | null => {
    const d = live.current.data;
    if (!d) return null;
    const { sx, sy, sr } = screen.current;
    let best: string | null = null;
    let bestD = Infinity;
    for (let i = 0; i < d.nodes.length; i++) {
      const node = d.nodes[i]!;
      if (node.kind === 'memory' && live.current.hiddenCats.has(node.category ?? 'fact')) continue;
      const dist = Math.hypot(sx[i]! - x, sy[i]! - y);
      if (dist < Math.max(10, sr[i]! * 2.6) && dist < bestD) { bestD = dist; best = node.id; }
    }
    return best;
  };
  const placeTip = (x: number, y: number) => {
    const el = tipRef.current;
    if (!el) return;
    el.style.left = `${Math.min(x + 16, (canvasRef.current?.clientWidth ?? 800) - 300)}px`;
    el.style.top = `${y + 16}px`;
  };
  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const zoomAt = (x: number, y: number, factor: number) => {
    const before = toWorld(x, y);
    const c = cam.current;
    c.z = Math.min(40, Math.max(0.35, c.z * factor));
    const after = toWorld(x, y);
    c.x += before.x - after.x;
    c.y += before.y - after.y;
    flight.current = null;
    requestDraw();
  };

  const onPointerDown = (e: React.PointerEvent) => {
    canvasRef.current!.setPointerCapture(e.pointerId);
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    downAt.current = { ...p, t: performance.now() };
    dragging.current = true;
    flight.current = null;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = Math.hypot(a!.x - b!.x, a!.y - b!.y);
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = local(e);
    const prev = pointers.current.get(e.pointerId);
    if (prev && dragging.current) {
      pointers.current.set(e.pointerId, p);
      if (pointers.current.size === 2 && pinch.current) {
        const [a, b] = [...pointers.current.values()];
        const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
        zoomAt((a!.x + b!.x) / 2, (a!.y + b!.y) / 2, d / pinch.current);
        pinch.current = d;
        return;
      }
      const w0 = toWorld(prev.x, prev.y), w1 = toWorld(p.x, p.y);
      cam.current.x -= w1.x - w0.x;
      cam.current.y -= w1.y - w0.y;
      requestDraw();
      return;
    }
    const id = hit(p.x, p.y);
    // Moving over the same star triggers no React render; the tooltip is moved directly
    if (id && id === live.current.hover?.id) { placeTip(p.x, p.y); return; }
    setHover(id ? { id, x: p.x, y: p.y } : null);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const p = local(e);
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (!pointers.current.size) dragging.current = false;
    const d = downAt.current;
    if (d && Math.hypot(p.x - d.x, p.y - d.y) < 5 && performance.now() - d.t < 400) {
      const label = labelBoxes.current.find((b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h);
      const id = hit(p.x, p.y);
      if (id) selectNode(id, false);
      else if (label) { const c = live.current.data?.clusters.find((x) => x.id === label.id); if (c) selectCluster(c); }
      else { setSelected(null); setFocusAnchor(null); }
    }
    downAt.current = null;
    requestDraw(); // the drag ended: rotation, if on, starts again
  };
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      zoomAt(p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)));
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  });
  const onDoubleClick = (e: React.MouseEvent) => {
    const p = local(e);
    const w = toWorld(p.x, p.y);
    flyTo({ x: w.x, y: w.y, z: Math.min(40, cam.current.z * 2.4) }, 600);
  };
  const onKey = (e: React.KeyboardEvent) => {
    const step = 0.15 / cam.current.z;
    if (e.key === '/' ) { e.preventDefault(); searchRef.current?.focus(); }
    else if (e.key === 'Escape') { setSelected(null); setFocusAnchor(null); }
    else if (e.key === '+' || e.key === '=') flyTo({ z: Math.min(40, cam.current.z * 1.6) }, 300);
    else if (e.key === '-') flyTo({ z: Math.max(0.35, cam.current.z / 1.6) }, 300);
    else if (e.key === '0') flyTo({ x: 0, y: 0, z: 1, rot: 0 });
    else if (e.key === 'ArrowLeft') cam.current.x -= step;
    else if (e.key === 'ArrowRight') cam.current.x += step;
    else if (e.key === 'ArrowUp') cam.current.y -= step;
    else if (e.key === 'ArrowDown') cam.current.y += step;
    else if (e.key.toLowerCase() === 'r') { if (!reduced) setRotate((v) => !v); }
    else return;
    e.preventDefault();
    requestDraw();
  };

  const selectedNode = selected && data ? data.nodes[index.get(selected) ?? -1] ?? null : null;
  const clusterOf = (id: number) => data?.clusters.find((c) => c.id === id) ?? null;
  const hoverNode = hover && data ? data.nodes[index.get(hover.id) ?? -1] : null;
  const linkGroups = useMemo(() => {
    if (!selected || !data) return [];
    const groups: Record<Kind, GalaxyNode[]> = { related: [], semantic: [], project: [], keyword: [], shared: [], vault: [], doc: [] };
    for (const a of adjacency.get(selected) ?? []) { const n = data.nodes[index.get(a.id) ?? -1]; if (n) groups[a.kind].push(n); }
    return (Object.keys(groups) as Kind[]).filter((k) => groups[k].length).map((k) => ({ kind: k, nodes: groups[k] }));
  }, [selected, data, adjacency, index]);
  /** Typed relations of the selected star: neighbour → a directed label such as "depends on →" / "← part of" */
  const relLabels = useMemo(() => {
    const out = new Map<string, string>();
    if (!selected || !data) return out;
    const names: Record<string, string> = { depends_on: 'depends on', part_of: 'part of', cause_of: 'cause of' };
    for (const e of data.edges) {
      if (e.kind !== 'related' || !e.rel || e.rel === 'related') continue;
      if (e.source === selected) out.set(e.target, `${names[e.rel]} →`);
      else if (e.target === selected) out.set(e.source, `← ${names[e.rel]}`);
    }
    return out;
  }, [selected, data]);
  // Narrow-screen panel: opens when a star/cluster is selected and drops when the selection is cleared; in between the button toggles it by hand.
  // It opens on an error so that "Try again" is visible.
  const hasDetail = !!selectedNode || !!focus;
  useEffect(() => { setSheet(hasDetail); }, [hasDetail]);
  useEffect(() => { if (error) setSheet(true); }, [error]);

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const first = data?.nodes.find((n) => matches.has(n.id));
    if (first) selectNode(first.id);
  };

  return (
    <div className="sky" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="sky-canvas"
        tabIndex={0}
        role="img"
        aria-label={data ? `Memory sky: ${data.nodes.length} stars, ${data.edges.length} links, ${data.clusters.length} constellations. From afar, links between clusters are bundled lines; zoomed in they show one by one. Keyboard: arrow keys pan, + and - zoom, / searches, 0 returns to the centre, R toggles rotation.` : 'Loading the memory sky'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => setHover(null)}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKey}
      />
      <canvas ref={fxRef} className="sky-fx" aria-hidden="true" />

      <header className="sky-head" ref={headRef}>
        <h1>Neuron map<b>.</b></h1>
        <p>
          {data ? (
            <>
              <span>{data.nodes.filter((n) => n.kind === 'memory').length} stars</span>
              <span>{data.edges.length} links</span>
              <span>{data.clusters.length} constellations</span>
              <span>{data.clusters.filter((c) => c.summary).length} summarized themes</span>
              {!data.semantic && <span className="warn">semantic model off: clusters by project/category</span>}
            </>
          ) : loading ? 'Computing the sky…' : null}
        </p>
        <div className="sky-toggles" role="toolbar" aria-label="Map controls">
          {GROUPS.map((g) => (
            <button key={g.key} type="button" aria-pressed={edgesOn[g.key]} className={`sky-chip ${edgesOn[g.key] ? 'on' : ''}`} onClick={() => setEdgesOn((s) => ({ ...s, [g.key]: !s[g.key] }))}>
              <i style={{ background: `rgb(${g.color})` }} />
              {g.label}
            </button>
          ))}
          <button type="button" aria-pressed={rotate} className={`sky-chip ${rotate ? 'on' : ''}`} onClick={() => setRotate((v) => !v)} disabled={reduced}>Rotate</button>
          <button type="button" className="sky-chip" onClick={() => { setSelected(null); setFocusAnchor(null); flyTo({ x: 0, y: 0, z: 1, rot: 0 }); }}>Centre</button>
          <button type="button" className="sky-chip" onClick={() => void load()} disabled={loading}>{loading ? 'Loading' : 'Refresh'}</button>
        </div>
      </header>

      <form onSubmit={submitSearch} className="sky-search" ref={searchBoxRef}>
        <input ref={searchRef} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search stars  ( / )" aria-label="Search memory" />
        {query && <span className="count" aria-live="polite">{matches.size} matches</span>}
      </form>

      <div className="sky-legend" ref={legendRef} role="group" aria-label="Category filter (stellar spectral classes)">
        {Object.entries(SPECTRAL).filter(([k]) => catCounts.has(k)).map(([k, v]) => (
          <button key={k} type="button" aria-pressed={!hiddenCats.has(k)} className={hiddenCats.has(k) ? 'off' : ''} onClick={() => setHiddenCats((s) => { const next = new Set(s); if (next.has(k)) next.delete(k); else next.add(k); return next; })}>
            <i style={{ background: v.color, boxShadow: `0 0 10px ${v.color}` }} />
            <span>{v.label}</span>
            <small>{v.cls} · {catCounts.get(k)}</small>
          </button>
        ))}
        <span className="sky-legend-extra"><i style={{ background: VAULT }} />Vault · pulsar</span>
        <span className="sky-legend-extra"><i className="ring" style={{ borderColor: DOC }} />Document · ring</span>
      </div>

      {hoverNode && hover && !selected && (
        <div className="sky-tip" ref={tipRef} style={{ left: Math.min(hover.x + 16, (canvasRef.current?.clientWidth ?? 800) - 300), top: hover.y + 16 }}>
          <b>{hoverNode.kind === 'memory' ? hoverNode.key : hoverNode.label}</b>
          <span>{hoverNode.kind === 'memory' ? hoverNode.text : hoverNode.kind === 'vault' ? 'Vault record' : 'Knowledge document'}</span>
        </div>
      )}

      <aside ref={panelRef} className={`sky-panel ${sheet ? 'open' : ''}`}>
        {/* Visible on a narrow screen only: this button is the 56 px tip of the lowered panel */}
        <button type="button" className="sky-sheet-toggle" aria-expanded={sheet} aria-controls="sky-panel-body" onClick={() => setSheet((v) => !v)}>
          <span>{selectedNode ? 'Star details' : focus ? 'Constellation' : error ? 'Could not load the map' : 'Constellations'}</span>
          <b aria-hidden="true">{sheet ? '↓' : '↑'}</b>
        </button>
        {/* Tab must not reach the invisible buttons of the lowered panel */}
        <div id="sky-panel-body" aria-live="polite" inert={narrow && !sheet}>
          {selectedNode ? (
            <StarDetail node={selectedNode} cluster={clusterOf(selectedNode.cluster)} groups={linkGroups} rels={relLabels} onPick={(id) => selectNode(id)} onCluster={(c) => selectCluster(c)} onClose={() => setSelected(null)} />
          ) : focus ? (
            <ClusterDetail key={focus.anchor} cluster={focus} area={data?.areas?.find((a) => a.id === focus.area) ?? null} nodes={(data?.nodes ?? []).filter((n) => n.cluster === focus.id && n.kind === 'memory')} onPick={(id) => selectNode(id)} onClose={() => setFocusAnchor(null)} onSummarize={summarizeCluster} />
          ) : (
            <SkyGuide data={data} error={error} loading={loading} onCluster={selectCluster} onRetry={() => void load()} />
          )}
        </div>
      </aside>
    </div>
  );
}

function rgbHex(rgb: string): string {
  return rgb.split(',').map((x) => Number(x).toString(16).padStart(2, '0')).join('');
}

function StarDetail({ node, cluster, groups, rels, onPick, onCluster, onClose }: { node: GalaxyNode; cluster: GalaxyCluster | null; groups: Array<{ kind: Kind; nodes: GalaxyNode[] }>; rels: Map<string, string>; onPick: (id: string) => void; onCluster: (c: GalaxyCluster) => void; onClose: () => void }) {
  const spec = SPECTRAL[node.category ?? ''];
  const conflicts = cluster?.conflicts.filter((c) => c.a === node.key || c.b === node.key) ?? [];
  return (
    <div className="sky-detail">
      <div className="sky-detail-top">
        <span className="sky-kind">
          <i style={{ background: colorOf(node) }} />
          {node.kind === 'vault' ? `Vault · ${node.category ?? ''}` : node.kind === 'doc' ? `Document · ${node.category ?? ''}` : `${spec?.label ?? node.category} · class ${spec?.cls ?? '—'}`}
          {node.pinned && <em>pinned</em>}
          {node.passive && <em>retired</em>}
        </span>
        <button type="button" className="btn-link" onClick={onClose}>Close</button>
      </div>
      <h2>{node.kind === 'memory' ? node.key : node.label}</h2>
      {node.kind === 'memory' && <p className="sky-text">{node.text}</p>}
      {node.kind === 'vault' && <p className="sky-text">Vault record. Values are not shown here; open it on the <Link to="/vault">Vault</Link> page.</p>}
      {node.kind === 'doc' && <p className="sky-text">Knowledge document. Its content is on the <Link to="/knowledge">Knowledge</Link> page.</p>}
      {node.kind === 'memory' && (
        <dl className="sky-facts">
          {node.project && <><dt>Project</dt><dd>{node.project}</dd></>}
          <dt>Usage</dt><dd>{node.uses ? `${plural(node.uses, 'time')}${node.lastUsedAt ? ` · last ${fmtAgo(node.lastUsedAt)}` : ''}` : 'not used in a question yet'}</dd>
          {node.updatedAt && <><dt>Updated</dt><dd>{fmtAgo(node.updatedAt)}</dd></>}
          <dt>Links</dt><dd>{node.degree}</dd>
        </dl>
      )}
      {cluster && (
        <button type="button" className="sky-theme" onClick={() => onCluster(cluster)}>
          <span>Constellation</span>
          <b>{cluster.name}</b>
          {cluster.summary ? <p>{cluster.summary}</p> : <p className="muted">The model has not summarized this cluster yet; its turn will come in the background.</p>}
        </button>
      )}
      {conflicts.length > 0 && (
        <div className="sky-conflicts">
          <span>Possible conflict</span>
          {conflicts.map((c, i) => <button key={i} type="button" onClick={() => onPick(c.a === node.key ? c.b : c.a)}><b>{c.a === node.key ? c.b : c.a}</b> {c.reason}</button>)}
        </div>
      )}
      {groups.length ? groups.map((g) => (
        <div key={g.kind} className="sky-links">
          <span><i style={{ background: `rgb(${EDGE_STYLE[g.kind].color})` }} />{EDGE_STYLE[g.kind].label} · {g.nodes.length}</span>
          <ul>
            {g.nodes.slice(0, 24).map((n) => (
              <li key={n.id}><button type="button" onClick={() => onPick(n.id)}><b>{rels.get(n.id) && <em className="sky-rel">{rels.get(n.id)}</em>}{n.kind === 'memory' ? n.key : n.label}</b>{n.kind === 'memory' && <small>{n.text}</small>}</button></li>
            ))}
          </ul>
        </div>
      )) : <p className="muted">This star has no links yet. Links appear once the background organizer has compared it with entries close in meaning.</p>}
    </div>
  );
}

function ClusterDetail({ cluster, area, nodes, onPick, onClose, onSummarize }: { cluster: GalaxyCluster; area: GalaxyArea | null; nodes: GalaxyNode[]; onPick: (id: string) => void; onClose: () => void; onSummarize: (anchor: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const summarize = async () => {
    setBusy(true); setProblem(null);
    try { await onSummarize(cluster.anchor); }
    catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); }
  };
  const canSummarize = cluster.size >= 2;
  return (
    <div className="sky-detail">
      <div className="sky-detail-top">
        <span className="sky-kind">Constellation · {plural(cluster.size, 'star')}</span>
        <button type="button" className="btn-link" onClick={onClose}>Close</button>
      </div>
      <h2>{cluster.name}</h2>
      {area && <p className="sky-area"><span>Area</span> <b>{area.name}</b>{area.summary && <small>{area.summary}</small>}</p>}
      {cluster.summary
        ? <p className="sky-text">{cluster.summary}</p>
        : <p className="sky-text muted">{cluster.size >= 3
          ? 'No summary yet. The background brain summarizes themes in turn, alternating with organizing entries; if you do not want to wait you can summarize now.'
          : canSummarize
            ? 'Small cluster: the background brain summarizes clusters of 3 or more entries by itself. You can summarize this one now if you like.'
            : 'A cluster with a single star; as entries are added it joins those close in meaning.'}</p>}
      {canSummarize && (
        <div className="sky-summarize">
          <button type="button" className={cluster.summary ? 'btn-link' : 'btn-alt'} disabled={busy} onClick={() => void summarize()}>
            {busy ? 'Summarizing… (may take half a minute)' : cluster.summary ? 'Refresh summary' : 'Summarize now'}
          </button>
          {problem && <p className="hint" role="alert">{problem}</p>}
        </div>
      )}
      <p className="sky-keywords">{cluster.keywords.map((k) => <span key={k}>{k}</span>)}</p>
      {cluster.updatedAt && <p className="hint muted">Summary updated {fmtAgo(cluster.updatedAt)}</p>}
      {cluster.conflicts.length > 0 && (
        <div className="sky-conflicts">
          <span>Possible conflicts</span>
          {cluster.conflicts.map((c, i) => <button key={i} type="button" onClick={() => onPick(c.a)}><b>{c.a} ↔ {c.b}</b> {c.reason}</button>)}
        </div>
      )}
      <div className="sky-links">
        <span>Stars</span>
        <ul>
          {[...nodes].sort((a, b) => b.degree - a.degree || b.uses - a.uses).map((n) => (
            <li key={n.id}><button type="button" onClick={() => onPick(n.id)}><b><i style={{ background: colorOf(n) }} />{n.key}</b><small>{n.text}</small></button></li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SkyGuide({ data, error, loading, onCluster, onRetry }: { data: GalaxyData | null; error: string | null; loading: boolean; onCluster: (c: GalaxyCluster) => void; onRetry: () => void }) {
  if (error) return (
    <div className="sky-detail">
      <h2>Could not load the map</h2>
      <p className="sky-text">{error}</p>
      <button type="button" className="btn-alt" onClick={onRetry}>Try again</button>
    </div>
  );
  if (!data) return <div className="sky-detail"><p className="sky-text muted">{loading ? 'Placing the stars in semantic space…' : ''}</p></div>;
  if (!data.nodes.length) return (
    <div className="sky-detail">
      <h2>The sky is empty</h2>
      <p className="sky-text">There are no entries in long-term memory yet. Stars appear here as clients save facts from conversations.</p>
      <Link to="/memory" className="btn-alt">Go to memory</Link>
    </div>
  );
  return (
    <div className="sky-detail">
      <h2>Constellations</h2>
      <p className="sky-text muted">Closeness comes from meaning: entries similar in meaning gather in the same nebula. Tap a star to open its links and the summary of the theme it belongs to.</p>
      <p className="sky-text muted">From afar, links between clusters show as one bundled line (thickness = number of links) and the number of links inside a cluster is in its label. Zooming in opens the links one by one; the links of the selected star and of the focused theme are always drawn one by one.</p>
      {(data.areas?.length ? data.areas : [{ id: -1, name: '', summary: null, clusters: data.clusters.map((c) => c.id) }]).map((a) => (
        <div key={a.id} className="sky-area-group">
          {a.name && <p className="sky-area"><span>Area</span> <b>{a.name}</b>{a.summary && <small>{a.summary}</small>}</p>}
          <ul className="sky-clusters">
            {data.clusters.filter((c) => a.clusters.includes(c.id)).map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => onCluster(c)}>
                  <b>{c.name}</b>
                  <small>{plural(c.size, 'star')}{c.summary ? '' : ' · awaiting summary'}</small>
                  {c.summary && <span>{c.summary}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
