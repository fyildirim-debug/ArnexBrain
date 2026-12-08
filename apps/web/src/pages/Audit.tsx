import { useEffect, useState } from 'react';
import { api, fmtDate, type AuditEntry } from '../api';
import type { AppData } from '../App';
import { Drawer, PageHead } from '../components';

export function Audit({ data }: { data: AppData }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [open, setOpen] = useState<AuditEntry | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => api.audit(100).then((r) => setEntries(r.entries)).catch((err: Error) => setError(err.message));
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);

  const titleOf = (name: string) => data.skills.find((s) => s.name === name)?.title ?? name;
  const failed = entries?.filter((e) => !e.ok).length ?? 0;

  return (
    <>
      <PageHead
        title={
          <>
            Audit log<b>.</b>
          </>
        }
        meta="Every tool call made through the connector: who, what, how long it took and the result. Refreshes every 30 seconds."
        sub={entries ? `last ${entries.length} calls · ${failed} failed` : undefined}
      />
      {error && (
        <div className="alert-box" role="alert">
          <b>Error</b>
          <span>{error}</span>
        </div>
      )}
      {entries && entries.length === 0 && (
        <div className="empty">
          <h3>No calls yet.</h3>
          <p>Calls show up here when a client calls a tool or when you try a tool from the panel.</p>
        </div>
      )}
      {entries && entries.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Tool</th>
                <th>Client</th>
                <th>Status</th>
                <th className="num">Duration</th>
                <th>Arguments</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => (
                <tr key={e.id ?? i} onClick={() => setOpen(e)} style={{ cursor: 'pointer' }}>
                  <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(e.ts)}</td>
                  <td className="mono">
                    {/* Keyboard access: the tool name is a real button, its click bubbles up to the row */}
                    <button type="button" className="row-open">
                      {e.skill}_{e.tool}
                    </button>
                  </td>
                  <td>
                    {e.clientId === 'panel' ? 'panel' : e.clientId.slice(0, 8)}
                    <div className="muted" style={{ fontSize: 10 }}>
                      {e.userId}
                    </div>
                  </td>
                  <td className={e.ok ? 'ok' : 'bad'}>{e.ok ? 'ok' : 'error'}</td>
                  <td className="num">{e.ms} ms</td>
                  <td className="wrap muted" style={{ maxWidth: '36ch', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {e.argsPreview}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && (
        <Drawer title={`${titleOf(open.skill)} · ${open.tool}`} kicker={`${fmtDate(open.ts)} · ${open.ok ? 'ok' : 'error'} · ${open.ms} ms`} onClose={() => setOpen(null)}>
          <p>
            {open.clientId === 'panel' ? 'From the panel' : `Client ${open.clientId}`} · {open.userId || '—'}
          </p>
          <span className="label">Arguments</span>
          <pre className="code soft">{pretty(open.argsPreview)}</pre>
          <span className="label">Result (first 1500 characters)</span>
          <pre className="code soft">{open.resultPreview || '(empty)'}</pre>
        </Drawer>
      )}
    </>
  );
}

function pretty(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}
