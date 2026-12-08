import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, fmtAgo, fmtDate, fmtDay, type VaultFacets, type VaultFieldDef, type VaultInput, type VaultItem, type VaultType } from '../api';
import type { AppData } from '../App';
import { copyText } from '../clipboard';
import { ConfirmButton, Drawer, PageHead } from '../components';
import { generatePassword, groupCode, totp } from '../totp';

const isSecret = (kind: string) => kind === 'secret' || kind === 'secret_multiline' || kind === 'totp';
/** Revealed values are masked again by themselves after this long */
const REMASK_MS = 30_000;

/** The value to copy: for a TOTP field the current code, not the secret seed */
function copyValue(it: VaultItem, key: string): Promise<string | null> {
  const f = it.fields[key];
  if (!f || f.value === null) return Promise.resolve(null);
  if (f.kind === 'totp') return totp(f.value).then((s) => s?.code ?? null);
  return Promise.resolve(f.value);
}

function expiryState(iso: string | null): { text: string; warn: boolean } | null {
  if (!iso) return null;
  const days = Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
  if (days < 0) return { text: 'expired', warn: true };
  if (days === 0) return { text: 'expires today', warn: true };
  if (days <= 14) return { text: `${days} days left`, warn: true };
  return { text: `expires ${fmtDay(iso)}`, warn: false };
}

export function Vault({ data }: { data: AppData }) {
  const [types, setTypes] = useState<VaultType[]>([]);
  const [items, setItems] = useState<VaultItem[] | null>(null);
  const [q, setQ] = useState('');
  const [type, setType] = useState<string | null>(null);
  const [fav, setFav] = useState(false);
  const [project, setProject] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [facets, setFacets] = useState<VaultFacets>({ projects: [], categories: [], types: [] });
  const [open, setOpen] = useState<VaultItem | null>(null);
  const [editing, setEditing] = useState<VaultItem | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trash, setTrash] = useState(false);
  const typeMap = useMemo(() => new Map(types.map((t) => [t.key, t])), [types]);
  // While typing, a late response of the previous search must not overwrite the new one
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [r, f] = await Promise.all([
        trash ? api.vaultTrash() : api.vaultList({ q, type: type ?? undefined, favorite: fav, project: project ?? undefined, category: category ?? undefined }),
        api.vaultFacets(),
      ]);
      if (mine !== seq.current) return;
      setItems(r.items);
      setFacets(f);
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    }
  }, [q, type, fav, project, category, trash]);

  useEffect(() => {
    api.vaultTypes().then((r) => setTypes(r.types)).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    const t = setTimeout(load, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const it of items ?? []) m.set(it.type, (m.get(it.type) ?? 0) + 1);
    return m;
  }, [items]);
  const usedTypes = types.filter((t) => counts.has(t.key) || t.key === type);
  const anyFilter = !!(q || type || fav || project || category);
  const clearAll = () => { setType(null); setFav(false); setProject(null); setCategory(null); };
  const expiring = (items ?? []).filter((it) => expiryState(it.expiresAt)?.warn).length;

  const afterChange = async (next?: VaultItem | null) => {
    await load();
    if (next !== undefined) setOpen(next);
    setEditing(null);
  };

  return (
    <>
      <PageHead
        title={
          <>
            Vault<b>.</b>
          </>
        }
        meta="Passwords, keys, tokens, sessions, certificates, cards, addresses, notes — all encrypted with AES-256-GCM. Every reveal by a client lands in the audit log."
        sub={items ? `${items.length} records${expiring ? ` · ${expiring} expiring soon` : ''} · ${data.info.store}` : undefined}
        actions={
          <button type="button" className="btn" onClick={() => setEditing('new')}>
            New record <span className="g">↗</span>
          </button>
        }
      />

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
      {facets.categories.length > 0 && (
        <div className="toolbar" style={{ paddingTop: 12 }}>
          <span className="label" style={{ minWidth: 72 }}>Category</span>
          <div className="filters" role="group" aria-label="Category filter">
            {facets.categories.map((p) => (
              <button type="button" key={p.name} className={`filter ${category === p.name ? 'on' : ''}`} onClick={() => setCategory(category === p.name ? null : p.name)}>
                {p.name}
                <small>{p.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="toolbar" style={{ paddingTop: facets.projects.length || facets.categories.length ? 12 : undefined }}>
        <input className="search" type="search" placeholder="Search: title, project, service, tag…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the Vault" />
        <div className="filters" role="group" aria-label="Type filter">
          <button type="button" className={`filter ${!anyFilter ? 'on' : ''}`} onClick={clearAll}>
            All
          </button>
          <button type="button" className={`filter ${fav ? 'on' : ''}`} onClick={() => setFav(!fav)}>
            Favorites
          </button>
          <button type="button" className={`filter ${trash ? 'on' : ''}`} onClick={() => setTrash(!trash)} title="Deleted records: can be restored">
            Trash
          </button>
          {usedTypes.map((t) => (
            <button type="button" key={t.key} className={`filter ${type === t.key ? 'on' : ''}`} onClick={() => setType(type === t.key ? null : t.key)}>
              {t.label}
              {counts.get(t.key) ? <small>{counts.get(t.key)}</small> : null}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="alert-box" role="alert">
          <b>Error</b>
          <span>{error}</span>
        </div>
      )}

      {items && items.length === 0 && (
        <div className="empty">
          <h3>{trash ? 'The trash is empty.' : anyFilter ? 'No matching records.' : 'The Vault is empty.'}</h3>
          <p>{anyFilter ? 'Widen the filter or clear the search.' : 'Add the first record; a client whose connection scope includes the Vault can find and use what is stored here.'}</p>
          {!anyFilter && !trash && (
            <button type="button" className="btn-alt" onClick={() => setEditing('new')}>
              New record
            </button>
          )}
        </div>
      )}

      {items && items.length > 0 && (
        <ul className="rows" style={{ marginTop: 18 }}>
          {items.map((it) => {
            const ex = expiryState(it.expiresAt);
            return (
              <li className="vrow" key={it.id} onClick={() => setOpen(it)}>
                <div>
                  {/* Keyboard access: the title is a real button, its click bubbles up to the row */}
                  <button type="button" className="row-title row-open">
                    {it.title}
                  </button>
                  <div className="meta-line" style={{ marginTop: 6 }}>
                    <b>{it.typeLabel}</b>
                    {it.project && <span style={{ color: 'var(--t-1)' }}>{it.project}</span>}
                    {it.category && <span>{it.category}</span>}
                    {it.subtitle && <span>{it.subtitle}</span>}
                    {it.url && <span className="muted">{it.url.replace(/^https?:\/\//, '').slice(0, 40)}</span>}
                  </div>
                </div>
                <div className="tags">
                  {it.broken && <span className="tag">Cannot decrypt</span>}
                  {it.trashedAt && <span className="tag">In trash · {fmtAgo(it.trashedAt)}</span>}
                  {it.favorite && <span className="tag">Favorite</span>}
                  {it.tags.filter((t) => !t.startsWith('trashed:')).map((t) => (
                    <span className="tag quiet" key={t}>
                      {t}
                    </span>
                  ))}
                </div>
                <div className="row-side">
                  <span>{fmtAgo(it.updatedAt)}</span>
                  {ex && <span className={ex.warn ? 'expire' : ''}>{ex.text}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {open && !editing && (
        <ItemDrawer
          item={open}
          type={typeMap.get(open.type)}
          onClose={() => setOpen(null)}
          onEdit={() => setEditing(open)}
          onDeleted={() => afterChange(null)}
          onChanged={(it) => {
            setOpen(it);
            load();
          }}
        />
      )}
      {editing && (
        <EditDrawer
          types={types}
          item={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(it) => afterChange(it)}
        />
      )}
    </>
  );
}

/* ---------------------------------------------------------------- detail */

function ItemDrawer({ item, type, onClose, onEdit, onDeleted, onChanged }: { item: VaultItem; type?: VaultType; onClose: () => void; onEdit: () => void; onDeleted: () => void; onChanged: (it: VaultItem) => void }) {
  const [revealed, setRevealed] = useState<VaultItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const view = revealed ?? item;
  const anySecret = Object.values(item.fields).some((f) => f.masked && f.value !== null);

  const reveal = async (): Promise<VaultItem | null> => {
    if (revealed) return revealed;
    setBusy(true);
    try {
      const r = await api.vaultReveal(item.id);
      setRevealed(r.item);
      return r.item;
    } catch (e) {
      setErr((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  // Revealed values are masked again after a while (so they are not left open on screen)
  useEffect(() => {
    if (!revealed) return;
    const t = setTimeout(() => setRevealed(null), REMASK_MS);
    return () => clearTimeout(t);
  }, [revealed]);

  const copy = (key: string) => {
    setErr(null);
    const st = { value: null as string | null, revealFailed: false };
    // The value is handed to the clipboard as a promise: the clipboard write starts inside the click (Safari/iOS),
    // and the user gesture is not lost while waiting for the reveal
    const source = (async () => {
      let it: VaultItem = view;
      if (it.fields[key]?.masked && !revealed) {
        const r = await reveal();
        if (!r) {
          st.revealFailed = true;
          return null;
        }
        it = r;
      }
      st.value = await copyValue(it, key);
      return st.value;
    })();
    void copyText(source).then((ok) => {
      if (ok) {
        setCopied(key);
        setTimeout(() => setCopied(null), 1400);
      } else if (!st.revealFailed) {
        // reveal() already reported the reveal error; the clipboard is not cleared and "Copied" is not shown
        setErr(st.value === null ? 'Could not produce a value to copy' : 'No clipboard access');
      }
    });
  };

  const toggleFav = async () => {
    try {
      const r = await api.vaultUpdate(item.id, { favorite: !item.favorite });
      onChanged(r.item);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const act = (fn: () => Promise<unknown>) => async () => {
    setBusy(true);
    try {
      await fn();
      onDeleted();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  const remove = act(() => api.vaultDelete(item.id));
  const restore = act(() => api.vaultRestore(item.id));
  const purge = act(() => api.vaultPurge(item.id));

  const ex = expiryState(item.expiresAt);
  const ordered = [...(type?.fields ?? []).map((f) => f.key), ...Object.keys(view.fields).filter((k) => !type?.fields.some((f) => f.key === k))].filter((k, i, a) => a.indexOf(k) === i && k !== 'totp_code');

  return (
    <Drawer title={item.title} kicker={`${item.typeLabel}${item.project ? ` · ${item.project}` : ''}${item.category ? ` · ${item.category}` : ''} · updated ${fmtAgo(item.updatedAt)}${item.lastRevealedAt ? ` · last revealed ${fmtAgo(item.lastRevealedAt)}` : ''}`} onClose={onClose}>
      <div className="inline">
        {item.url && /^https?:\/\//i.test(item.url) && (
          <a href={item.url} target="_blank" rel="noreferrer noopener" className="btn-link">
            {item.url.replace(/^https?:\/\//, '').slice(0, 48)} ↗
          </a>
        )}
        {item.url && !/^https?:\/\//i.test(item.url) && <span className="muted">{item.url.slice(0, 48)}</span>}
        {item.tags.filter((t) => !t.startsWith('trashed:')).map((t) => (
          <span className="tag quiet" key={t}>
            {t}
          </span>
        ))}
        {ex && <span className={`tag ${ex.warn ? 'alert' : 'quiet'}`}>{ex.text}</span>}
      </div>

      <ul className="fields">
        {ordered.map((key) => {
          const f = view.fields[key];
          if (!f) return null;
          const empty = f.value === null;
          const shown = !empty && f.masked && !revealed;
          return (
            <li key={key}>
              <span className="fl">{f.label}</span>
              {f.kind === 'totp' && revealed && f.value ? (
                <TotpView secret={f.value} />
              ) : (
                <span className={`fv ${shown ? 'masked' : ''} ${empty ? 'empty' : ''}`}>{empty ? '—' : shown ? '••••••••••••' : f.value}</span>
              )}
              <span className="fa">
                {!empty && (
                  <button type="button" className="btn-link" onClick={() => copy(key)} aria-label={f.kind === 'totp' ? `${f.label}: copy the current code` : `Copy ${f.label}`}>
                    {copied === key ? 'Copied' : f.kind === 'totp' ? 'Copy code' : 'Copy'}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>

      {(item.hasNotes || revealed?.notes) && (
        <div className="stack">
          <span className="label">Note</span>
          {revealed ? <pre className="code soft">{revealed.notes || '—'}</pre> : <span className="fv masked">••••••••</span>}
        </div>
      )}

      {err && (
        <span className="err" role="alert">
          {err}
        </span>
      )}

      {item.trashedAt ? (
        <div className="form-actions">
          <button type="button" className="btn" disabled={busy} onClick={restore}>
            Restore <span className="g">↗</span>
          </button>
          <ConfirmButton label="Delete permanently" confirm="This record will be deleted completely and cannot be recovered. Are you sure?" busy={busy} onConfirm={purge} />
        </div>
      ) : (
      <div className="form-actions">
        {(anySecret || item.hasNotes) && !revealed && !item.broken && (
          <button type="button" className="btn" disabled={busy} onClick={reveal}>
            Reveal <span className="g">↘</span>
          </button>
        )}
        {revealed && (
          <button type="button" className="btn" onClick={() => setRevealed(null)} title={`Hidden again by itself after ${REMASK_MS / 1000} s`}>
            Hide <span className="g">↗</span>
          </button>
        )}
        {!item.broken && (
          <button type="button" className="btn-alt" onClick={onEdit}>
            Edit
          </button>
        )}
        <button type="button" className="btn-alt" onClick={toggleFav}>
          {item.favorite ? 'Remove from favorites' : 'Add to favorites'}
        </button>
        <ConfirmButton label="Move to trash" confirm="Move the record to the trash? (can be restored from the trash)" busy={busy} onConfirm={remove} />
      </div>
      )}
      {revealed && <span className="hint muted">Revealed values are hidden again by themselves after {REMASK_MS / 1000} seconds.</span>}
      <span className="hint muted">Created {fmtDate(item.createdAt)} · id {item.id}</span>
    </Drawer>
  );
}

function TotpView({ secret }: { secret: string }) {
  // undefined: the first code is being computed; null: the secret seed could not be decoded
  const [state, setState] = useState<{ code: string; remaining: number; period: number } | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const tick = () => totp(secret).then((s) => alive && setState(s));
    tick();
    const t = setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [secret]);
  if (state === undefined) return <span className="fv empty">…</span>;
  if (!state) return <span className="fv empty">invalid TOTP secret</span>;
  return (
    <span className="totp">
      <b>{groupCode(state.code)}</b>
      <span className="bar" aria-hidden="true">
        <i style={{ width: `${(state.remaining / state.period) * 100}%` }} />
      </span>
      <span className="hint">{state.remaining} s</span>
    </span>
  );
}

/* ---------------------------------------------------------------- edit / new */

function EditDrawer({ types, item, onClose, onSaved }: { types: VaultType[]; item: VaultItem | null; onClose: () => void; onSaved: (it: VaultItem) => void }) {
  const [typeKey, setTypeKey] = useState<string | null>(item?.type ?? null);
  const [title, setTitle] = useState(item?.title ?? '');
  const [tags, setTags] = useState(item?.tags.join(', ') ?? '');
  const [project, setProject] = useState(item?.project ?? '');
  const [category, setCategory] = useState(item?.category ?? '');
  const [facets, setFacets] = useState<VaultFacets>({ projects: [], categories: [], types: [] });
  const [url, setUrl] = useState(item?.url ?? '');
  const [expiresAt, setExpiresAt] = useState(item?.expiresAt ? item.expiresAt.slice(0, 10) : '');
  const [favorite, setFavorite] = useState(item?.favorite ?? false);
  const [notes, setNotes] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [loadedSecrets, setLoadedSecrets] = useState(!item);
  const [show, setShow] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const type = types.find((t) => t.key === typeKey);
  const titleRef = useRef<HTMLInputElement>(null);

  // when editing, fetch the real values (a single reveal entry is logged)
  useEffect(() => {
    if (!item) return;
    api
      .vaultReveal(item.id)
      .then((r) => {
        const f: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.item.fields)) if (v.value !== null && k !== 'totp_code') f[k] = v.value;
        setFields(f);
        setNotes(r.item.notes ?? '');
        setLoadedSecrets(true);
      })
      .catch((e: Error) => setErr(e.message));
  }, [item]);

  useEffect(() => {
    if (type && !item) titleRef.current?.focus();
  }, [type, item]);
  useEffect(() => {
    api.vaultFacets().then(setFacets).catch(() => undefined);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!type) return;
    setBusy(true);
    setErr(null);
    const payload: VaultInput = {
      type: type.key,
      title,
      tags: tags.split(',').map((x) => x.trim()).filter(Boolean),
      project: project.trim() || null,
      category: category.trim() || null,
      url: url || null,
      favorite,
      expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59`).toISOString() : null,
      fields,
      notes,
    };
    try {
      const r = item ? await api.vaultUpdate(item.id, payload) : await api.vaultCreate(payload);
      onSaved(r.item);
    } catch (e2) {
      setErr((e2 as Error).message);
      setBusy(false);
    }
  };

  const fieldInput = (f: VaultFieldDef) => {
    const id = `vf-${f.key}`;
    const v = fields[f.key] ?? '';
    const set = (val: string) => setFields({ ...fields, [f.key]: val });
    const multi = f.kind === 'multiline' || f.kind === 'secret_multiline';
    if (multi) return <textarea id={id} value={v} spellCheck={false} onChange={(e) => set(e.target.value)} style={isSecret(f.kind) && !show[f.key] ? { WebkitTextSecurity: 'disc' } as React.CSSProperties : undefined} />;
    if (isSecret(f.kind)) {
      return (
        <div className="secret-input">
          <input id={id} type={show[f.key] ? 'text' : 'password'} autoComplete="new-password" value={v} onChange={(e) => set(e.target.value)} />
          <button type="button" onClick={() => setShow({ ...show, [f.key]: !show[f.key] })}>
            {show[f.key] ? 'Hide' : 'Show'}
          </button>
          {f.kind === 'secret' && (
            <button type="button" onClick={() => { set(generatePassword()); setShow({ ...show, [f.key]: true }); }}>
              Generate
            </button>
          )}
        </div>
      );
    }
    const typeAttr = f.kind === 'url' ? 'url' : f.kind === 'email' ? 'email' : f.kind === 'phone' ? 'tel' : f.kind === 'date' ? 'date' : f.kind === 'number' ? 'number' : 'text';
    return <input id={id} type={typeAttr} value={v} onChange={(e) => set(e.target.value)} />;
  };

  return (
    <Drawer title={item ? item.title : type ? `New ${type.label.toLowerCase()}` : 'New record'} kicker={item ? `${item.typeLabel} · edit` : 'Vault · new record'} onClose={onClose}>
      {!item && (
        <div className="stack">
          <span className="label">Type</span>
          <div className="type-grid">
            {types.map((t) => (
              <button type="button" key={t.key} className={typeKey === t.key ? 'on' : ''} onClick={() => setTypeKey(t.key)}>
                <b>{t.label}</b>
                <span>{t.description}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {type && (
        <form className="stack" onSubmit={submit}>
          {!loadedSecrets && <span className="hint muted">Decrypting values…</span>}
          <div className="field">
            <label htmlFor="v-title">Title</label>
            <input id="v-title" ref={titleRef} required value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`${type.label} · e.g. ${type.key === 'password' ? 'Hosting admin' : type.label}`} />
          </div>
          {type.fields.map((f) => (
            <div className="field" key={f.key}>
              <label htmlFor={`vf-${f.key}`}>
                <span>
                  {f.label}
                  {f.required ? '' : ' (optional)'}
                </span>
                <em>{f.key}</em>
              </label>
              {fieldInput(f)}
              {f.hint && <span className="hint">{f.hint}</span>}
            </div>
          ))}
          <div className="form-grid" style={{ paddingTop: 0 }}>
            <div className="field">
              <label htmlFor="v-project">
                <span>Project (optional)</span>
                <em>filter in search</em>
              </label>
              <input id="v-project" list="v-projects" value={project} onChange={(e) => setProject(e.target.value)} placeholder="Acme, Globex…" />
              <datalist id="v-projects">
                {facets.projects.map((p) => (
                  <option key={p.name} value={p.name} />
                ))}
              </datalist>
            </div>
            <div className="field">
              <label htmlFor="v-category">Category (optional)</label>
              <input id="v-category" list="v-categories" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="infrastructure, finance, social media…" />
              <datalist id="v-categories">
                {facets.categories.map((p) => (
                  <option key={p.name} value={p.name} />
                ))}
              </datalist>
            </div>
            <div className="field">
              <label htmlFor="v-tags">Tags</label>
              <input id="v-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="server, work, personal" />
            </div>
            <div className="field">
              <label htmlFor="v-url">Address</label>
              <input id="v-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
            </div>
            <div className="field">
              <label htmlFor="v-exp">Expires</label>
              <input id="v-exp" type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
            </div>
            <div className="field" style={{ justifyContent: 'flex-end' }}>
              <label className="check" style={{ marginTop: 26 }}>
                <input type="checkbox" checked={favorite} onChange={(e) => setFavorite(e.target.checked)} /> Favorite
              </label>
            </div>
          </div>
          <div className="field">
            <label htmlFor="v-notes">
              <span>Note</span>
              <em>encrypted</em>
            </label>
            <textarea id="v-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
          {err && (
            <span className="err" role="alert">
              {err}
            </span>
          )}
          <div className="form-actions">
            <button className="btn" type="submit" disabled={busy || !loadedSecrets}>
              {busy ? 'Saving' : item ? 'Save' : 'Add'} <span className="g">↗</span>
            </button>
            <button type="button" className="btn-alt" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </Drawer>
  );
}
