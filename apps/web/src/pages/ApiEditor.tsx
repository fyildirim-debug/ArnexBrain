import { useMemo, useState } from 'react';
import { api, type HttpMethod, type Manifest, type ParamDef, type SkillInfo } from '../api';
import type { AppData } from '../App';
import { PageHead } from '../components';
import { blankForm, emptyParam, emptyTool, fromManifest, toManifest, type AuthMode, type FormState, type ParamIn, type ParamRow, type ToolRow } from '../manifestForm';
import { Link, useRouter } from '../router';

/**
 * Editor for a new API (http skill). Form ⇄ manifest conversion (manifestForm.ts); OpenAPI import; JSON view.
 */

export function ApiEditor({ data, existing }: { data: AppData; existing?: SkillInfo }) {
  const { navigate } = useRouter();
  // The original manifest the form is laid over: the saved definition, an imported draft or the text coming back from JSON.
  // Fields the form does not have (extra secrets, headers, timeoutMs, default/items, links) are kept from here.
  const [base, setBase] = useState<Manifest | undefined>(existing?.manifest);
  const [form, setForm] = useState<FormState>(() => (existing?.manifest ? fromManifest(existing.manifest) : blankForm()));
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [issues, setIssues] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [oa, setOa] = useState({ url: '', prefix: '' });

  const manifest = useMemo(() => toManifest(form, base), [form, base]);
  const set = (patch: Partial<FormState>) => setForm({ ...form, ...patch });
  const setTool = (i: number, patch: Partial<ToolRow>) => set({ tools: form.tools.map((t, j) => (j === i ? { ...t, ...patch } : t)) });
  const setParam = (ti: number, pi: number, patch: Partial<ParamRow>) => setTool(ti, { params: form.tools[ti]!.params.map((p, j) => (j === pi ? { ...p, ...patch } : p)) });

  const currentManifest = (): Manifest => {
    if (!jsonMode) return manifest;
    return JSON.parse(jsonText) as Manifest;
  };

  const validate = async () => {
    setMsg(null);
    try {
      const r = await api.validateManifest(currentManifest());
      setIssues(r.ok ? [] : r.issues);
      if (r.ok) setMsg(`Valid · ${r.tools} tools`);
    } catch (e) {
      setIssues([(e as Error).message]);
    }
  };

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const m = currentManifest();
      if (existing) await api.updateSkill(existing.name, m);
      else await api.createSkill(m);
      await data.reloadSkills();
      navigate(`/skills/${m.name}`);
    } catch (e) {
      setIssues([(e as Error).message]);
      setBusy(false);
    }
  };

  const importOpenApi = async () => {
    if (!oa.url) return;
    setBusy(true);
    setMsg(null);
    try {
      const name = form.name || (new URL(oa.url).hostname.split('.').slice(-2, -1)[0] ?? 'api').replace(/[^a-z0-9]/g, '').slice(0, 20);
      const r = await api.importOpenApi({ url: oa.url, name, pathPrefix: oa.prefix || undefined, baseUrl: form.baseUrl !== 'https://' ? form.baseUrl : undefined });
      setBase(r.manifest);
      setForm(fromManifest(r.manifest));
      setJsonMode(false);
      setIssues([]);
      setMsg(`${r.manifest.tools.length} tools imported${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}. Review and save.`);
    } catch (e) {
      setIssues([(e as Error).message]);
    } finally {
      setBusy(false);
    }
  };

  const toggleJson = () => {
    if (!jsonMode) {
      // The whole original manifest + the changes from the form: the fields the form does not show are here too
      setJsonText(JSON.stringify(manifest, null, 2));
      setJsonMode(true);
    } else {
      try {
        const parsed: unknown = JSON.parse(jsonText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the root must be an object');
        // Everything in the JSON becomes the new base; going back to the form drops no field
        setBase(parsed as Manifest);
        setForm(fromManifest(parsed as Manifest));
        setJsonMode(false);
        setIssues(null);
      } catch (e) {
        setIssues([`Could not read the JSON: ${(e as Error).message}`]);
      }
    }
  };

  return (
    <>
      <PageHead
        title={
          existing ? (
            <>
              {existing.title}
              <b>.</b>
            </>
          ) : (
            <>
              New API<b>.</b>
            </>
          )
        }
        meta="Turn a REST API into a tool set as plain HTTP requests, with no script. The definition is kept in the server's store and shows up in the connector as soon as you save."
        sub={existing ? <Link to={`/skills/${existing.name}`}>API page</Link> : <Link to="/skills">APIs</Link>}
      />

      {!existing && (
        <section className="section" style={{ paddingTop: 'clamp(20px,3vh,32px)' }}>
          <div className="section-head">
            <h2>Import from OpenAPI</h2>
            <p>Give the URL of a JSON spec; tools, parameters and the auth header are derived automatically. Optional.</p>
          </div>
          <div className="form-grid">
            <div className="field wide">
              <label htmlFor="oa-url">Spec URL</label>
              <input id="oa-url" placeholder="https://api.example.com/openapi.json" value={oa.url} onChange={(e) => setOa({ ...oa, url: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="oa-prefix">
                <span>Path prefix</span>
                <em>optional</em>
              </label>
              <input id="oa-prefix" placeholder="/v1/zones" value={oa.prefix} onChange={(e) => setOa({ ...oa, prefix: e.target.value })} />
              <span className="hint">For large specs only operations under this path are taken (at most 80 tools).</span>
            </div>
          </div>
          <div className="form-actions">
            <button type="button" className="btn-alt" disabled={busy || !oa.url} onClick={importOpenApi}>
              Import ↘
            </button>
          </div>
        </section>
      )}

      <section className="section">
        <div className="section-head">
          <h2>{jsonMode ? 'Manifest (JSON)' : 'Basics'}</h2>
          <button type="button" className="btn-link" onClick={toggleJson}>
            {jsonMode ? 'Back to the form' : 'Edit as JSON'}
          </button>
        </div>
        {jsonMode ? (
          <div className="field">
            <textarea value={jsonText} spellCheck={false} style={{ minHeight: 480 }} onChange={(e) => setJsonText(e.target.value)} />
            <span className="hint">Fields the form does not show (per-tool headers, timeoutMs, parameter default/items, extra secrets, links) can be edited here; they are kept when you go back to the form and when you save.</span>
          </div>
        ) : (
          <>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="f-name">
                  <span>Short name</span>
                  <em>tool prefix</em>
                </label>
                <input id="f-name" value={form.name} disabled={!!existing} placeholder="example" onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '') })} />
                <span className="hint">Lowercase letters and digits; no underscore (it would be confused with tool names). Tools are named "{form.name || 'example'}_...".</span>
              </div>
              <div className="field">
                <label htmlFor="f-title">Title</label>
                <input id="f-title" value={form.title} placeholder="Example API" onChange={(e) => set({ title: e.target.value })} />
              </div>
              <div className="field wide">
                <label htmlFor="f-desc">Description</label>
                <input id="f-desc" value={form.description} placeholder="The one sentence a client sees when picking the skill" onChange={(e) => set({ description: e.target.value })} />
              </div>
              <div className="field wide">
                <label htmlFor="f-instr">
                  <span>Instructions</span>
                  <em>optional</em>
                </label>
                <textarea id="f-instr" value={form.instructions} placeholder="Short operating note given to the client on connect: where to start, what to watch out for" onChange={(e) => set({ instructions: e.target.value })} />
              </div>
              <div className="field wide">
                <label htmlFor="f-base">Base URL</label>
                <input id="f-base" value={form.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} />
              </div>
              <div className="field">
                <label htmlFor="f-auth">Authentication</label>
                <select id="f-auth" value={form.auth} onChange={(e) => set({ auth: e.target.value as AuthMode })}>
                  <option value="bearer">Authorization: Bearer &lt;token&gt;</option>
                  <option value="header">Custom header</option>
                  <option value="query">Query parameter</option>
                  <option value="none">No authentication</option>
                </select>
              </div>
              {form.auth !== 'none' && (
                <div className="field">
                  <label htmlFor="f-key">
                    <span>Secret key</span>
                    <em>entered in the panel</em>
                  </label>
                  <input id="f-key" value={form.secretKey} onChange={(e) => set({ secretKey: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })} />
                </div>
              )}
              {(form.auth === 'header' || form.auth === 'query') && (
                <div className="field">
                  <label htmlFor="f-hn">{form.auth === 'header' ? 'Header name' : 'Parameter name'}</label>
                  <input id="f-hn" value={form.headerName} onChange={(e) => set({ headerName: e.target.value })} />
                </div>
              )}
            </div>

            <div className="section-head" style={{ marginTop: 'clamp(28px,5vh,56px)' }}>
              <h2>Tools</h2>
              <p>Each tool is one HTTP request. {'{param}'} placeholders in the path become path parameters automatically.</p>
            </div>
            <ul className="rows">
              {form.tools.map((t, ti) => (
                <li key={ti} style={{ padding: 'var(--row-pad) 0', borderBottom: '1px solid var(--hair)' }}>
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor={`t-${ti}-name`}>Tool name</label>
                      <input id={`t-${ti}-name`} value={t.name} placeholder="list_items" onChange={(e) => setTool(ti, { name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />
                    </div>
                    <div className="field">
                      <label htmlFor={`t-${ti}-method`}>Method</label>
                      <select
                        id={`t-${ti}-method`}
                        value={t.method}
                        onChange={(e) => {
                          const method = e.target.value as HttpMethod;
                          setTool(ti, { method, readOnly: method === 'GET', destructive: method === 'DELETE' });
                        }}
                      >
                        {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as HttpMethod[]).map((m) => (
                          <option key={m}>{m}</option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor={`t-${ti}-path`}>Path</label>
                      <input id={`t-${ti}-path`} value={t.path} placeholder="/items/{id}" onChange={(e) => setTool(ti, { path: e.target.value })} />
                    </div>
                    <div className="field wide">
                      <label htmlFor={`t-${ti}-desc`}>Description</label>
                      <input id={`t-${ti}-desc`} value={t.description} placeholder="What it does and when to use it" onChange={(e) => setTool(ti, { description: e.target.value })} />
                    </div>
                    <div className="field wide inline" style={{ flexDirection: 'row' }}>
                      <label className="check">
                        <input type="checkbox" checked={t.readOnly} onChange={(e) => setTool(ti, { readOnly: e.target.checked })} /> read-only
                      </label>
                      <label className="check">
                        <input type="checkbox" checked={t.destructive} onChange={(e) => setTool(ti, { destructive: e.target.checked })} /> destructive
                      </label>
                      <label className="check">
                        <input type="checkbox" checked={t.encoding === 'form'} onChange={(e) => setTool(ti, { encoding: e.target.checked ? 'form' : 'json' })} /> form-urlencoded body
                      </label>
                    </div>
                  </div>
                  {t.params.length > 0 && (
                    <div className="table-wrap" style={{ marginTop: 18, borderTop: '1px solid var(--hair-soft)' }}>
                      <table>
                        <thead>
                          <tr>
                            <th>Parameter</th>
                            <th>Type</th>
                            <th>Sent in</th>
                            <th>Required</th>
                            <th>Description</th>
                            <th>Enum</th>
                            <th></th>
                          </tr>
                        </thead>
                        <tbody>
                          {t.params.map((p, pi) => (
                            <tr key={pi}>
                              <td>
                                <input aria-label="Parameter name" value={p.name} onChange={(e) => setParam(ti, pi, { name: e.target.value.replace(/[^a-zA-Z0-9_]/g, '') })} />
                              </td>
                              <td>
                                <select aria-label="Type" value={p.type} onChange={(e) => setParam(ti, pi, { type: e.target.value as ParamDef['type'] })}>
                                  {['string', 'integer', 'number', 'boolean', 'array', 'object'].map((x) => (
                                    <option key={x}>{x}</option>
                                  ))}
                                </select>
                              </td>
                              <td>
                                <select aria-label="Sent in" value={p.in} onChange={(e) => setParam(ti, pi, { in: e.target.value as ParamIn })}>
                                  <option value="path">path</option>
                                  <option value="query">query</option>
                                  <option value="body">body field</option>
                                  <option value="raw">whole body</option>
                                  <option value="none">not sent</option>
                                </select>
                              </td>
                              <td>
                                <label className="check">
                                  <input type="checkbox" checked={p.in === 'path' || p.required} disabled={p.in === 'path'} onChange={(e) => setParam(ti, pi, { required: e.target.checked })} />
                                </label>
                              </td>
                              <td>
                                <input aria-label="Description" value={p.description} onChange={(e) => setParam(ti, pi, { description: e.target.value })} />
                              </td>
                              <td>
                                <input aria-label="Enum" placeholder="a, b, c" value={p.enum} onChange={(e) => setParam(ti, pi, { enum: e.target.value })} />
                              </td>
                              <td className="num">
                                <button type="button" className="btn-link" onClick={() => setTool(ti, { params: t.params.filter((_, j) => j !== pi) })}>
                                  Delete
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div className="inline" style={{ marginTop: 16 }}>
                    <button type="button" className="btn-link" onClick={() => setTool(ti, { params: [...t.params, emptyParam()] })}>
                      Add parameter
                    </button>
                    <button type="button" className="btn-link" onClick={() => set({ tools: form.tools.filter((_, j) => j !== ti) })}>
                      Delete tool
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            <div className="inline" style={{ paddingTop: 16 }}>
              <button type="button" className="btn-alt" onClick={() => set({ tools: [...form.tools, emptyTool()] })}>
                Add tool
              </button>
            </div>
          </>
        )}
      </section>

      <div className="form-actions">
        <button type="button" className="btn" disabled={busy} onClick={save}>
          {existing ? 'Save' : 'Create'} <span className="g">↗</span>
        </button>
        <button type="button" className="btn-alt" disabled={busy} onClick={validate}>
          Validate
        </button>
        {msg && (
          <span className="ok" role="status">
            {msg}
          </span>
        )}
      </div>
      {issues && issues.length > 0 && (
        <div className="alert-box" role="alert">
          <b>Problem</b>
          <span>
            {issues.map((i, k) => (
              <div key={k}>{i}</div>
            ))}
          </span>
        </div>
      )}
    </>
  );
}
