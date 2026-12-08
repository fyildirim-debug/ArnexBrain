import { useCallback, useEffect, useState } from 'react';
import { req } from '../api';

interface Issue { level: 'blocking' | 'warn' | 'info'; code: string; detail: string }
interface Migration {
  state: 'planned' | 'blocked' | 'applying' | 'applied' | 'stale';
  firstCleanAt?: string | null;
  at?: string;
  appliedAt?: string;
  phase?: string;
  reportHash?: string;
  issues?: Issue[];
  issueCounts?: Record<'blocking' | 'warn' | 'info', number>;
  counts?: { plan?: Record<string, number>; new?: Record<string, number>; sources?: Record<string, number> };
  verify?: { equal: boolean; missing: number; mismatched?: number; collided?: number };
  staleWhy?: string;
}
interface Integrity { at: string; facts: number; versions: number; headMismatch: number; writers: number; chainBroken: number; edgeDiff: number; aliasDiff: number; orphanVersions: number; deadJobs: number; purged: number }
interface DeadJob { id: string; kind: string; key: string; attempts: number; lastError: string; updatedAt: string }
interface DeadIngest { id: string; actor: string; occurredAt: string; attempts: number; lastError: string; size: number; updatedAt: string }
interface DryRun { state: 'planned' | 'blocked'; persisted?: 'state' | 'check' | 'none'; counts?: { new?: Record<string, number> } }
interface Status {
  env: 'on' | 'off';
  installed: boolean;
  active?: boolean;
  mode?: 'v3' | 'legacy';
  hold?: boolean;
  writerId?: string;
  legacyMerge?: boolean;
  schema?: { ok: boolean; error: string | null; drift: Array<{ table: string; column: string; kind: string; blocking: boolean }> } | null;
  migration?: Migration | null;
  integrity?: Integrity | null;
  lock?: { owner: string | null; leaseUntil: string | null; held: boolean } | null;
  jobsDead?: DeadJob[];
  ingestDead?: DeadIngest[];
}

const STATE: Record<Migration['state'], string> = {
  planned: 'Dry run is clean; waiting to be applied',
  blocked: 'A blocking issue exists or verification failed; not counted as applied',
  applying: 'Applying',
  applied: 'Applied',
  stale: 'Data was written on the legacy path; what is missing will be imported (by itself while v3 is on)',
};
const PHASE: Record<string, string> = { versions: 'versions', aliases: 'aliases', edges: 'edges', summaries: 'summaries', 'summary-edges': 'summary edges', episodes: 'evidence', heads: 'heads' };
const LEVEL: Record<Issue['level'], string> = { blocking: 'Blocking', warn: 'Warning', info: 'Info' };
const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('en-US') : '—');

/** Settings → Storage: v3 status, migration (dry run / apply / hold), mode switch, integrity, dead jobs */
export function StoragePanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [ack, setAck] = useState<string[]>([]);
  const refresh = useCallback(async () => { setStatus(await req<Status>('/api/admin/storage')); }, []);
  useEffect(() => {
    void refresh().catch((e: Error) => setError(e.message));
    const timer = setInterval(() => { void refresh().catch(() => {}); }, 15000);
    return () => clearInterval(timer);
  }, [refresh]);
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(''); setMessage('');
    try { await fn(); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const m = status?.migration ?? null;
  const blocking = [...new Set((m?.issues ?? []).filter((i) => i.level === 'blocking').map((i) => i.code))];
  const integ = status?.integrity ?? null;
  const applying = m?.state === 'applying';
  const deadCount = (status?.jobsDead?.length ?? 0) + (status?.ingestDead?.length ?? 0);

  return <section className="memory-ai" aria-labelledby="storage-title">
    <div className="memory-ai-heading"><div><h2 id="storage-title">Storage</h2></div><span>{!status ? '…' : status.env === 'off' ? 'v3 off (environment)' : !status.installed ? 'v3 not installed' : status.active ? `v3 active${status.legacyMerge ? ' · legacy blobs are read too' : ''}` : `v3 off (${status.mode === 'legacy' ? 'from the panel' : 'schema not ready'})`}</span></div>
    <p>Storage v3 keeps every change to memory together with its evidence: unlimited version history, trash and restore, old keys, typed links, versioned theme/area summaries, brain jobs and the model call ledger live in separate tables. No old data is deleted or changed; the migration only adds rows and can be run again. In an emergency you can return to the legacy path with <code>ARNEX_STORAGE_V3=off</code> on the server or from below.</p>
    {error && <div className="alert-box" role="alert">{error}</div>}
    {message && <p role="status">{message}</p>}
    {busy && <p role="status">{busy}…</p>}
    {status?.env === 'off' && <p>The server runs with <code>ARNEX_STORAGE_V3=off</code>: the new tables are not touched and the legacy path stays in use.</p>}
    {status?.schema && !status.schema.ok && <div className="alert-box" role="alert">Schema setup failed: {status.schema.error ?? status.schema.drift.filter((d) => d.blocking).map((d) => `${d.table}.${d.column} (${d.kind})`).join(', ')}. Add tables/columns/indexes.write to the API key or run <code>pnpm setup:appwrite</code>.</div>}

    {status?.installed && <>
      <div className="intel-block">
        <h4>Migration</h4>
        {!m ? <p>No dry run yet.</p> : <>
          <p><strong>{STATE[m.state]}</strong>{m.state === 'applying' && m.phase ? ` (phase: ${PHASE[m.phase] ?? m.phase})` : ''}{m.state === 'applied' ? ` · ${when(m.appliedAt)}${m.verify ? ` · verification: ${m.verify.equal ? 'hashes equal' : 'DIFFERENT'}, missing ${m.verify.missing}` : ''}` : ''}{m.state === 'blocked' && m.verify ? ` · verification: missing ${m.verify.missing}, mismatched ${m.verify.mismatched ?? 0}` : ''}{m.state === 'stale' && m.staleWhy ? ` (${m.staleWhy})` : ''}{m.state === 'planned' ? ` · first clean dry run ${when(m.firstCleanAt)}` : ''}</p>
          {m.state === 'blocked' && m.verify && <p className="hint muted">Verification failed, so the migration does not count as applied; the legacy blobs are still read together with the tables and no data was lost. The integrity job can repair heads and links; then refresh the dry run and the gate applies again (only missing rows are added).</p>}
          {m.counts?.new && <div className="intel-metrics">{Object.entries(m.counts.new).map(([k, v]) => <div key={k}><strong>+{v}</strong><span>{PHASE[k] ?? k}</span></div>)}{m.counts.plan?.heads !== undefined && <div><strong>{m.counts.plan.heads}</strong><span>heads to link</span></div>}</div>}
          {m.state === 'planned' && <p className="hint muted">Applied automatically when the dry run was clean on the previous boot or has been clean for 12 hours, the backup of this boot succeeded and there is no hold. A restart is enough.</p>}
          {!!m.issues?.length && <details><summary>{m.issueCounts ? `${m.issueCounts.blocking} blocking · ${m.issueCounts.warn} warnings · ${m.issueCounts.info} info` : `${m.issues.length} notes`}</summary>
            <ul className="intel-list">{m.issues.map((i, n) => <li key={`${i.code}-${n}`}><b>{LEVEL[i.level]}: {i.code}</b><small>{i.detail}</small></li>)}</ul>
          </details>}
          {blocking.length > 0 && m.state === 'blocked' && <fieldset className="memory-ai-fields">{blocking.map((code) => <label key={code} className="memory-ai-check"><input type="checkbox" checked={ack.includes(code)} onChange={(e) => setAck((a) => e.target.checked ? [...a, code] : a.filter((x) => x !== code))} /> Knowingly skip the {code} issue (clashing rows are skipped, not overwritten)</label>)}</fieldset>}
        </>}
        <div className="memory-ai-actions">
          <button type="button" className="btn-alt" disabled={!!busy || !status.active || applying} title={applying ? 'No dry run while the migration is being applied' : undefined} onClick={() => void run('Running the dry run', async () => { const r = await req<DryRun>('/api/admin/storage/dry-run', { method: 'POST' }); const fresh = Object.values(r.counts?.new ?? {}).reduce((a, b) => a + b, 0); setMessage(r.persisted === 'check' ? `Check run: ${fresh} missing rows. The migration is already applied; the state did not change.` : 'Dry run refreshed (nothing was written; report only).'); })}>Refresh dry run</button>
          <button type="button" className="btn" disabled={!!busy || !status.active || !m?.reportHash || m.state === 'applied' || m.state === 'applying' || (m.state === 'blocked' && blocking.some((c) => !ack.includes(c)))} onClick={() => { if (window.confirm('The migration will be applied now. Only new rows are added; old data does not change. Continue?')) void run('Starting the migration', async () => { await req('/api/admin/storage/migrate', { method: 'POST', body: JSON.stringify({ reportHash: m?.reportHash, acknowledge: ack }) }); setMessage('The migration started in the background; the status updates here.'); }); }}>Apply migration now</button>
          <label className="memory-ai-check"><input type="checkbox" checked={!!status.hold} disabled={!!busy || !status.active} onChange={(e) => void run('Saving', async () => { await req('/api/admin/storage/hold', { method: 'POST', body: JSON.stringify({ hold: e.target.checked }) }); })} /> Hold automatic apply</label>
        </div>
      </div>

      <div className="intel-block">
        <h4>Integrity</h4>
        {integ ? <>
          <div className="intel-metrics">
            <div><strong>{integ.facts}</strong><span>facts</span></div>
            <div><strong>{integ.versions}</strong><span>versions</span></div>
            <div><strong>{integ.headMismatch}</strong><span>head mismatches</span></div>
            <div><strong>{integ.chainBroken}</strong><span>broken chains ({integ.writers} writers)</span></div>
            <div><strong>{integ.edgeDiff}</strong><span>edge diff</span></div>
            <div><strong>{integ.aliasDiff}</strong><span>alias diff</span></div>
            <div><strong>{integ.orphanVersions}</strong><span>orphan versions</span></div>
            <div><strong>{integ.deadJobs}</strong><span>dead jobs</span></div>
          </div>
          <p className="hint muted">Last check {when(integ.at)}. Runs by itself every day after the backup; differences (heads, edges, aliases) are fixed.</p>
        </> : <p>No check yet; it runs once the migration is applied and every day after the backup.</p>}
        <div className="memory-ai-actions"><button type="button" className="btn-alt" disabled={!!busy || !status.active} onClick={() => void run('Checking', async () => { await req('/api/admin/storage/integrity', { method: 'POST' }); setMessage('Integrity checked.'); })}>Check now</button></div>
      </div>

      <div className="intel-block">
        <h4>Dead jobs</h4>
        <p className="muted">If the brain cannot process an item (entry, theme, bridge …) in 5 attempts, the job stops and shows up here; no data is deleted. "Retry" puts the job back in the queue. Pending <code>memory_process</code> entries are here too: one stops after 5 content errors, when it is not processed within 7 days, or when its body cannot be processed (cannot be opened, longer than 12,000 characters); a single broken entry does not block the queue. "Retry" queues the same text as a new entry, "Discard" closes the entry without processing it (the evidence is not deleted).</p>
        {deadCount ? <ul className="intel-list">
          {status.jobsDead?.map((j) => <li key={j.id}><b>{j.key}</b><small>{j.attempts} attempts · {when(j.updatedAt)} · {j.lastError || '—'}</small><button type="button" className="btn-link" disabled={!!busy} onClick={() => void run('Queueing', async () => { await req(`/api/admin/storage/jobs/${encodeURIComponent(j.id)}/retry`, { method: 'POST' }); })}>Retry</button></li>)}
          {status.ingestDead?.map((i) => <li key={i.id}><b>memory_process · {i.actor || '—'}</b><small>{when(i.occurredAt)} · {Math.max(1, Math.round(i.size / 1024))} KB · {i.attempts} attempts · {i.lastError || '—'}</small><span className="memory-ai-actions"><button type="button" className="btn-link" disabled={!!busy} onClick={() => void run('Queueing', async () => { await req(`/api/admin/storage/ingest/${encodeURIComponent(i.id)}/retry`, { method: 'POST' }); setMessage('The entry is back in the queue.'); })}>Retry</button><button type="button" className="btn-link" disabled={!!busy} onClick={() => { if (window.confirm('This memory_process entry will be closed without being processed (the evidence row is not deleted). Are you sure?')) void run('Discarding', async () => { await req(`/api/admin/storage/ingest/${encodeURIComponent(i.id)}/discard`, { method: 'POST' }); setMessage('Entry discarded.'); }); }}>Discard</button></span></li>)}
        </ul> : <p>No dead jobs.</p>}
      </div>

      <div className="intel-block">
        <h4>Mode</h4>
        <p className="muted">{status.mode === 'legacy' ? 'The legacy path is active: changes are written to the legacy blobs. On return to v3, what was written on the legacy path (trash, history, themes, journal, brain events) is imported without waiting for the gate; only new records are added.' : 'v3 is active. Returning to the legacy path is for emergencies only: the tables are not deleted, and on return to v3 what is missing is imported (the server checks the legacy blobs at every boot and in the daily job; what was written during the fallback or under ARNEX_STORAGE_V3=off comes along too). You cannot return to the legacy path while the migration is being applied.'}{status.lock?.owner ? ` Brain lock: ${status.lock.owner}${status.lock.held ? ' (this process)' : ''}.` : ''}</p>
        <div className="memory-ai-actions">
          {status.mode === 'legacy'
            ? <button type="button" className="btn-alt" disabled={!!busy} onClick={() => void run('Turning v3 on', async () => { await req('/api/admin/storage/mode', { method: 'POST', body: JSON.stringify({ mode: 'v3' }) }); setMessage('v3 is active again.'); })}>Return to v3</button>
            : <button type="button" className="btn-alt" disabled={!!busy || !status.active || applying} title={applying ? 'Cannot return to the legacy path while the migration is being applied' : undefined} onClick={() => { if (window.confirm('This returns to the legacy write paths (emergency). The tables are kept. Are you sure?')) void run('Returning to the legacy path', async () => { await req('/api/admin/storage/mode', { method: 'POST', body: JSON.stringify({ mode: 'legacy' }) }); setMessage('The legacy path is active.'); }); }}>Return to the legacy path</button>}
        </div>
      </div>
    </>}
  </section>;
}
