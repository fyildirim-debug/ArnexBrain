import { Link } from '../router';
import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { api, fmtAgo, type MemoryEntry, type MemoryInput, type MemoryStats } from '../api';
import { ConfirmButton, Drawer, PageHead } from '../components';

interface Category {
  key: string;
  label: string;
  description: string;
}

/** Tags managed by the brain and the tools: not shown raw in the row, kept in a separate section of the drawer */
const SYSTEM_TAG = /^(related|rel|vault|doc|verified|unverified|disputed|merged-into|superseded-by|valid-until|retired|retired-reason|compacted):/;
const REL_LABEL: Record<string, string> = { depends_on: 'depends on', part_of: 'part of', cause_of: 'cause of', related: 'related' };

function tagInfo(tags: string[]) {
  const after = (prefix: string) => tags.find((t) => t.startsWith(prefix))?.slice(prefix.length) ?? null;
  const related = new Map<string, string | null>();
  for (const t of tags) {
    if (t.startsWith('related:')) related.set(t.slice(8), related.get(t.slice(8)) ?? null);
    const m = /^rel:([a-z_]+):(.+)$/.exec(t);
    if (m) related.set(m[2]!, m[1]!);
  }
  return {
    related,
    plain: tags.filter((t) => !SYSTEM_TAG.test(t)),
    system: tags.filter((t) => SYSTEM_TAG.test(t)),
    vault: tags.filter((t) => t.startsWith('vault:')).length,
    docs: tags.filter((t) => t.startsWith('doc:')).map((t) => t.slice(4)),
    verified: after('verified:'),
    disputed: after('disputed:'),
    passive: after('retired:'),
    cause: after('retired-reason:'),
    compacted: after('compacted:'),
    merged: after('merged-into:'),
    superseded: after('superseded-by:'),
  };
}

const sourceLabel = (source: string) => (source === 'mcp' ? 'Client' : source === 'panel' ? 'Panel' : source.startsWith('memory-ai') || source === 'opencode-go' ? 'Brain' : 'Seed');

/**
 * Long-term memory: facts collected automatically from conversations.
 * Every entry goes out with the MCP instructions in every session; this page is the place to correct and delete by hand.
 */
export function Memory() {
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [q, setQ] = useState('');
  /** All: active + retired · Retired: history of systems no longer running · Archive: merged and superseded entries */
  const [view, setView] = useState<'all' | 'passive' | 'archived'>('all');
  const [category, setCategory] = useState<string | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [editing, setEditing] = useState<MemoryEntry | 'new' | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chatImport, setChatImport] = useState<{ busy: boolean; result: string | null }>({ busy: false, result: null });
  /** Chat export: converted to base64 in the browser; the server spreads the chats over the queue */
  const importChats = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) { setError('The file can be at most 50 MB.'); return; }
    setChatImport({ busy: true, result: null });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const r = await api.memoryImportChats({ filename: file.name, data: btoa(binary) });
      const label = r.source === 'claude' ? 'Claude' : 'ChatGPT';
      setChatImport({ busy: false, result: `${label}: ${r.queuedConversations} of ${r.conversations} chats (${r.queuedChunks} chunks) queued${r.lastAt ? `, the last chunk is due at ${new Date(r.lastAt).toLocaleString('en-US')}` : ''}. Skipped: ${r.skippedDuplicate} imported before, ${r.skippedShort} too short, ${r.skippedCap} left out this time because of the cap. 30-day usage ${r.monthlyUsed + r.queuedChunks}/${r.monthlyMax} chunks.` });
    } catch (e) {
      setChatImport({ busy: false, result: null });
      setError((e as Error).message);
    }
  };
  // While typing, a late response of the previous search must not overwrite the new one
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [list, s] = await Promise.all([api.memoryList({ archived: view === 'archived' ? 'true' : undefined, passive: view === 'passive' ? 'true' : undefined, q, category: category ?? undefined, project: project ?? undefined }), api.memoryStats()]);
      if (mine !== seq.current) return;
      setEntries(list.entries);
      setStats(s);
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    }
  }, [q, category, project, view]);

  useEffect(() => {
    api.memoryCategories().then((r) => setCategories(r.categories)).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    const t = setTimeout(load, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const labelOf = (key: string) => categories.find((c) => c.key === key)?.label ?? key;
  const anyFilter = !!(q || category || project || view !== 'all');
  const clearFilters = () => { setCategory(null); setProject(null); setQ(''); setView('all'); };
  /** Find a key: the filters are cleared and the search goes to that key */
  const findKey = (key: string) => { setView('all'); setCategory(null); setProject(null); setQ(key); setEditing(null); };

  const showInstructions = async () => {
    try {
      const r = await api.memoryInstructions();
      setPreview(r.text || '(No entries yet.)');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <PageHead
        title={
          <>
            Memory<b>.</b>
          </>
        }
        meta="Facts collected from conversations. They go out in every session with the MCP instructions, and in Claude Code with the CLAUDE.md block. When a topic comes up again no new row is added, the entry is overwritten — memory does not grow, it stays current."
        sub={stats ? `${stats.total} entries · ${stats.pinned} pinned · last change ${fmtAgo(stats.updatedAt)}` : undefined}
        actions={
          <>
            <Link to="/settings" className="btn-alt">Memory settings</Link>
            <button type="button" className="btn-alt" onClick={showInstructions}>
              Preview instructions
            </button>
            <Link to="/brain" className="btn-alt">Neuron map</Link>
            <button type="button" className="btn" onClick={() => setEditing('new')}>
              Add entry <span className="g">↗</span>
            </button>
          </>
        }
      />
      {error && (
        <div className="alert-box" role="alert">
          {error}
        </div>
      )}

      <div className="mem-bar">
        <input className="search" type="search" placeholder="Search: fact, key, project, tag…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search memory" />
        {stats && stats.projects.length > 0 && (
          <select value={project ?? ''} onChange={(e) => setProject(e.target.value || null)} aria-label="Project filter">
            <option value="">All projects ({stats.projects.length})</option>
            {stats.projects.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} · {p.count}
              </option>
            ))}
          </select>
        )}
        <div className="filters" role="group" aria-label="View">
          {([['all', 'All'], ['passive', 'Retired'], ['archived', 'Archive']] as const).map(([v, label]) => (
            <button type="button" key={v} className={`filter ${view === v ? 'on' : ''}`} aria-pressed={view === v} onClick={() => setView(v)} title={v === 'passive' ? 'History of systems no longer running' : v === 'archived' ? 'Entries that were merged or replaced by newer information' : 'Active and retired entries'}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mem-cats">
        <div className="filters" role="group" aria-label="Category filter">
          <button type="button" className={`filter ${!category ? 'on' : ''}`} onClick={() => setCategory(null)}>
            All categories
          </button>
          {categories.map((c) => {
            const n = stats?.categories.find((x) => x.category === c.key)?.count ?? 0;
            if (!n && category !== c.key) return null;
            return (
              <button type="button" key={c.key} className={`filter ${category === c.key ? 'on' : ''}`} onClick={() => setCategory(category === c.key ? null : c.key)} title={c.description}>
                {c.label}
                {n ? <small>{n}</small> : null}
              </button>
            );
          })}
        </div>
        {anyFilter && (
          <p className="mem-count" role="status">
            {entries ? `${entries.length} entries` : '…'}
            <button type="button" className="btn-link" onClick={clearFilters}>
              Clear filters
            </button>
          </p>
        )}
      </div>

      <div style={{ marginTop: 'clamp(18px,3vh,28px)' }}>
        {entries && entries.length > 0 && (
          <div className="rows" role="list">
            {entries.map((e) => {
              const info = tagInfo(e.tags);
              return (
                <div className={`mrow ${info.passive ? 'is-passive' : ''}`} role="listitem" key={e.id} onClick={() => setEditing(e)}>
                  <div className="mrow-main">
                    {/* Keyboard access: the text is a real button, its click bubbles up to the row */}
                    <button type="button" className="row-open mrow-text">
                      {e.text}
                    </button>
                    <div className="mrow-meta">
                      <b>{labelOf(e.category)}</b>
                      {e.project && <span className="mrow-project">{e.project}</span>}
                      <span className="mrow-key">{e.key}</span>
                      {info.disputed && <span className="warn" title={`Conflicts with the live system (${info.disputed})`}>Conflict</span>}
                      {info.verified && <span title={`Verified against the live system: ${info.verified}`}>Verified</span>}
                      {info.compacted && <span title={`Details were shortened on ${info.compacted}; the original text is in the version history`}>Compacted</span>}
                      {info.merged && <span>Merged → {info.merged}</span>}
                      {info.superseded && <span>Replaced by → {info.superseded}</span>}
                      {info.related.size > 0 && <span>{info.related.size} links</span>}
                      {info.vault > 0 && <span>Vault {info.vault}</span>}
                      {info.docs.length > 0 && <span>Docs {info.docs.length}</span>}
                      {info.plain.slice(0, 3).map((t) => (
                        <span key={t} className="mrow-tag">#{t}</span>
                      ))}
                      {info.plain.length > 3 && <span className="mrow-tag">+{info.plain.length - 3}</span>}
                    </div>
                  </div>
                  <div className="mrow-side">
                    {e.pinned ? <span className="tag alert">Pinned</span> : info.passive ? <span className="tag quiet" title={`History of a system no longer in use since ${info.passive}`}>Retired</span> : null}
                    <span>
                      {sourceLabel(e.source)} · {e.revision > 1 ? `version ${e.revision}` : 'first version'}
                    </span>
                    <span>{fmtAgo(e.updatedAt)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {entries && entries.length === 0 && (
          <div className="empty">
            <h3>{anyFilter ? 'No matching entries.' : 'Memory is empty.'}</h3>
            <p>
              {anyFilter
                ? 'Clear the filter or search for something else.'
                : 'When something lasting comes up in a conversation, the client writes it here with knowledge_memory_save. You can also add entries by hand.'}
            </p>
          </div>
        )}
      </div>

      <section className="section">
        <div className="section-head">
          <h2>How it works</h2>
          <span className="label">knowledge_memory_*</span>
        </div>
        <p className="note">
          The client receives this table with the instructions in every session. When something lasting comes up in a conversation it writes it with <code>knowledge_memory_save</code>; when something known changes it corrects it with <code>knowledge_memory_update</code>, and removes what is no longer valid with <code>knowledge_memory_delete</code>. The same key or a very similar sentence is not saved twice. Secrets do not go here but to the Vault.
        </p>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>Chat export</h2>
          <span className="label">claude · chatgpt</span>
        </div>
        <p className="note">
          Upload the <code>conversations.json</code> file (or the whole zip) of an export you downloaded from Claude or ChatGPT. Chats enter the processing queue newest first. The queue takes at most 60 chunks a day and at most 400 chunks per source in 30 days (about 4 dollars). The brain extracts facts on its own budget, each with a verbatim quote from the chat. The same chat is not imported twice; chats that hit the cap are taken on the next upload. At most 50 MB.
        </p>
        <label className="btn-alt" aria-disabled={chatImport.busy}>
          {chatImport.busy ? 'Uploading…' : 'Choose export file'}
          <input type="file" accept=".json,.zip" hidden disabled={chatImport.busy} onChange={(e) => { void importChats(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
        {chatImport.result && <p className="note" role="status">{chatImport.result}</p>}
      </section>

      {preview !== null && (
        <Drawer title="Preview instructions" kicker="sent in every session" onClose={() => setPreview(null)}>
          <p className="note">
            This text goes to every client in MCP <code>initialize.instructions</code>; in Claude Code it is also written to the CLAUDE.md block.
          </p>
          <pre className="md-view small" style={{ marginTop: 14 }}>
            {preview}
          </pre>
        </Drawer>
      )}


      {editing && (
        <EditDrawer
          entry={editing === 'new' ? null : editing}
          categories={categories}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            await load();
            setEditing(null);
          }}
          onDeleted={async () => {
            await load();
            setEditing(null);
          }}
          onFind={findKey}
        />
      )}
    </>
  );
}


function EditDrawer({
  entry,
  categories,
  onClose,
  onSaved,
  onDeleted,
  onFind,
}: {
  entry: MemoryEntry | null;
  categories: Category[];
  onClose: () => void;
  onSaved: () => void;
  onDeleted: () => void;
  onFind: (key: string) => void;
}) {
  const [text, setText] = useState(entry?.text ?? '');
  const [key, setKey] = useState(entry?.key ?? '');
  const [category, setCategory] = useState(entry?.category ?? 'fact');
  const [project, setProject] = useState(entry?.project ?? '');
  // User tags are edited; link and status tags are kept apart and preserved on save
  const [tags, setTags] = useState(tagInfo(entry?.tags ?? []).plain.join(', '));
  const [system, setSystem] = useState<string[]>(tagInfo(entry?.tags ?? []).system);
  const sys = tagInfo(system);
  const unlink = (key: string) => setSystem((list) => list.filter((t) => t !== `related:${key}` && !(t.startsWith('rel:') && t.endsWith(`:${key}`))));
  const [pinned, setPinned] = useState(entry?.pinned ?? false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const catInfo = categories.find((c) => c.key === category);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const input: MemoryInput = {
      text,
      key: key.trim() || undefined,
      category,
      project: project.trim() || null,
      tags: [...tags.split(',').map((t) => t.trim()).filter(Boolean), ...system],
      pinned,
    };
    try {
      if (entry) await api.memoryUpdate(entry.id, input);
      else await api.memorySave(input);
      onSaved();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    try {
      if (entry) await api.memoryDelete(entry.id);
      onDeleted();
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };

  return (
    <Drawer title={entry ? 'Edit entry' : 'New entry'} kicker={entry ? `${entry.key} · version ${entry.revision}` : 'long-term memory'} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label>Category</label>
          <div className="filters" role="group" aria-label="Category">
            {categories.map((c) => (
              <button type="button" key={c.key} className={`filter ${category === c.key ? 'on' : ''}`} onClick={() => setCategory(c.key)}>
                {c.label}
              </button>
            ))}
          </div>
          {catInfo && <span className="hint">{catInfo.description}</span>}
        </div>
        <div className="field">
          <label htmlFor="m-text">
            Fact <em>one sentence that stands on its own</em>
          </label>
          <textarea id="m-text" rows={3} value={text} required maxLength={600} onChange={(e) => setText(e.target.value)} placeholder="The user ..." />
          <span className="hint">{text.length}/600</span>
        </div>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="m-key">
              Key <em>{entry ? 'the same topic is written here' : 'derived from the text when empty'}</em>
            </label>
            <input id="m-key" value={key} onChange={(e) => setKey(e.target.value)} placeholder="git-commit-signature" />
          </div>
          <div className="field">
            <label htmlFor="m-project">Project</label>
            <input id="m-project" value={project} onChange={(e) => setProject(e.target.value)} />
          </div>
        </div>
        <div className="field">
          <label htmlFor="m-tags">
            Tags <em>comma separated</em>
          </label>
          <input id="m-tags" value={tags} onChange={(e) => setTags(e.target.value)} />
        </div>
        {system.length > 0 && (
          <div className="field">
            <label>
              Links and status <em>managed by the brain and the tools</em>
            </label>
            {(sys.passive || sys.verified || sys.disputed || sys.compacted || sys.merged || sys.superseded || sys.vault > 0 || sys.docs.length > 0) && (
              <div className="mem-state">
                {sys.passive && (
                  <span>
                    Retired · belongs to a system no longer in use since {sys.passive}
                    {sys.cause && (
                      <>
                        {' '}· reason:{' '}
                        <button type="button" className="mem-key" onClick={() => onFind(sys.cause!)}>
                          {sys.cause}
                        </button>
                      </>
                    )}
                  </span>
                )}
                {sys.compacted && <span>Details were shortened on {sys.compacted}; the original text is in the version history</span>}
                {sys.verified && <span>Verified against the live system · {sys.verified}</span>}
                {sys.disputed && <span className="warn">Conflicts with the live system · {sys.disputed}</span>}
                {sys.merged && <span>Merged into → <button type="button" className="mem-key" onClick={() => onFind(sys.merged!)}>{sys.merged}</button></span>}
                {sys.superseded && <span>Replaced by → <button type="button" className="mem-key" onClick={() => onFind(sys.superseded!)}>{sys.superseded}</button></span>}
                {sys.vault > 0 && <span>Linked to {sys.vault} Vault records</span>}
                {sys.docs.length > 0 && <span>Docs: {sys.docs.join(', ')}</span>}
              </div>
            )}
            {sys.related.size > 0 && (
              <ul className="mem-links" aria-label="Linked entries">
                {[...sys.related].map(([key, rel]) => (
                  <li key={key}>
                    <button type="button" className="mem-key" onClick={() => onFind(key)} title="Find this entry in the list">
                      {key}
                    </button>
                    {rel && rel !== 'related' && <small>{REL_LABEL[rel] ?? rel}</small>}
                    <button type="button" className="mem-unlink" onClick={() => unlink(key)} aria-label={`Remove the link to ${key}`} title="Remove link (applied on save)">
                      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="field">
          <label>
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} /> Pin
          </label>
          <span className="hint">Comes first even when the instructions run short of room. Only for entries that are really critical.</span>
        </div>
        {err && (
          <div className="alert-box" role="alert">
            {err}
          </div>
        )}
        <div className="form-actions">
          <button type="submit" className="btn" disabled={busy || !text.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          {entry && <ConfirmButton label="Move to trash" confirm="Move to the trash? (restore from Settings → Second brain → Deleted entries)" onConfirm={remove} />}
        </div>
      </form>
    </Drawer>
  );
}
