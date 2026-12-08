import { useEffect, useState } from 'react';
import { api, fmtAgo, fmtDate, type Connection } from '../api';
import type { AppData } from '../App';
import { ConfirmButton, PageHead } from '../components';

export function Connections({ data }: { data: AppData }) {
  const [conns, setConns] = useState<Connection[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});

  const load = () => api.connections().then((r) => setConns(r.connections)).catch((err: Error) => setError(err.message));
  useEffect(() => {
    load();
  }, []);

  const revoke = async (id: string) => {
    setBusy(id);
    try {
      await api.revokeConnection(id);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const grant = async (id: string, skill: string) => {
    setBusy(id);
    try {
      await api.addConnectionSkills(id, [skill]);
      setPick((p) => ({ ...p, [id]: '' }));
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const titleOf = (name: string) => data.skills.find((s) => s.name === name)?.title ?? name;

  return (
    <>
      <PageHead
        title={
          <>
            Connections<b>.</b>
          </>
        }
        meta="Clients registered through OAuth and the tokens they hold. Disconnecting a client invalidates all of its tokens at once."
        sub={conns ? `${conns.length} clients` : undefined}
      />
      {error && (
        <div className="alert-box" role="alert">
          <b>Error</b>
          <span>{error}</span>
        </div>
      )}
      {conns && conns.length === 0 && (
        <div className="empty">
          <h3>No connections yet.</h3>
          <p>A client shows up here once you add the connector address in claude.ai, Claude Code or another MCP client.</p>
        </div>
      )}
      {conns && conns.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Client</th>
                <th>User</th>
                <th>Skill scope</th>
                <th className="num">Tokens</th>
                <th>Last used</th>
                <th>Registered</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {conns.map((c) => {
                const live = c.activeAccess + c.activeRefresh > 0;
                return (
                  <tr key={c.clientId}>
                    <td>
                      {c.name}
                      <div className="muted" style={{ fontSize: 10, letterSpacing: '.12em' }}>
                        {c.clientId.slice(0, 12)}… · {c.authMethod}
                      </div>
                    </td>
                    <td>{c.users.join(', ') || '—'}</td>
                    <td>
                      <div className="tags">
                        {c.skills.length ? c.skills.map((s) => <span className="tag quiet" key={s}>{titleOf(s)}</span>) : <span className="muted">—</span>}
                      </div>
                      {live && c.skills.length > 0 && data.skills.some((s) => !c.skills.includes(s.name)) && (
                        <div className="conn-add">
                          <select aria-label="Skill to add to the scope" value={pick[c.clientId] ?? ''} onChange={(e) => setPick((p) => ({ ...p, [c.clientId]: e.target.value }))}>
                            <option value="">Add skill…</option>
                            {data.skills.filter((s) => !c.skills.includes(s.name)).map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
                          </select>
                          <button type="button" className="btn-link" disabled={!pick[c.clientId] || busy === c.clientId} onClick={() => void grant(c.clientId, pick[c.clientId]!)}>Add</button>
                        </div>
                      )}
                    </td>
                    <td className="num">{live ? `${c.activeAccess}+${c.activeRefresh}` : '0'}</td>
                    <td title={fmtDate(c.lastUsedAt)}>{fmtAgo(c.lastUsedAt)}</td>
                    <td>{fmtDate(c.createdAt)}</td>
                    <td className="num">
                      <ConfirmButton label={live ? 'Disconnect' : 'Delete record'} confirm="Are you sure?" busy={busy === c.clientId} onConfirm={() => revoke(c.clientId)} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
