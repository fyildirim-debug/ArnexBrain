import { useState, type FormEvent } from 'react';
import { api, fmtAgo, type ParamDef, type RunResult, type SkillInfo, type ToolInfo } from '../api';
import type { AppData } from '../App';
import { ConfirmButton, CopyLine, Drawer, PageHead } from '../components';
import { Link, useRouter } from '../router';

export function SkillPage({ skill, data }: { skill: SkillInfo; data: AppData }) {
  const [tool, setTool] = useState<ToolInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { navigate } = useRouter();
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteSkill(skill.name);
      await data.reloadSkills();
      navigate('/skills');
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <>
      <PageHead
        title={
          <>
            {skill.title}
            <b>.</b>
          </>
        }
        meta={skill.description}
        sub={
          <>
            <Link to="/skills">APIs</Link> · {skill.tools.length} tools · {skill.kind === 'http' ? 'HTTP' : 'script'} · {skill.entry}
          </>
        }
      />
      {skill.source === 'db' && (
        <div className="inline" style={{ paddingTop: 18 }}>
          <Link to={`/skills/${skill.name}/edit`} className="btn-alt">
            Edit definition ↗
          </Link>
          <ConfirmButton label="Delete API" confirm="Delete? Its settings go too" busy={busy} onConfirm={remove} />
          {err && (
            <span className="err" role="alert">
              {err}
            </span>
          )}
        </div>
      )}

      <section className="section" style={{ paddingTop: 'clamp(20px,3vh,32px)' }}>
        <div className="stack">
          <CopyLine value={skill.endpoint} label="Skill MCP address" />
          {skill.missing.length > 0 && (
            <div className="alert-box" role="status">
              <b>Missing settings</b>
              <span>The tools of this skill do not work without: {skill.missing.join(', ')}.</span>
            </div>
          )}
        </div>
      </section>

      <SecretsForm skill={skill} onSaved={data.reloadSkills} />

      <section className="section">
        <div className="section-head">
          <h2>Tools</h2>
          <p>Clients see these by name and description. Click a row to try a tool from the panel.</p>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Parameters</th>
                <th>Kind</th>
              </tr>
            </thead>
            <tbody>
              {skill.tools.map((t) => (
                <tr key={t.name} onClick={() => setTool(t)} style={{ cursor: 'pointer' }}>
                  <td className="mono">
                    {/* Keyboard access: the name is a real button, its click bubbles up to the row */}
                    <button type="button" className="row-open">
                      {t.fullName}
                    </button>
                  </td>
                  <td className="wrap">{t.description}</td>
                  <td className="wrap">
                    {Object.entries(t.params)
                      .map(([k, p]) => `${k}${p.required ? '' : '?'}`)
                      .join(', ') || '—'}
                  </td>
                  <td>{t.destructive ? 'destructive' : t.readOnly ? 'read-only' : 'writes'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {skill.instructions && (
        <section className="section">
          <div className="section-head">
            <h2>Server instructions</h2>
            <p>The short operating note given to the client in the MCP initialize response.</p>
          </div>
          <pre className="code soft">{skill.instructions}</pre>
        </section>
      )}

      {tool && <ToolRunner skill={skill} tool={tool} onClose={() => setTool(null)} />}
    </>
  );
}

function SecretsForm({ skill, onSaved }: { skill: SkillInfo; onSaved: () => Promise<void> }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [clear, setClear] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const payload: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) if (v !== '') payload[k] = v;
    for (const [k, on] of Object.entries(clear)) if (on) payload[k] = '';
    if (Object.keys(payload).length === 0) {
      setMsg({ ok: false, text: 'No changes' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.saveSecrets(skill.name, payload);
      setValues({});
      setClear({});
      await onSaved();
      setMsg({ ok: true, text: `Saved: ${r.changed.join(', ')}` });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  if (skill.secrets.length === 0) return null;

  return (
    <section className="section">
      <div className="section-head">
        <h2>Settings</h2>
        <p>Values are encrypted with AES-256-GCM and written to the store; they are never given to clients.</p>
      </div>
      <form onSubmit={submit}>
        <div className="form-grid">
          {skill.secrets.map((s) => {
            const id = `sec-${s.key}`;
            const placeholder = s.set ? (s.secret ? `saved · ${s.preview}` : s.preview ?? '') : s.default ? `default · ${s.default}` : s.required ? 'required' : 'optional';
            return (
              <div className={`field ${s.multiline ? 'wide' : ''}`} key={s.key}>
                <label htmlFor={id}>
                  <span>
                    {s.label}
                    {s.required ? '' : ' (optional)'}
                  </span>
                  <em>{s.key}</em>
                </label>
                {s.multiline ? (
                  <textarea id={id} value={values[s.key] ?? ''} placeholder={placeholder} spellCheck={false} onChange={(e) => setValues({ ...values, [s.key]: e.target.value })} />
                ) : (
                  <input
                    id={id}
                    type={s.secret ? 'password' : 'text'}
                    autoComplete="off"
                    value={values[s.key] ?? ''}
                    placeholder={placeholder}
                    onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}
                  />
                )}
                <div className="inline" style={{ justifyContent: 'space-between' }}>
                  {s.description && <span className="hint">{s.description}</span>}
                  {s.set && (
                    <label className="check">
                      <input type="checkbox" checked={!!clear[s.key]} onChange={(e) => setClear({ ...clear, [s.key]: e.target.checked })} />
                      Clear value
                    </label>
                  )}
                </div>
                {s.set && <span className="hint muted">updated {fmtAgo(s.updatedAt)}</span>}
              </div>
            );
          })}
        </div>
        <div className="form-actions">
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Saving' : 'Save'} <span className="g">↗</span>
          </button>
          {msg && (
            <span className={msg.ok ? 'ok' : 'err'} role="status">
              {msg.text}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

function coerce(p: ParamDef, raw: string | boolean): unknown {
  if (p.type === 'boolean') return raw === true;
  const s = typeof raw === 'string' ? raw : '';
  if (s.trim() === '') return undefined;
  if (p.type === 'integer' || p.type === 'number') {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`${p.description}: a number is expected`);
    return p.type === 'integer' ? Math.trunc(n) : n;
  }
  if (p.type === 'array') return coerceArray(p, s);
  if (p.type === 'object') {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      throw new Error('A JSON object is expected');
    }
  }
  return s;
}

/** Array elements are converted by the server-side type (items): an object array as JSON, the others one value per line */
function coerceArray(p: ParamDef, s: string): unknown[] {
  if (p.items === 'object') {
    let v: unknown;
    try {
      v = JSON.parse(s) as unknown;
    } catch {
      v = null;
    }
    if (!Array.isArray(v) || v.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) throw new Error(`${p.description}: a JSON array of objects is expected, e.g. [{ "key": "value" }]`);
    return v;
  }
  const lines = s.split('\n').map((x) => x.trim()).filter(Boolean);
  if (p.items === 'integer' || p.items === 'number') {
    return lines.map((x) => {
      const n = Number(x);
      if (!Number.isFinite(n)) throw new Error(`${p.description}: a number is expected on every line (${x})`);
      return p.items === 'integer' ? Math.trunc(n) : n;
    });
  }
  if (p.items === 'boolean') {
    return lines.map((x) => {
      if (x === 'true' || x === 'false') return x === 'true';
      throw new Error(`${p.description}: true or false is expected on every line (${x})`);
    });
  }
  return lines;
}

function ToolRunner({ skill, tool, onClose }: { skill: SkillInfo; tool: ToolInfo; onClose: () => void }) {
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = Object.entries(tool.params);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    let input: Record<string, unknown>;
    try {
      input = {};
      for (const [k, p] of params) {
        const v = coerce(p, form[k] ?? (p.type === 'boolean' ? false : ''));
        if (v === undefined) {
          if (p.required) throw new Error(`${k} is required`);
          continue;
        }
        input[k] = v;
      }
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      setResult(await api.runTool(skill.name, tool.name, input));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer title={tool.fullName} kicker={`${skill.title} · ${tool.destructive ? 'destructive' : tool.readOnly ? 'read-only' : 'writes'}`} onClose={onClose}>
      <p>{tool.description}</p>
      <form onSubmit={run} className="stack">
        {params.length === 0 && <span className="hint muted">Takes no parameters.</span>}
        {params.map(([k, p]) => {
          const id = `p-${k}`;
          const label = (
            <label htmlFor={id}>
              <span>
                {k}
                {p.required ? '' : ' (optional)'}
              </span>
              <em>{p.type === 'array' && p.items ? `${p.items}[]` : p.type}</em>
            </label>
          );
          if (p.type === 'boolean') {
            return (
              <div className="field" key={k}>
                <label className="check">
                  <input id={id} type="checkbox" checked={form[k] === true} onChange={(e) => setForm({ ...form, [k]: e.target.checked })} />
                  {k} — {p.description}
                </label>
              </div>
            );
          }
          if (p.enum) {
            return (
              <div className="field" key={k}>
                {label}
                <select id={id} value={(form[k] as string) ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                  <option value="">—</option>
                  {p.enum.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
                <span className="hint">{p.description}</span>
              </div>
            );
          }
          const multi = p.type === 'array' || p.type === 'object' || p.description.length > 80;
          return (
            <div className="field" key={k}>
              {label}
              {multi ? (
                <textarea id={id} value={(form[k] as string) ?? ''} spellCheck={false} placeholder={p.type === 'array' ? (p.items === 'object' ? '[{ "key": "value" }]' : 'one value per line') : p.type === 'object' ? '{ "key": "value" }' : ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
              ) : (
                <input id={id} type={p.type === 'integer' || p.type === 'number' ? 'number' : 'text'} step={p.type === 'number' ? 'any' : undefined} value={(form[k] as string) ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
              )}
              <span className="hint">{p.description}</span>
            </div>
          );
        })}
        <div className="form-actions">
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Running' : 'Run'} <span className="g">↘</span>
          </button>
          {error && (
            <span className="err" role="alert">
              {error}
            </span>
          )}
        </div>
      </form>
      {result && (
        <div className="stack">
          <div className="inline">
            <span className={`tag ${result.ok ? '' : 'alert'}`}>{result.ok ? 'OK' : result.timedOut ? 'Timed out' : `Error · exit ${result.exitCode ?? '?'}`}</span>
            <span className="tag quiet">{result.ms} ms</span>
            {result.truncated && <span className="tag quiet">truncated</span>}
          </div>
          {result.argv && (
            <pre className="code soft">
              <span className="c">{skill.kind === 'script' ? '$ python3 ' : '→ '}</span>
              {result.argv.join(' ')}
            </pre>
          )}
          {result.error && <pre className="code soft">{result.error}</pre>}
          {result.stdout && <pre className="code soft">{result.stdout}</pre>}
          {result.stderr && (
            <pre className="code soft">
              <span className="k">stderr</span>
              {'\n'}
              {result.stderr}
            </pre>
          )}
        </div>
      )}
    </Drawer>
  );
}
