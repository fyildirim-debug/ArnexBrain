import { useEffect, useState } from 'react';
import { req } from '../api';

/** The Codex CLI session on the server (ChatGPT account) and the last known usage windows (no token) */
export interface ChatGptView {
  status: { installed: boolean; loggedIn: boolean; method: 'chatgpt' | 'api_key' | 'other' | null; email?: string; plan?: string; detail: string; checkedAt: string } | null;
  usage: { windows: Array<{ name: string; percent: number; resetsAt: string | null }>; over: string | null; at: string | null };
}

interface ChatGptModel { id: string; name: string; description: string; effort: string | null }

interface ChatGptSettings { chatgptModel: string; chatgptHeavyModel: string; maxCallsPerHour: number; maxCallsPerDay: number; targetUsage: number }

/**
 * ChatGPT provider: the brain's model calls go through the Codex CLI on the server, with the ChatGPT
 * subscription. The session is the same one as on the Images page: login and logout happen there.
 */
export function ChatGptPanel(props: { view: ChatGptView | null | undefined; draft: ChatGptSettings; active: boolean; onChange: (v: Partial<ChatGptSettings>) => void }) {
  const { view, draft, onChange } = props;
  const st = view?.status;
  const [models, setModels] = useState<ChatGptModel[] | null>(null);
  const [modelError, setModelError] = useState('');
  const [loading, setLoading] = useState(false);
  const loadModels = (fresh = false) => {
    setLoading(true); setModelError('');
    void req<{ models: ChatGptModel[] }>(`/api/memory/ai/chatgpt/models${fresh ? '?refresh=1' : ''}`)
      .then((r) => setModels(r.models))
      .catch((e: Error) => setModelError(e.message))
      .finally(() => setLoading(false));
  };
  // The list is the catalog Codex returns for the account; when logged in it loads by itself as the card opens
  const loggedIn = !!st?.loggedIn;
  useEffect(() => { if (loggedIn && models === null && !loading && !modelError) loadModels(); }, [loggedIn]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Model picker: a dropdown once the list has arrived (a saved name missing from the list stays as an option), otherwise typed by hand */
  const picker = (value: string, emptyLabel: string, set: (v: string) => void) => {
    if (!models?.length) return <input value={value} maxLength={150} placeholder={`empty: ${emptyLabel}`} onChange={e => set(e.target.value)} />;
    const known = models.some(m => m.id === value);
    return <select value={value} onChange={e => set(e.target.value)}>
      <option value="">{emptyLabel}</option>
      {!known && value && <option value={value}>{value} (not in the list)</option>}
      {models.map(m => <option key={m.id} value={m.id}>{m.name}{m.description ? ` — ${m.description}` : ''}</option>)}
    </select>;
  };
  const state = view === undefined ? 'reading status…'
    : !st ? 'status could not be read'
    : !st.installed ? st.detail
    : !st.loggedIn ? 'not logged in'
    : st.method !== 'chatgpt' ? 'Codex is logged in with another method (a ChatGPT account is required)'
    : `logged in${st.email ? ` · ${st.email}` : ''}${st.plan ? ` · ${st.plan}` : ''}`;
  return <div className="memory-ai-automation" aria-label="ChatGPT provider">
    <p><strong>ChatGPT subscription (Codex CLI)</strong> — {state}{props.active ? ' · the brain is running on ChatGPT right now' : ''}</p>
    <p><small>All of the brain's model calls go through the Codex CLI on the server with your ChatGPT subscription; there is no separate API cost. The session is the same one as on the <a href="/images">Images</a> page: login and logout happen there. The usage limit is shared: the brain, image generation and your own Codex use spend the same windows (5 hours, week). Memory entries are sent to OpenAI in a model call. Codex is locked down on every call: shell, browser, plugins, image and web search are off, the file system is read-only, and the server's secrets are not passed to the process.</small></p>
    {st?.installed && !st.loggedIn && <div className="alert-box" role="alert"><b>Login required</b><span>Before selecting the ChatGPT provider, log in with your ChatGPT account on the <a href="/images">Images</a> page.</span></div>}
    {view?.usage.windows.length ? <div className="memory-ai-quota">{view.usage.windows.map(w => <div key={w.name} className={w.percent >= draft.targetUsage ? 'blocked' : ''}><span>{w.name}</span><meter min={0} max={100} low={draft.targetUsage * 0.7} high={draft.targetUsage} optimum={0} value={w.percent} /><span>{Math.round(w.percent)}%{w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString('en-US')}` : ''}</span></div>)}</div>
      : <p><small>The usage windows have not been measured yet; they show up after the first model call or image generation.</small></p>}
    {view?.usage.windows.length && view.usage.at ? <p><small>Last measured: {new Date(view.usage.at).toLocaleString('en-US')} (refreshed on every model call and image generation).</small></p> : null}
    {view?.usage.over && <p role="status"><strong>The background is waiting:</strong> {view.usage.over}. Client questions are not affected.</p>}
    {modelError && <p role="status">Could not fetch the model list: {modelError}. You can type the model name.</p>}
    {loggedIn && <div className="memory-ai-actions"><button type="button" className="btn-alt" disabled={loading} onClick={() => loadModels(true)}>{loading ? 'Reading models…' : models?.length ? `Refresh model list (${models.length})` : 'Fetch models'}</button></div>}
    <div className="memory-ai-grid">
      <label>ChatGPT model (routine jobs){picker(draft.chatgptModel, 'Codex default', v => onChange({ chatgptModel: v }))}<small>Jobs that run often; pick a fast, cheap model.</small></label>
      <label>ChatGPT model (heavy jobs){picker(draft.chatgptHeavyModel, 'same as the routine model', v => onChange({ chatgptHeavyModel: v }))}<small>Themes, areas, reflection, verification and bridges.</small></label>
      <label>Calls per hour limit<input type="number" min="1" max="600" required value={draft.maxCallsPerHour} onChange={e => onChange({ maxCallsPerHour: Number(e.target.value) })} /><small>On ChatGPT the pace is fixed at this limit. Start low to protect the subscription pool.</small></label>
      <label>Calls per day limit<input type="number" min="1" max="20000" required value={draft.maxCallsPerDay} onChange={e => onChange({ maxCallsPerDay: Number(e.target.value) })} /></label>
      <label>Usage at which the background stops (%)<input type="number" min="10" max="95" required value={draft.targetUsage} onChange={e => onChange({ targetUsage: Number(e.target.value) })} /><small>Once the 5-hour or weekly window reaches this level the background jobs wait; the rest is left for image generation and your own use.</small></label>
    </div>
    <p><small>On ChatGPT the routine and heavy models come from the same vendor, so destructive proposals (delete, merge, an update that changes the text) are not applied automatically; they go to the review queue and wait for your approval.</small></p>
  </div>;
}
