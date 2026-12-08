import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, fmtAgo, type InstallPlanPreview, type KnowledgeDoc, type KnowledgeFacets, type KnowledgeFile, type KnowledgeInput, type KnowledgeKind, type KnowledgeSummary } from '../api';
import type { AppData } from '../App';
import { ConfirmButton, CopyLine, Drawer, PageHead } from '../components';

const KIND_LABEL: Record<KnowledgeKind, string> = { memory: 'Memory', skill: 'Skill', note: 'Note' };
/** A document installed as a file by knowledge_install: enabled, kind Skill, file target and not tied to a project (the same rule as on the server) */
const installable = (d: Pick<KnowledgeSummary, 'enabled' | 'kind' | 'toFile' | 'project'>) => d.enabled && d.kind === 'skill' && d.toFile && !d.project;
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[çğıöşüâîû]/g, (ch) => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' })[ch] ?? ch)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

/** Knowledge: memory, skills and notes — MCP instructions, prompts/resources and the Claude Code install plan in one place */
export function Knowledge({ data }: { data: AppData }) {
  const [kinds, setKinds] = useState<{ key: KnowledgeKind; label: string; description: string }[]>([]);
  const [docs, setDocs] = useState<KnowledgeSummary[] | null>(null);
  const [facets, setFacets] = useState<KnowledgeFacets>({ kinds: [], projects: [], tags: [] });
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<KnowledgeKind | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [open, setOpen] = useState<KnowledgeDoc | null>(null);
  const [editing, setEditing] = useState<KnowledgeDoc | 'new' | null>(null);
  const [plan, setPlan] = useState<InstallPlanPreview | 'loading' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [trash, setTrash] = useState<Array<KnowledgeSummary & { trashedAt: string }>>([]);
  const loadTrash = useCallback(() => api.knowledgeTrash().then((r) => setTrash(r.docs)).catch(() => undefined), []);
  useEffect(() => { void loadTrash(); }, [loadTrash]);

  // While typing, a late response of the previous search must not overwrite the new one
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [r, f] = await Promise.all([api.knowledgeList({ q, kind: kind ?? undefined, project: project ?? undefined, tag: tag ?? undefined }), api.knowledgeFacets()]);
      if (mine !== seq.current) return;
      setDocs(r.docs);
      setFacets(f);
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    }
  }, [q, kind, project, tag]);

  useEffect(() => {
    api.knowledgeKinds().then((r) => setKinds(r.kinds)).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    const t = setTimeout(load, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const anyFilter = !!(q || kind || project || tag);
  const memoryBytes = useMemo(() => (docs ?? []).filter((d) => d.enabled && d.toInstructions).reduce((n, d) => n + d.bytes, 0), [docs]);
  // The install (knowledge_install) writes only Skill documents not tied to a project as files
  const filed = (docs ?? []).filter(installable).length;

  const openDoc = async (slug: string) => {
    try {
      setOpen((await api.knowledgeGet(slug)).doc);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const afterChange = async (next?: KnowledgeDoc | null) => {
    await load();
    if (next !== undefined) setOpen(next);
    setEditing(null);
  };
  const showPlan = async () => {
    setPlan('loading');
    try {
      setPlan(await api.knowledgeInstallPlan('auto'));
    } catch (e) {
      setPlan(null);
      setError((e as Error).message);
    }
  };
  const [importing, setImporting] = useState(false);
  /** Document from a file: converted to base64 in the browser, the server turns it into Markdown (at most 10 MB) */
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setError('The file can be at most 10 MB.'); return; }
    setImporting(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const r = await api.knowledgeImport({ filename: file.name, data: btoa(binary) });
      setNotice(`'${r.doc.title}' imported (${r.format}${r.pages ? `, ${r.pages} pages` : ''}).${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };
  const seed = async (force: boolean) => {
    try {
      const r = await api.knowledgeSeed(force);
      setNotice(`Seeds: ${r.imported.length} added, ${r.updated.length} updated, ${r.skipped.length} skipped.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <PageHead
        title={
          <>
            Knowledge<b>.</b>
          </>
        }
        meta="Memory documents go out as instructions in every session; skills load on demand, and Claude and Codex are installed from the same source."
        sub={docs ? `${docs.length} documents · instructions ${fmtBytes(memoryBytes)} · ${filed} installed as files · ${data.info.store}` : undefined}
        actions={
          <>
            <button type="button" className="btn-alt" onClick={showPlan}>
              Install plan
            </button>
            <button type="button" className="btn" onClick={() => setEditing('new')}>
              New document <span className="g">↗</span>
            </button>
          </>
        }
      />
      {error && (
        <div className="alert-box" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="note" role="status">
          {notice}
        </div>
      )}
      {facets.projects.length > 0 && (
        <div className="toolbar" style={{ paddingTop: 'clamp(18px,3vh,28px)' }}>
          <span className="label" style={{ minWidth: 72 }}>Project</span>
          <div className="filters" role="group" aria-label="Project filter">
            {facets.projects.map((p) => (
              <button type="button" key={p.name} className={`filter ${project === p.name ? 'on' : ''}`} onClick={() => setProject(project === p.name ? null : p.name)}>
                {p.name}
                <small>{p.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      {facets.tags.length > 0 && (
        <div className="toolbar" style={{ paddingTop: 12 }}>
          <span className="label" style={{ minWidth: 72 }}>Tag</span>
          <div className="filters" role="group" aria-label="Tag filter">
            {facets.tags.slice(0, 16).map((t) => (
              <button type="button" key={t.name} className={`filter ${tag === t.name ? 'on' : ''}`} onClick={() => setTag(tag === t.name ? null : t.name)}>
                {t.name}
                <small>{t.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="toolbar" style={{ paddingTop: facets.projects.length || facets.tags.length ? 12 : undefined }}>
        <input className="search" type="search" placeholder="Search: title, description, tag, body…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search knowledge" />
        <div className="filters" role="group" aria-label="Kind filter">
          <button
            type="button"
            className={`filter ${!anyFilter ? 'on' : ''}`}
            onClick={() => {
              setKind(null);
              setProject(null);
              setTag(null);
              setQ('');
            }}
          >
            All
          </button>
          {facets.kinds.map((k) => (
            <button type="button" key={k.kind} className={`filter ${kind === k.kind ? 'on' : ''}`} onClick={() => setKind(kind === k.kind ? null : k.kind)}>
              {KIND_LABEL[k.kind]}
              {k.count ? <small>{k.count}</small> : null}
            </button>
          ))}
        </div>
      </div>

      <div style={{ marginTop: 'clamp(18px,3vh,28px)' }}>
        {docs && docs.length > 0 && (
          <div className="rows" role="list">
            {docs.map((d) => (
              <div className="vrow" role="listitem" key={d.slug} onClick={() => openDoc(d.slug)}>
                <div>
                  {/* Keyboard access: the title is a real button, its click bubbles up to the row */}
                  <button type="button" className="row-title row-open" style={{ opacity: d.enabled ? 1 : 0.5 }}>
                    {d.title}
                  </button>
                  <div className="meta-line" style={{ marginTop: 8 }}>
                    <b>{KIND_LABEL[d.kind]}</b>
                    <span className="mono">{d.slug}</span>
                    {d.project && <span>{d.project}</span>}
                    {d.tags.map((t) => (
                      <span key={t}>#{t}</span>
                    ))}
                  </div>
                </div>
                <p className="row-desc">{d.description || '—'}</p>
                <div className="row-side">
                  <span>
                    v{d.version} · {fmtBytes(d.bytes)}
                    {d.fileCount ? ` · +${d.fileCount} files` : ''}
                  </span>
                  <span>{fmtAgo(d.updatedAt)}</span>
                  {!d.enabled ? <span className="tag quiet">Disabled</span> : d.toInstructions ? <span className="tag alert">Every session</span> : installable(d) ? <span className="tag">Claude Code + MCP</span> : <span className="tag quiet">MCP only</span>}
                </div>
              </div>
            ))}
          </div>
        )}
        {docs && docs.length === 0 && (
          <div className="empty">
            <h3>{anyFilter ? 'No matching documents.' : 'No documents yet.'}</h3>
            <p>{anyFilter ? 'Clear the filter or search for something else.' : 'Add a new document from the top right, or import the seed documents shipped in the repo.'}</p>
            {!anyFilter && (
              <button type="button" className="btn-alt" onClick={() => seed(false)}>
                Import seeds
              </button>
            )}
          </div>
        )}
      </div>

      <section className="section">
        <div className="section-head">
          <h2>Import from a file</h2>
          <span className="label">pdf · docx · html · md · txt</span>
        </div>
        <p className="note">
          The file is converted to Markdown and saved as a note; knowledge_search and knowledge_memory_ask find it section by section. Secret patterns are removed (store the value in the Vault separately). A scanned PDF without a text layer yields no text; there is no OCR. At most 10 MB.
        </p>
        <label className="btn-alt" aria-disabled={importing}>
          {importing ? 'Importing…' : 'Choose file'}
          <input type="file" accept=".pdf,.docx,.html,.htm,.md,.markdown,.txt" hidden disabled={importing} onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      </section>

      {docs && docs.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2>Sources</h2>
            <span className="label">repo/knowledge</span>
          </div>
          <p className="note">
            The <code>knowledge/*.md</code> seeds in the repo are imported on first start; after that, what you edit here is left alone. Reloading the seeds overwrites changes made in the panel.
          </p>
          <div className="inline" style={{ gap: 12 }}>
            <button type="button" className="btn-alt" onClick={() => seed(false)}>
              Add missing seeds
            </button>
            <ConfirmButton label="Overwrite with seeds" confirm="Are you sure? Overwrite" onConfirm={() => seed(true)} />
          </div>
        </section>
      )}

      {trash.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2>Trash</h2>
            <span className="label">{trash.length} documents</span>
          </div>
          <p className="note">Deleted documents stay here; they are left out of instructions, install and search. A restored document comes back as it was.</p>
          <ul className="rows">
            {trash.map((d) => (
              <li className="vrow" key={d.slug}>
                <div>
                  <div className="row-title">{d.title}</div>
                  <div className="meta-line" style={{ marginTop: 6 }}>
                    <b>{d.slug}</b>
                    <span>{d.kind}</span>
                    <span className="muted">deleted {new Date(d.trashedAt).toLocaleString('en-US')}</span>
                  </div>
                </div>
                <div className="inline" style={{ gap: 12 }}>
                  <button type="button" className="btn-alt" onClick={async () => {
                    try { await api.knowledgeRestore(d.slug); await Promise.all([load(), loadTrash()]); setNotice(`'${d.slug}' restored`); } catch (e) { setError((e as Error).message); }
                  }}>Restore</button>
                  <ConfirmButton label="Delete permanently" confirm="This cannot be undone. Are you sure?" onConfirm={async () => {
                    try { await api.knowledgePurge(d.slug); await loadTrash(); } catch (e) { setError((e as Error).message); }
                  }} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {open && !editing && (
        <ViewDrawer
          doc={open}
          onClose={() => setOpen(null)}
          onEdit={() => setEditing(open)}
          onDelete={async () => {
            try {
              await api.knowledgeDelete(open.slug);
              setOpen(null);
              await Promise.all([load(), loadTrash()]);
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        />
      )}
      {editing && <EditDrawer kinds={kinds} doc={editing === 'new' ? null : editing} facets={facets} onClose={() => setEditing(null)} onSaved={(d) => afterChange(d)} />}
      {plan && <PlanDrawer plan={plan} mcpEndpoint={data.info.mcpEndpoint} onClose={() => setPlan(null)} />}
    </>
  );
}

function ViewDrawer({ doc, onClose, onEdit, onDelete }: { doc: KnowledgeDoc; onClose: () => void; onEdit: () => void; onDelete: () => void }) {
  const [file, setFile] = useState<string | null>(null);
  const shown = file ? (doc.files.find((f) => f.path === file)?.body ?? '') : doc.body;
  return (
    <Drawer title={doc.title} kicker={`${KIND_LABEL[doc.kind]} · ${doc.slug} · v${doc.version}`} onClose={onClose}>
      <ul className="kv">
        <li>
          <span>Description</span>
          <code>{doc.description || '—'}</code>
        </li>
        <li>
          <span>Targets</span>
          <code>
            {[doc.toInstructions ? (doc.project ? 'instructions in every session (MCP)' : 'instructions in every session (MCP + CLAUDE.md)') : null, installable(doc) ? 'Claude Code file' : null, doc.kind !== 'memory' ? `prompt /mcp__<server>__${doc.slug}` : null, `resource arnex://knowledge/${doc.slug}`].filter(Boolean).join(' · ')}
            {!doc.enabled && ' · DISABLED'}
          </code>
        </li>
        <li>
          <span>Project · tags</span>
          <code>{[doc.project, ...doc.tags.map((t) => `#${t}`)].filter(Boolean).join(' · ') || '—'}</code>
        </li>
        <li>
          <span>Source</span>
          <code>
            {doc.source} · updated {fmtAgo(doc.updatedAt)}
          </code>
        </li>
      </ul>
      {doc.files.length > 0 && (
        <div className="filters" style={{ marginTop: 14 }}>
          <button type="button" className={`filter ${!file ? 'on' : ''}`} onClick={() => setFile(null)}>
            SKILL.md
          </button>
          {doc.files.map((f) => (
            <button type="button" key={f.path} className={`filter ${file === f.path ? 'on' : ''}`} onClick={() => setFile(f.path)}>
              {f.path}
            </button>
          ))}
        </div>
      )}
      <pre className="md-view" style={{ marginTop: 14 }}>
        {shown}
      </pre>
      <div className="form-actions">
        <button type="button" className="btn" onClick={onEdit}>
          Edit
        </button>
        <ConfirmButton label="Move to trash" confirm="Move to the trash? (can be restored)" onConfirm={onDelete} />
      </div>
    </Drawer>
  );
}

function EditDrawer({ kinds, doc, facets, onClose, onSaved }: { kinds: { key: KnowledgeKind; label: string; description: string }[]; doc: KnowledgeDoc | null; facets: KnowledgeFacets; onClose: () => void; onSaved: (d: KnowledgeDoc) => void }) {
  const [title, setTitle] = useState(doc?.title ?? '');
  const [slug, setSlug] = useState(doc?.slug ?? '');
  const [slugTouched, setSlugTouched] = useState(!!doc);
  const [kind, setKind] = useState<KnowledgeKind>(doc?.kind ?? 'memory');
  const [description, setDescription] = useState(doc?.description ?? '');
  const [body, setBody] = useState(doc?.body ?? '');
  const [files, setFiles] = useState<KnowledgeFile[]>(doc?.files ?? []);
  const [tags, setTags] = useState(doc?.tags.join(', ') ?? '');
  const [project, setProject] = useState(doc?.project ?? '');
  const [enabled, setEnabled] = useState(doc?.enabled ?? true);
  const [toInstructions, setToInstructions] = useState(doc?.toInstructions ?? true);
  const [toFile, setToFile] = useState(doc?.toFile ?? false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const kindInfo = kinds.find((k) => k.key === kind);

  const pickKind = (k: KnowledgeKind) => {
    setKind(k);
    if (!doc) {
      setToInstructions(k === 'memory');
      setToFile(k !== 'memory');
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const input: KnowledgeInput = {
      slug: slug || undefined,
      title,
      kind,
      description,
      body,
      files,
      tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      project: project.trim() || null,
      enabled,
      toInstructions,
      toFile,
    };
    try {
      const r = doc ? await api.knowledgeUpdate(doc.slug, input) : await api.knowledgeCreate(input);
      onSaved(r.doc);
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer title={doc ? doc.title : 'New document'} kicker={doc ? `edit · v${doc.version}` : 'knowledge'} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label>Kind</label>
          <div className="filters" role="group" aria-label="Kind">
            {kinds.map((k) => (
              <button type="button" key={k.key} className={`filter ${kind === k.key ? 'on' : ''}`} onClick={() => pickKind(k.key)}>
                {k.label}
              </button>
            ))}
          </div>
          {kindInfo && <span className="hint">{kindInfo.description}</span>}
        </div>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="k-title">Title</label>
            <input
              id="k-title"
              value={title}
              required
              onChange={(e) => {
                setTitle(e.target.value);
                if (!slugTouched) setSlug(slugify(e.target.value));
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="k-slug">
              Slug <em>{doc ? 'cannot be changed' : 'prompt and file name'}</em>
            </label>
            <input
              id="k-slug"
              value={slug}
              disabled={!!doc}
              pattern="[a-z0-9][a-z0-9-]{1,63}"
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(e.target.value);
              }}
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor="k-desc">
            Description <em>prompt/SKILL.md description — tells the client when to use it</em>
          </label>
          <textarea id="k-desc" value={description} onChange={(e) => setDescription(e.target.value)} style={{ minHeight: 64 }} />
        </div>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="k-project">Project</label>
            <input id="k-project" list="k-projects" value={project} onChange={(e) => setProject(e.target.value)} placeholder="optional" />
            <datalist id="k-projects">
              {facets.projects.map((p) => (
                <option key={p.name} value={p.name} />
              ))}
            </datalist>
          </div>
          <div className="field">
            <label htmlFor="k-tags">
              Tags <em>comma separated</em>
            </label>
            <input id="k-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="design, rule" />
          </div>
        </div>
        <div className="field">
          <label htmlFor="k-body">
            Body <em>markdown · {fmtBytes(body.length)}</em>
          </label>
          <textarea id="k-body" className="textarea-lg" value={body} required onChange={(e) => setBody(e.target.value)} spellCheck={false} />
          {kind === 'memory' && toInstructions && body.length > 2500 && <span className="hint">This document goes into the instructions of every session; a memory document over 2–3 KB bloats the context. Move the long part to a Skill or Note.</span>}
        </div>
        <div className="field">
          <label>
            Extra files <em>placed next to SKILL.md (references/x.md)</em>
          </label>
          <div className="file-list">
            {files.map((f, i) => (
              <div className="file-item" key={i}>
                <input value={f.path} placeholder="references/example.md" onChange={(e) => setFiles(files.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)))} aria-label="File path" />
                <button type="button" className="btn-link" onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                  Remove
                </button>
                <textarea value={f.body} onChange={(e) => setFiles(files.map((x, j) => (j === i ? { ...x, body: e.target.value } : x)))} spellCheck={false} aria-label="File content" />
              </div>
            ))}
            <button type="button" className="btn-link" style={{ alignSelf: 'flex-start' }} onClick={() => setFiles([...files, { path: '', body: '' }])}>
              + Add file
            </button>
          </div>
        </div>
        <div className="field">
          <label>Targets</label>
          <div className="stack" style={{ gap: 8 }}>
            <label className="check">
              <input type="checkbox" checked={toInstructions} onChange={(e) => setToInstructions(e.target.checked)} /> Send as instructions in every session (MCP initialize; also the CLAUDE.md block when not tied to a project)
            </label>
            <label className="check">
              <input type="checkbox" checked={toFile} disabled={kind !== 'skill' || !!project.trim()} onChange={(e) => setToFile(e.target.checked)} /> Install into Claude Code as a file (~/.claude/skills/{slug || 'slug'}/SKILL.md; only Skill documents not tied to a project — project knowledge is not written to files by the install)
            </label>
            <label className="check">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled
            </label>
          </div>
        </div>
        {err && (
          <div className="err" role="alert">
            {err}
          </div>
        )}
        <div className="form-actions">
          <button type="submit" className="btn" disabled={busy}>
            {busy ? 'Saving…' : doc ? 'Save' : 'Create'}
          </button>
          <button type="button" className="btn-alt" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Drawer>
  );
}

function PlanDrawer({ plan, mcpEndpoint, onClose }: { plan: InstallPlanPreview | 'loading'; mcpEndpoint: string; onClose: () => void }) {
  const [tab, setTab] = useState<'plan' | 'claude' | 'instr'>('plan');
  return (
    <Drawer title="Claude + Codex install" kicker={`install plan · ${plan === 'loading' ? 'preparing' : plan.plan.target}`} onClose={onClose}>
      {plan === 'loading' ? (
        <p className="muted">Preparing the plan…</p>
      ) : (
        <>
          <p className="note">
            The <code>install</code> prompt produces a plan for the client you use. The two commands below connect to the same MCP server; then run <code>/mcp__arnexbrain__install</code> in that client.
          </p>
          <CopyLine label="Claude Code" value={`claude mcp add --transport http arnexbrain ${mcpEndpoint}`} />
          <CopyLine label="Codex CLI" value={`codex mcp add arnexbrain --url ${mcpEndpoint}`} />
          <div className="filters" style={{ marginTop: 14 }}>
            <button type="button" className={`filter ${tab === 'plan' ? 'on' : ''}`} onClick={() => setTab('plan')}>
              Files ({plan.plan.files.length})
            </button>
            <button type="button" className={`filter ${tab === 'claude' ? 'on' : ''}`} onClick={() => setTab('claude')}>
              Instruction block
            </button>
            <button type="button" className={`filter ${tab === 'instr' ? 'on' : ''}`} onClick={() => setTab('instr')}>
              MCP instructions ({fmtBytes(plan.instructionsBytes)})
            </button>
          </div>
          {tab === 'plan' && (
            <>
              <ul className="kv" style={{ marginTop: 14 }}>
                {plan.plan.files.map((f) => (
                  <li key={f.path}>
                    <span>{f.op === 'delete' ? 'delete' : 'write'}</span>
                    <code>
                      {plan.plan.root}/{f.path}
                      {f.version ? ` · v${f.version}` : ''} · {fmtBytes(f.bytes)}
                    </code>
                  </li>
                ))}
                <li>
                  <span>merge</span>
                  <code>{plan.plan.root}/{plan.plan.instructionFile.path} · the block between the markers</code>
                </li>
                <li>
                  <span>write</span>
                  <code>{plan.plan.root}/{plan.plan.manifest.path}</code>
                </li>
              </ul>
              <ol className="stack" style={{ marginTop: 14, paddingLeft: 18, fontSize: 12, color: 'var(--t-body)' }}>
                {plan.plan.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            </>
          )}
          {tab === 'claude' && (
            <pre className="md-view small" style={{ marginTop: 14 }}>
              {plan.claudeMd}
            </pre>
          )}
          {tab === 'instr' && (
            <pre className="md-view small" style={{ marginTop: 14 }}>
              {plan.instructions || '(no memory document goes into the instructions)'}
            </pre>
          )}
        </>
      )}
    </Drawer>
  );
}
