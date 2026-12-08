import { useState } from 'react';
import { api } from '../api';

export interface IntelData {
  eval?: { cases: number; auto: number; panel: Array<{ id: string; question: string; keys: string[] }>; last: { at: string; valid: number; recall5: number; inContext: number; mrr: number; misses: Array<{ question: string; expected: string; got: string[] }> } | null; trend: Array<{ at: string; recall5: number; inContext: number; mrr: number }> };
  areas?: { count: number; summarized: number };
  verify?: { verified: number; disputed: number; unverified: number; recent: Array<{ key: string; status: string; confidence: number; reason: string; at: string }> };
  history?: { superseded: number; typed: number };
  hints?: { ready: number; total: number };
  passive?: { total: number; compacted: number; waiting: number };
  reflection?: { latest: { at: string; digest: string; insights: string[] } | null; insights: Array<{ key: string; text: string; updatedAt: string }> };
  repair?: { at: string; ok: boolean; reason: string; changed: boolean; note: string; revisitAt?: string | null } | null;
  bench?: { running: boolean; result: { at: string; routine: string | null; heavy: string | null; reason: string; rows: Array<{ model: string; tier: string; correct: number; valid: number; tasks: number; avgMs: number; costPerTask: number | null; monthly: number | null; errors: string[] }> } | null };
}

const STATUS: Record<string, string> = { verified: 'Verified', conflict: 'Conflict', uncertain: 'Uncertain' };
const day = (iso: string) => new Date(iso).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** The "found in the top 5" rate of the latest measurements: plain bars instead of a line chart */
function Trend({ points }: { points: Array<{ at: string; recall5: number }> }) {
  if (points.length < 2) return null;
  const w = 8, gap = 4, h = 36;
  return (
    <svg className="intel-trend" width={points.length * (w + gap)} height={h} role="img" aria-label={`Found-in-top-5 rate over the last ${points.length} measurements`}>
      {points.map((p, i) => <rect key={p.at} x={i * (w + gap)} y={h - Math.max(2, (p.recall5 / 100) * h)} width={w} height={Math.max(2, (p.recall5 / 100) * h)} rx={2}><title>{`${day(p.at)}: ${p.recall5}%`}</title></rect>)}
    </svg>
  );
}

export function Intelligence({ data, onChanged, disabled }: { data: IntelData; onChanged: () => Promise<void>; disabled: boolean }) {
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [question, setQuestion] = useState('');
  const [keys, setKeys] = useState('');
  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setProblem('');
    try { await fn(); await onChanged(); } catch (e) { setProblem((e as Error).message); } finally { setBusy(''); }
  };
  const ev = data.eval;
  const last = ev?.last;
  const prev = ev && ev.trend.length >= 2 ? ev.trend[ev.trend.length - 2] : null;
  const delta = last && prev ? Math.round((last.recall5 - prev.recall5) * 10) / 10 : null;

  return (
    <div className="memory-ai-history intel">
      <h3>Intelligence</h3>
      {problem && <div className="alert-box" role="alert">{problem}</div>}
      {busy && <p role="status">{busy}…</p>}

      <section className="intel-block" aria-labelledby="intel-bench">
        <h4 id="intel-bench">Model selection</h4>
        <p className="muted">The OpenCode Go models are benchmarked with three tasks that resemble the brain's own jobs: replacing old information with new, a theme summary, a live verification verdict. The best fit for routine and heavy jobs is chosen by accuracy, speed and cost and written to the settings. Models that retain data or use it for training are not tried.</p>
        {data.bench?.result && (
          <>
            <p><strong>Selected:</strong> routine <b>{data.bench.result.routine ?? '—'}</b>{data.bench.result.heavy ? <> · heavy jobs <b>{data.bench.result.heavy}</b></> : ' · the same model for heavy jobs'} <span className="hint muted">({day(data.bench.result.at)})</span></p>
            <details><summary>Results of {data.bench.result.rows.length} models</summary>
              <ul className="intel-list">{data.bench.result.rows.map((r) => <li key={r.model}><b>{r.model} <span className="muted">· {r.tier}</span></b><small>{r.correct}/{r.tasks} correct · {(r.avgMs / 1000).toFixed(1)} s{r.costPerTask !== null ? ` · ~$${r.costPerTask.toFixed(4)} per task` : ''}{r.monthly ? ` · monthly limit $${r.monthly}` : ''}{r.errors.length ? ` · ${r.errors.join('; ')}` : ''}</small></li>)}</ul>
            </details>
          </>
        )}
        <p className="hint muted">Automatic repair is on: if the selected model disappears from the provider's list or fails to respond four times in a row, the models are benchmarked again by themselves and a working model is written; a tier that works does not change.</p>
        {data.repair && <p><strong>Last automatic repair</strong> <span className="hint muted">({day(data.repair.at)})</span>: {data.repair.note}. <span className="muted">Reason: {data.repair.reason}.</span>{data.repair.revisitAt ? <span className="muted"> Will be benchmarked again with the usual rules on {day(data.repair.revisitAt)}.</span> : null}</p>}
        <div className="memory-ai-actions"><button type="button" className="btn-alt" disabled={disabled || !!busy || !!data.bench?.running} onClick={() => void act('Starting the model benchmark', () => api.memoryBench())}>{data.bench?.running ? 'Benchmarking models… (a few minutes)' : 'Benchmark the models and pick the best'}</button></div>
      </section>

      <section className="intel-block" aria-labelledby="intel-eval">
        <h4 id="intel-eval">Measurement</h4>
        <p className="muted">Whether the brain is really getting smarter: a question set is put to memory search, and the measurement checks whether the right entry comes back in the top 5 and in the context. No model call; runs by itself once a day.</p>
        {last ? (
          <div className="intel-metrics">
            <div><strong>{last.recall5}%</strong><span>found in the top 5{delta !== null && delta !== 0 ? ` (${delta > 0 ? '+' : ''}${delta})` : ''}</span></div>
            <div><strong>{last.inContext}%</strong><span>makes it into the context</span></div>
            <div><strong>{last.mrr}</strong><span>MRR</span></div>
            <div><strong>{last.valid}</strong><span>questions ({ev?.auto ?? 0} automatic, {ev?.panel.length ?? 0} manual)</span></div>
            <Trend points={ev?.trend ?? []} />
          </div>
        ) : <p>{ev?.cases ? `${ev.cases} questions ready; waiting for the first measurement.` : 'No questions yet. The brain will generate questions from the entries by itself; you can also add your own below.'}</p>}
        {last && <p className="hint muted">Last measured {day(last.at)}</p>}
        {data.passive && data.passive.total > 0 && <p className="hint muted">Retired entries: {data.passive.total} (history of systems no longer in use; {data.passive.compacted} reduced to a short history{data.passive.waiting ? `, ${data.passive.waiting} waiting` : ''}). They are found by search but rank behind current information and come marked "RETIRED"; they stay out of the instructions sent to every session.</p>}
        {data.hints && data.hints.total > 0 && <p className="hint muted">Search hints: on {data.hints.ready}/{data.hints.total} entries. For every entry the brain writes "how would someone ask for this" phrases (synonyms, everyday language); that is how a "GPU" entry is found when someone asks about a "graphics card". No model is called at search time.</p>}
        <div className="memory-ai-actions"><button type="button" className="btn-alt" disabled={disabled || !!busy || !ev?.cases} onClick={() => void act('Measuring', () => api.memoryEvalRun())}>Measure now</button></div>
        {last && last.misses.length > 0 && (
          <details><summary>{last.misses.length} questions missed or ranked too low</summary>
            <ul className="intel-list">{last.misses.map((m) => <li key={m.question}><b>{m.question}</b><small>expected: {m.expected} · got: {m.got.join(', ') || '—'}</small></li>)}</ul>
          </details>
        )}
        <form className="intel-add" onSubmit={(e) => { e.preventDefault(); void act('Adding the question', async () => { await api.memoryEvalAdd(question.trim(), keys.split(',').map((k) => k.trim()).filter(Boolean)); setQuestion(''); setKeys(''); }); }}>
          <label>Your own question<input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. what is the IP of myserver?" minLength={5} maxLength={300} required /></label>
          <label>Entry keys of the right answer<input value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="e.g. server-ip, myserver-hosting" required /></label>
          <button type="submit" className="btn-alt" disabled={disabled || !!busy}>Add question</button>
        </form>
        {ev && ev.panel.length > 0 && (
          <details><summary>{ev.panel.length} questions added by hand</summary>
            <ul className="intel-list">{ev.panel.map((c) => <li key={c.id}><b>{c.question}</b><small>{c.keys.join(', ')}</small><button type="button" className="btn-link" disabled={!!busy} onClick={() => void act('Deleting', () => api.memoryEvalRemove(c.id))}>Delete</button></li>)}</ul>
          </details>
        )}
      </section>

      <section className="intel-block" aria-labelledby="intel-layers">
        <h4 id="intel-layers">Layers and relations</h4>
        <p>{data.areas?.count ?? 0} areas ({data.areas?.summarized ?? 0} summarized) · typed relations on {data.history?.typed ?? 0} entries (depends on, part of, cause of) · {data.history?.superseded ?? 0} history entries</p>
        <p className="muted">Themes are tight clusters of at most 16 entries; areas are the big picture above the themes. An entry replaced by newer information is not deleted; it is kept as "valid until this date" and comes back for "what was it before" questions.</p>
      </section>

      <section className="intel-block" aria-labelledby="intel-verify">
        <h4 id="intel-verify">Live verification</h4>
        <p>{data.verify?.verified ?? 0} verified · {data.verify?.disputed ?? 0} conflicts · {data.verify?.unverified ?? 0} uncertain</p>
        <p className="muted">Entries that mention a domain or IP are checked against public DNS and the HTTPS response (read-only checks); this repeats every 14 days. A conflicting entry is not changed; it comes with a warning in the context.</p>
        {data.verify && data.verify.recent.length > 0 && (
          <ul className="intel-list">{data.verify.recent.map((v) => <li key={`${v.key}-${v.at}`}><b><span className={`intel-status ${v.status}`}>{STATUS[v.status] ?? v.status}</span> {v.key}</b><small>{v.reason} · {day(v.at)}</small></li>)}</ul>
        )}
      </section>

      <section className="intel-block" aria-labelledby="intel-reflect">
        <h4 id="intel-reflect">Weekly reflection</h4>
        {data.reflection?.latest ? (
          <>
            <p className="hint muted">{day(data.reflection.latest.at)}</p>
            <p>{data.reflection.latest.digest}</p>
          </>
        ) : <p className="muted">Once a week, a "what changed this week" summary and evidence-backed insights are derived from the changes of the last 7 days.</p>}
        {data.reflection && data.reflection.insights.length > 0 && (
          <ul className="intel-list">{data.reflection.insights.map((i) => <li key={i.key}><b>{i.text}</b><small>{i.key}</small></li>)}</ul>
        )}
        <div className="memory-ai-actions"><button type="button" className="btn-alt" disabled={disabled || !!busy} onClick={() => void act('Writing the reflection (may take half a minute)', () => api.memoryReflect())}>Reflect now</button></div>
      </section>
    </div>
  );
}
