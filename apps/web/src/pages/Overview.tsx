import { useEffect, useState } from 'react';
import { api, fmtAgo, type Connection } from '../api';
import type { AppData } from '../App';
import { CopyLine, PageHead } from '../components';
import { Link } from '../router';

export function Overview({ data }: { data: AppData }) {
  const { skills, info } = data;
  const [conns, setConns] = useState<Connection[] | null>(null);
  useEffect(() => {
    api.connections().then((r) => setConns(r.connections)).catch(() => setConns([]));
  }, []);

  const toolCount = skills.reduce((n, s) => n + s.tools.length, 0);
  const missing = skills.filter((s) => s.missing.length > 0);
  const active = conns?.filter((c) => c.activeRefresh > 0 || c.activeAccess > 0) ?? [];
  const lastUse = conns?.map((c) => c.lastUsedAt).filter(Boolean).sort().pop() ?? null;

  return (
    <>
      <PageHead
        title={
          <>
            Overview<b>.</b>
          </>
        }
        meta="Each skill is a single OAuth-protected MCP endpoint; a connected client discovers the tools by itself."
        sub={`${info.publicUrl.replace(/^https?:\/\//, '')} · store ${info.store}`}
      />

      <section className="cols" aria-label="Summary">
        <div className="col">
          <span className="label">API</span>
          <span className="kpi">{skills.length}</span>
          <span className="note">
            {toolCount} tools · <Link to="/skills">APIs ↗</Link>
          </span>
        </div>
        <div className="col">
          <span className="label">Active connections</span>
          <span className={`kpi ${conns && active.length === 0 ? 'dim' : ''}`}>{conns ? active.length : '·'}</span>
          <span className="note">last used {fmtAgo(lastUse)}</span>
        </div>
        <div className="col">
          <span className="label">Missing settings</span>
          <span className={`kpi ${missing.length ? '' : 'dim'}`}>{missing.length}</span>
          <span className={`note ${missing.length ? 'warn' : ''}`}>{missing.length ? missing.map((s) => s.title).join(', ') : 'all skills are ready'}</span>
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>Connector address</h2>
          <p>Every client uses the same address; on the consent screen you choose which skills it may use.</p>
        </div>
        <div className="stack">
          <CopyLine value={info.mcpEndpoint} label="MCP address" />
          <div className="cols">
            <div className="col">
              <span className="label">Claude.ai</span>
              <span className="note" style={{ color: 'var(--t-3)' }}>
                Settings → Connectors → <b style={{ fontWeight: 400, color: 'var(--t-1)' }}>Add custom connector</b> → paste the address. The browser opens this panel; you log in and grant access.
              </span>
            </div>
            <div className="col">
              <span className="label">Claude Code</span>
              <pre className="code soft">{`Claude: claude mcp add --transport http arnexbrain ${info.mcpEndpoint}\nCodex:  codex mcp add arnexbrain --url ${info.mcpEndpoint}`}</pre>
              <span className="note">For a single skill, for example: {info.mcpEndpoint}/knowledge</span>
            </div>
          </div>
        </div>
      </section>

    </>
  );
}
