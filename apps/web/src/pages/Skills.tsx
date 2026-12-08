import type { AppData } from '../App';
import { PageHead } from '../components';
import { Link } from '../router';

/** APIs: repo skills + http APIs added from the panel in one list */
export function Skills({ data }: { data: AppData }) {
  const { skills } = data;
  const toolCount = skills.reduce((n, s) => n + s.tools.length, 0);
  return (
    <>
      <PageHead
        title={
          <>
            APIs<b>.</b>
          </>
        }
        meta="Each API is a skill: a typed tool set with its own secrets. Skills with missing settings can still be selected for a connection, but their tools return errors."
        sub={`${skills.length} APIs · ${toolCount} tools`}
        actions={
          <Link to="/skills/new" className="btn">
            Add API <span className="g">↗</span>
          </Link>
        }
      />
      <ul className="rows">
        {skills.map((s) => (
          <li className="row" key={s.name}>
            <div>
              <Link to={`/skills/${s.name}`} className="row-title">
                {s.title}
              </Link>
              <div className="row-sub">
                {s.tools.length} tools · {s.tools.filter((t) => t.readOnly).length} read-only · {s.kind === 'http' ? 'http' : 'script'}
                {s.source === 'db' ? ' · from the panel' : ''}
              </div>
            </div>
            <p className="row-desc">{s.description}</p>
            <div className="row-side">
              {s.missing.length ? <span className="tag alert">Missing settings</span> : <span className="tag">Ready</span>}
              <Link to={`/skills/${s.name}`}>Settings ↗</Link>
            </div>
          </li>
        ))}
      </ul>
      {skills.length === 0 && (
        <div className="empty">
          <h3>No APIs yet.</h3>
          <p>Define a new API from the top right, or add a package to the skills/ directory and restart the server.</p>
          <Link to="/skills/new" className="btn-alt">
            Add API
          </Link>
        </div>
      )}
    </>
  );
}
