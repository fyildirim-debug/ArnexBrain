import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, req } from '../api';
import { copyText } from '../clipboard';
import { ConfirmButton, PageHead } from '../components';

interface Login { installed: boolean; loggedIn: boolean; method: string | null; email?: string; plan?: string; detail: string; checkedAt: string }
interface PendingLogin { url: string; code: string; startedAt: string; expiresAt: string }
interface QuotaWindow { usage: string; window?: string; resetsAt?: string }
interface ImageItem { id: string; url: string; size: string; format: string; kb: number; ratio: string; transparent: boolean; prompt: string; revisedPrompt?: string; operation?: string; source?: string; references?: string[]; createdAt: string; version?: number; updatedAt?: string; previousVersions?: number[]; pinned?: boolean; expiresAt?: string | null }
interface Job { job: string; status: 'queued' | 'running' | 'done' | 'error'; error?: string; images?: ImageItem[]; modelNote?: string; durationSec?: number }
interface Status {
  login: Login;
  pending: PendingLogin | null;
  lastError: string | null;
  lastLoginAt: string | null;
  quota: { short?: QuotaWindow; long?: QuotaWindow; measuredAt: string } | null;
  jobs: Job[];
  gallery: { count: number; bytes: number };
  retention?: { days: number; capMb: number };
}

interface Preset { id: string; label: string; group: string; description: string; example: string; frame: string | null; transparent: boolean }

/**
 * Mask brush: the region to change is painted over the image. In the exported PNG the painted area
 * is transparent and the rest opaque (server rule: transparent = to be changed); the unmarked area is kept pixel for pixel.
 */
function MaskPainter({ src, onChange }: { src: string; onChange: (dataUrl: string | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [brush, setBrush] = useState(40);
  const [painted, setPainted] = useState(false);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);

  const fit = (img: HTMLImageElement) => {
    const c = canvas.current;
    if (!c) return;
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    setBrush(Math.max(8, Math.round(Math.min(img.naturalWidth, img.naturalHeight) / 14)));
    setPainted(false);
    onChange(null);
  };
  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height };
  };
  const stroke = (to: { x: number; y: number }) => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.strokeStyle = ctx.fillStyle = '#ff00ff';
    ctx.lineWidth = brush;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    const from = last.current ?? to;
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    last.current = to;
  };
  const exportMask = () => {
    const c = canvas.current;
    if (!c) return;
    const out = document.createElement('canvas');
    out.width = c.width;
    out.height = c.height;
    const ctx = out.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.drawImage(c, 0, 0);
    onChange(out.toDataURL('image/png'));
  };
  const clear = () => {
    const c = canvas.current;
    c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    setPainted(false);
    onChange(null);
  };
  return (
    <div className="image-mask">
      <div className="image-mask-stage">
        <img src={src} alt="Image to mask" onLoad={(e) => fit(e.currentTarget)} />
        <canvas
          ref={canvas}
          aria-label="Paint the region to change"
          onPointerDown={(e) => { drawing.current = true; last.current = null; e.currentTarget.setPointerCapture(e.pointerId); stroke(point(e)); }}
          onPointerMove={(e) => { if (drawing.current) stroke(point(e)); }}
          onPointerUp={() => { drawing.current = false; last.current = null; setPainted(true); exportMask(); }}
          onPointerCancel={() => { drawing.current = false; last.current = null; }}
        />
      </div>
      <div className="image-mask-tools">
        <label>Brush <input type="range" min={4} max={200} value={brush} onChange={(e) => setBrush(Number(e.target.value))} /></label>
        <button type="button" className="btn-link" disabled={!painted} onClick={clear}>Clear mask</button>
        <span className="muted">{painted ? 'Only the painted area will change; the rest is kept pixel for pixel.' : 'Optional: if only one region should change, paint that region.'}</span>
      </div>
    </div>
  );
}

const OPERATION: Record<string, string> = { edit: 'edit', remove_background: 'cutout', upload: 'uploaded', import: 'imported' };
const RATIO: Record<string, string> = { auto: 'Auto', square: 'Square (1:1)', portrait: 'Portrait (2:3)', landscape: 'Landscape (3:2)' };
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('en-US') : '—');
const mb = (b: number) => (b / 1024 / 1024).toFixed(1);

/** Time left (mm:ss); the device code is valid for 15 minutes */
function useCountdown(until?: string) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return '';
  const s = Math.max(0, Math.round((Date.parse(until) - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Images: ChatGPT (Codex) login, generation and the gallery */
export function ImagesPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [gallery, setGallery] = useState<ImageItem[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [ratio, setRatio] = useState('auto');
  const [transparent, setTransparent] = useState(false);
  const [count, setCount] = useState(1);
  const [editing, setEditing] = useState<ImageItem | null>(null);
  /** edit: a new copy; revise: overwrite (the previous version is kept) */
  const [editMode, setEditMode] = useState<'edit' | 'revise'>('edit');
  const [references, setReferences] = useState<ImageItem[]>([]);
  const [importUrl, setImportUrl] = useState('');
  const [trash, setTrash] = useState<ImageItem[] | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [groups, setGroups] = useState<{ id: string; label: string }[]>([]);
  const [group, setGroup] = useState('');
  const [preset, setPreset] = useState('free');
  const [size, setSize] = useState('');
  const [mask, setMask] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [jobStart, setJobStart] = useState(0);
  const [copied, setCopied] = useState('');
  const [clock, setClock] = useState(Date.now());
  const formRef = useRef<HTMLTextAreaElement>(null);

  const refresh = useCallback(async (fresh = false) => {
    const [s, g] = await Promise.all([req<Status>(`/api/image${fresh ? '?refresh=1' : ''}`), req<{ images: ImageItem[] }>('/api/image/list?limit=60')]);
    setStatus(s);
    setGallery(g.images);
    return s;
  }, []);

  useEffect(() => {
    void refresh(true).catch((e: Error) => { if (e instanceof ApiError && e.status === 404) setUnavailable(true); else setError(e.message); });
    void req<{ groups: { id: string; label: string }[]; presets: Preset[] }>('/api/image/presets').then((r) => { setGroups(r.groups); setPresets(r.presets); }).catch(() => undefined);
  }, [refresh]);
  useEffect(() => { setMask(null); }, [editing?.id]);
  const selected = presets.find((x) => x.id === preset);

  // While a login is pending, poll often to see whether the code was approved
  const pending = status?.pending ?? null;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      void refresh(true).then((s) => { if (s.login.loggedIn) setNotice('ChatGPT account connected.'); }).catch(() => undefined);
    }, 3000);
    return () => clearInterval(t);
  }, [pending, refresh]);

  // Poll the generation job
  const running = job && (job.status === 'queued' || job.status === 'running') ? job.job : null;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      void req<Job>(`/api/image/job/${running}`).then((j) => {
        setJob(j);
        if (j.status === 'done' || j.status === 'error') void refresh().catch(() => undefined);
      }).catch((e: Error) => { setError(e.message); setJob(null); });
    }, 3000);
    return () => clearInterval(t);
  }, [running, refresh]);

  // Redraw the elapsed time every second
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  const elapsed = running ? Math.max(0, Math.round((clock - jobStart) / 1000)) : 0;

  const timeLeft = useCountdown(pending?.expiresAt);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(''); setNotice('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };

  const startLogin = () => run('login-code', async () => {
    await req('/api/image/login', { method: 'POST' });
    await refresh();
  });

  const start = async (body: Record<string, unknown>) => {
    const j = await req<Job>('/api/image/generate', { method: 'POST', body: JSON.stringify(body) });
    setJob(j);
    setJobStart(Date.now());
  };

  const mode = editing ? editMode : 'generate';
  const generate = () => run('sending', () => start({
    mode, prompt, ratio, transparent, count: mode === 'revise' ? 1 : count, source: editing?.id, references: references.map((r) => r.id),
    ...(mode !== 'revise' && preset !== 'free' ? { preset } : {}),
    ...(mode !== 'revise' && size.trim() ? { size: size.trim() } : {}),
    ...(editing && mask ? { mask } : {}),
  }));

  const removeBackground = (g: ImageItem) => run('sending', async () => {
    await start({ mode: 'remove_background', source: g.id });
    setNotice('Removing the background; the result will show up in the gallery as a new image.');
  });

  const startEdit = (g: ImageItem, m: 'edit' | 'revise') => {
    setEditing(g);
    setEditMode(m);
    setReferences((r) => r.filter((x) => x.id !== g.id));
    formRef.current?.focus();
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const toggleReference = (g: ImageItem) => setReferences((r) => (r.some((x) => x.id === g.id) ? r.filter((x) => x.id !== g.id) : r.length >= 4 ? r : [...r, g]));

  const togglePin = (g: ImageItem) => run(`pin-${g.id}`, async () => {
    await req(`/api/image/${g.id}/pin`, { method: 'POST', body: JSON.stringify({ pinned: !g.pinned }) });
    await refresh();
  });

  /** Days left until automatic deletion */
  const daysLeft = (g: ImageItem) => {
    if (g.pinned || !g.expiresAt) return null;
    return Math.max(0, Math.ceil((Date.parse(g.expiresAt) - Date.now()) / 86_400_000));
  };

  const restoreVersion = (g: ImageItem) => run(`undo-${g.id}`, async () => {
    await req(`/api/image/${g.id}/undo`, { method: 'POST', body: JSON.stringify({}) });
    setNotice('Previous version restored (saved as a new version).');
    await refresh();
  });

  const loadTrash = () => run('trash', async () => { setTrash((await req<{ images: ImageItem[] }>('/api/image/trash')).images); });

  const restoreFromTrash = (g: ImageItem) => run(`undo-${g.id}`, async () => {
    await req(`/api/image/${g.id}/undo`, { method: 'POST', body: JSON.stringify({}) });
    setTrash((c) => (c ?? []).filter((x) => x.id !== g.id));
    await refresh();
  });

  const importImage = () => run('importing', async () => {
    await req<{ image: ImageItem }>('/api/image/import', { method: 'POST', body: JSON.stringify({ url: importUrl.trim() }) });
    setImportUrl('');
    setNotice('Image added to the gallery; use the buttons on its card to edit it or use it as a reference.');
    await refresh();
  });

  const upload = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { setError('An image can be at most 20 MB.'); return; }
    void run('uploading', async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const r = await req<{ image: ImageItem }>('/api/image/upload', { method: 'POST', body: JSON.stringify({ filename: file.name, data: btoa(binary) }) });
      setEditing(r.image);
      setNotice('Image added to the gallery and selected as the edit source.');
      await refresh();
    });
  };

  const copyUrl = async (g: ImageItem) => {
    if (await copyText(g.url)) { setCopied(g.id); setTimeout(() => setCopied(''), 1600); }
  };

  const login = status?.login;
  const loggedIn = !!login?.loggedIn;

  if (unavailable) {
    return (
      <>
        <PageHead title={<>Images<b>.</b></>} />
        <div className="alert-box" role="status"><b>Not available</b><span>The image skill is turned off on this server (ARNEX_DISABLED_SKILLS).</span></div>
      </>
    );
  }

  return (
    <>
      <PageHead
        title={<>Images<b>.</b></>}
        meta="Image generation through Codex with a ChatGPT Plus subscription (gpt-image-2). Every image uses the Codex quota of the ChatGPT account; MCP clients do the same job with the image_generate tool."
        sub={status ? `${status.gallery.count} images · ${mb(status.gallery.bytes)} MB` : undefined}
      />
      {error && <div className="alert-box" role="alert"><b>Error</b><span>{error}</span></div>}
      {notice && <p role="status">{notice}</p>}

      <section className="memory-ai" aria-labelledby="image-login">
        <div className="memory-ai-heading">
          <div><h2 id="image-login">ChatGPT connection</h2></div>
          <span>{!login ? '…' : !login.installed ? 'Codex not installed' : loggedIn ? 'Connected' : pending ? 'Waiting for approval' : 'Not connected'}</span>
        </div>
        {login && !login.installed && <div className="alert-box" role="alert">Codex CLI was not found on the server. Rebuilding the Docker image installs it.</div>}
        {loggedIn && login && (
          <>
            <p>Account: <strong>{login.email ?? 'unknown'}</strong>{login.plan ? <> · plan: <strong>{login.plan}</strong></> : null}{status?.lastLoginAt ? ` · connected ${when(status.lastLoginAt)}` : ''}</p>
            <div className="memory-ai-actions">
              <ConfirmButton label="Log out" confirm="Close the ChatGPT session?" busy={busy === 'logout'} onConfirm={() => void run('logout', async () => { await req('/api/image/logout', { method: 'POST' }); await refresh(true); })} />
            </div>
          </>
        )}
        {login?.installed && !loggedIn && pending && (
          <div className="image-device">
            <p><b>1.</b> Open the link and log in with your ChatGPT account: <a href={pending.url} target="_blank" rel="noopener noreferrer">{pending.url}</a></p>
            <p><b>2.</b> Enter this one-time code:</p>
            <div className="image-code">
              <code>{pending.code}</code>
              <button type="button" className="btn-alt" onClick={() => void copyText(pending.code)}>Copy</button>
            </div>
            <p className="muted">Time left {timeLeft}. This page updates by itself once you approve. Enter the code only if you got it from this page; never enter a code someone else gave you.</p>
            <div className="memory-ai-actions">
              <button type="button" className="btn-link" disabled={!!busy} onClick={() => void run('cancel', async () => { await req('/api/image/login/cancel', { method: 'POST' }); await refresh(); })}>Cancel</button>
            </div>
          </div>
        )}
        {login?.installed && !loggedIn && !pending && (
          <>
            <p>The server connects to the ChatGPT account with a device code: you get a link and a code, and approve the code on the OpenAI page. The session is kept on the server's persistent disk; no password or token is shown in the panel.</p>
            <div className="memory-ai-actions">
              <button type="button" className="btn" disabled={!!busy} onClick={startLogin}>{busy === 'login-code' ? 'Getting code…' : 'Log in with ChatGPT'}</button>
            </div>
          </>
        )}
        {status?.lastError && !loggedIn && <p className="muted">Last attempt: {status.lastError}</p>}
        {status?.quota && (
          <div className="intel-block">
            <h4>Codex usage</h4>
            <div className="intel-metrics">
              {status.quota.short && <div><strong>{status.quota.short.usage}</strong><span>{status.quota.short.window ?? 'short'} window{status.quota.short.resetsAt ? ` · resets ${when(status.quota.short.resetsAt)}` : ''}</span></div>}
              {status.quota.long && <div><strong>{status.quota.long.usage}</strong><span>{status.quota.long.window ?? 'long'} window{status.quota.long.resetsAt ? ` · resets ${when(status.quota.long.resetsAt)}` : ''}</span></div>}
            </div>
            <p className="hint muted">Measured at the last generation ({when(status.quota.measuredAt)}).</p>
          </div>
        )}
      </section>

      <section className="memory-ai" aria-labelledby="image-generate">
        <div className="memory-ai-heading"><div><h2 id="image-generate">{editing ? (editMode === 'revise' ? 'Revise' : 'Edit') : 'Generate'}</h2></div><span>{running ? `Generating · ${elapsed} s` : ''}</span></div>
        {editing && (
          <div className="image-edit">
            <img src={`/g/${editing.url.split('/g/')[1]}`} alt="Image to edit" />
            <div>
              <p>This image will be {editMode === 'revise' ? 'revised' : 'edited'}. Write only the change in the prompt (e.g. "make the background night, keep everything else").</p>
              <fieldset className="image-mode">
                <label className="memory-ai-check"><input type="radio" name="image-mode" checked={editMode === 'edit'} onChange={() => setEditMode('edit')} /> Save as a new copy (the source does not change)</label>
                <label className="memory-ai-check"><input type="radio" name="image-mode" checked={editMode === 'revise'} onChange={() => setEditMode('revise')} /> Overwrite (same address; the previous version is kept)</label>
              </fieldset>
            </div>
            <button type="button" className="btn-link" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        )}
        {editing && <MaskPainter key={editing.id} src={`/g/${editing.url.split('/g/')[1]}`} onChange={setMask} />}
        {references.length > 0 && (
          <div className="image-refs">
            <span className="muted">References ({references.length}/4):</span>
            {references.map((r) => (
              <button type="button" key={r.id} className="image-ref" title="Remove reference" onClick={() => toggleReference(r)}>
                <img src={`/g/${r.url.split('/g/')[1]}`} alt="Reference image" /><span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}
        <label className="image-prompt">
          <span>Prompt</span>
          <textarea ref={formRef} rows={5} maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={editing ? 'E.g. "turn the sky into a sunset, keep everything else"' : selected && selected.id !== 'free' ? selected.example : 'E.g. "Hot air balloons over a valley at sunrise, cinematic light, wide angle; the word "HELLO" in capitals at the top"'} />
        </label>
        {mode !== 'revise' && (
          <div className="memory-ai-grid image-options">
            <label>Preset group
              <select value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="">All ({presets.length})</option>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
              </select>
            </label>
            <label>Preset
              <select value={preset} onChange={(e) => setPreset(e.target.value)}>
                {presets.filter((x) => !group || x.group === group || x.id === preset).map((x) => <option key={x.id} value={x.id}>{x.label}{x.frame ? ` · ${x.frame}` : ''}</option>)}
              </select>
            </label>
          </div>
        )}
        {selected && selected.id !== 'free' && mode !== 'revise' && <p className="hint muted">{selected.description}{selected.frame ? ` Delivered at ${selected.frame}.` : ''}{selected.transparent ? ' Comes as a transparent PNG.' : ''}</p>}
        <div className="memory-ai-grid image-options">
          <label>Ratio
            <select value={ratio} onChange={(e) => setRatio(e.target.value)}>{Object.entries(RATIO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          </label>
          <label>Exact size (optional)
            <input type="text" inputMode="numeric" placeholder="e.g. 1920x1080" value={size} disabled={mode === 'revise' || !!selected?.frame} onChange={(e) => setSize(e.target.value)} />
          </label>
          <label>Count
            <select value={mode === 'revise' ? 1 : count} disabled={mode === 'revise'} onChange={(e) => setCount(Number(e.target.value))}>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}</select>
          </label>
        </div>
        <label className="memory-ai-check"><input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} /> Transparent background (logo, icon, cutout)</label>
        <p className="hint muted">There is no quality setting: describe the style, lighting, composition and any text for the image in the prompt (put text to be written in quotes). If a ratio, preset or exact size is chosen, the result is cropped to that frame from the centre, not upscaled. Generation usually takes 1–2 minutes; each image uses quota separately.</p>
        <div className="memory-ai-actions">
          <button type="button" className="btn" disabled={!!busy || !loggedIn || !prompt.trim() || !!running} onClick={generate}>{running ? 'Working…' : mode === 'revise' ? 'Revise' : mode === 'edit' ? 'Edit' : 'Generate'}</button>
          <label className="btn-alt image-upload">Upload image
            <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!!busy} onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
        </div>
        <div className="image-import">
          <input type="url" inputMode="url" placeholder="https://… image address (add to the gallery)" value={importUrl} onChange={(e) => setImportUrl(e.target.value)} aria-label="Image address" />
          <button type="button" className="btn-alt" disabled={!!busy || !/^https:\/\//i.test(importUrl.trim())} onClick={importImage}>Import from address</button>
        </div>
        {!loggedIn && login?.installed && <p className="muted">Log in with ChatGPT first to generate.</p>}
        {job?.status === 'error' && <div className="alert-box" role="alert"><b>Generation failed</b><span>{job.error}</span></div>}
        {job?.status === 'done' && <p role="status">{job.images?.length ?? 0} images ready{job.durationSec ? ` (${job.durationSec} s)` : ''}.{job.modelNote ? ` Model note: ${job.modelNote}` : ''}</p>}
      </section>

      <section className="memory-ai" aria-labelledby="image-gallery">
        <div className="memory-ai-heading"><div><h2 id="image-gallery">Gallery</h2></div><span>{gallery.length ? `latest ${gallery.length}` : ''}</span></div>
        <p className="hint muted">Images are deleted automatically {status?.retention?.days ?? 30} days after their last change (including those in the trash); pin the ones you want to keep. If the gallery grows past {Math.round((status?.retention?.capMb ?? 2048) / 1024 * 10) / 10} GB, the oldest unpinned images are deleted first.</p>
        {!gallery.length && <p className="muted">No images yet.</p>}
        <div className="image-grid">
          {gallery.map((g) => (
            <figure key={g.id} className={`image-card${g.transparent ? ' transparent' : ''}`}>
              <a href={g.url} target="_blank" rel="noopener noreferrer"><img src={`/g/${g.url.split('/g/')[1]}`} alt={g.prompt.slice(0, 120)} loading="lazy" /></a>
              <figcaption>
                <p title={g.revisedPrompt ?? g.prompt}>{g.prompt}</p>
                <small>{g.size} · {g.kb} KB · {when(g.updatedAt ?? g.createdAt)}{g.operation && OPERATION[g.operation] ? ` · ${OPERATION[g.operation]}` : ''}{g.version ? ` · version ${g.version}` : ''}</small>
                <small className={g.pinned ? 'image-pinned' : daysLeft(g) !== null && daysLeft(g)! <= 3 ? 'image-soon' : undefined}>{g.pinned ? 'Pinned · not deleted automatically' : daysLeft(g) === 0 ? 'Deleted today' : `Deleted in ${daysLeft(g)} day${daysLeft(g) === 1 ? '' : 's'}`}</small>
                <div className="image-actions">
                  <button type="button" className="btn-link" onClick={() => startEdit(g, 'edit')}>Edit</button>
                  <button type="button" className="btn-link" onClick={() => startEdit(g, 'revise')}>Revise</button>
                  <button type="button" className="btn-link" disabled={!!busy || !loggedIn || !!running} onClick={() => { if (window.confirm('Remove the background and generate a new transparent image? (uses quota)')) removeBackground(g); }}>Remove background</button>
                  <button type="button" className="btn-link" aria-pressed={references.some((r) => r.id === g.id)} onClick={() => toggleReference(g)}>{references.some((r) => r.id === g.id) ? 'Remove reference' : 'Reference'}</button>
                  {g.version ? <button type="button" className="btn-link" disabled={!!busy} onClick={() => { if (window.confirm('Go back to the previous version? (the current state stays in the history)')) restoreVersion(g); }}>Previous version</button> : null}
                  <button type="button" className="btn-link" aria-pressed={!!g.pinned} disabled={busy === `pin-${g.id}`} onClick={() => togglePin(g)}>{g.pinned ? 'Unpin' : 'Pin'}</button>
                  <button type="button" className="btn-link" onClick={() => void copyUrl(g)}>{copied === g.id ? 'Copied' : 'Address'}</button>
                  <ConfirmButton label="Delete" confirm="Move to the trash?" busy={busy === `delete-${g.id}`} onConfirm={() => void run(`delete-${g.id}`, async () => { await req(`/api/image/${g.id}`, { method: 'DELETE' }); if (editing?.id === g.id) setEditing(null); setReferences((r) => r.filter((x) => x.id !== g.id)); await refresh(); })} />
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
        <details className="image-trash" onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && trash === null) loadTrash(); }}>
          <summary>Trash</summary>
          {trash === null ? <p className="muted">Loading…</p> : trash.length === 0 ? <p className="muted">The trash is empty.</p> : (
            <ul className="intel-list">
              {trash.map((g) => (
                <li key={g.id}>
                  <b>{g.prompt.slice(0, 120)}</b>
                  <small>{g.size} · {when(g.updatedAt ?? g.createdAt)}</small>
                  <button type="button" className="btn-link" disabled={!!busy} onClick={() => restoreFromTrash(g)}>Restore</button>
                </li>
              ))}
            </ul>
          )}
        </details>
      </section>
    </>
  );
}
