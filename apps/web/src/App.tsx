import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type Info, type SkillInfo, type User } from './api';
import { Link, match, useRouter } from './router';
import { ErrorBoundary } from './components';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { SkillPage } from './pages/Skill';
import { Connections } from './pages/Connections';
import { Audit } from './pages/Audit';
import { ApiEditor } from './pages/ApiEditor';
import { Skills } from './pages/Skills';
import { Vault } from './pages/Vault';
import { Knowledge } from './pages/Knowledge';
import { Memory } from './pages/Memory';
import { Galaxy } from './pages/Galaxy';
import { Settings } from './pages/Settings';
import { ImagesPage } from './pages/Images';

export interface AppData {
  user: User;
  info: Info;
  skills: SkillInfo[];
  reloadSkills: () => Promise<void>;
}

export function App() {
  const { path, navigate } = useRouter();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [info, setInfo] = useState<Info | null>(null);
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const reloadSkills = useCallback(async () => {
    const r = await api.skills();
    setSkills(r.skills);
  }, []);

  useEffect(() => {
    api
      .me()
      .then((r) => setUser(r.user))
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) setUser(null);
        else setFatal((err as Error).message);
      });
    // If the info endpoint fails temporarily the panel must not stay empty: retry a few times
    let tries = 0;
    const loadInfo = () => api.info().then(setInfo).catch(() => { if (++tries < 5) setTimeout(loadInfo, 1500 * tries); else setFatal('Could not load server info'); });
    void loadInfo();
    const onUnauthorized = () => setUser(null);
    window.addEventListener('arnex:unauthorized', onUnauthorized);
    return () => window.removeEventListener('arnex:unauthorized', onUnauthorized);
  }, []);

  useEffect(() => {
    if (user) reloadSkills().catch((err: Error) => setFatal(err.message));
  }, [user, reloadSkills]);

  // Redirect when /login is opened while logged in. navigate() is not called during render:
  // a React render must be pure, otherwise StrictMode gives a double history entry and a warning.
  const loggedInOnLogin = !!user && path === '/login';
  useEffect(() => {
    if (!loggedInOnLogin) return;
    const next = new URLSearchParams(window.location.search).get('next');
    if (next && next.startsWith('/oauth/authorize')) window.location.href = next;
    else navigate('/', true);
  }, [loggedInOnLogin, navigate]);

  if (fatal) {
    return (
      <div className="login">
        <div className="login-top">
          <span className="logo">
            ARNEX<b>.</b>BRAIN
          </span>
        </div>
        <div className="empty">
          <h3>Could not reach the server.</h3>
          <p>{fatal}</p>
          <button className="btn-alt" onClick={() => window.location.reload()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (user === undefined) return <div className="login" aria-busy="true" />;

  if (!user) {
    return (
      <Login
        demo={info?.demo}
        onLogin={(u) => {
          setUser(u);
          const next = new URLSearchParams(window.location.search).get('next');
          if (next && next.startsWith('/oauth/authorize')) window.location.href = next;
          else if (path === '/login') navigate('/', true);
        }}
      />
    );
  }

  if (path === '/login') return null;

  if (!info || !skills) return <div className="login" aria-busy="true" />;
  const data: AppData = { user, info, skills, reloadSkills };

  const skillMatch = match('/skills/:name', path);
  const editMatch = match('/skills/:name/edit', path);
  let page: React.ReactNode;
  if (path === '/skills/new') page = <ApiEditor data={data} />;
  else if (editMatch) {
    const skill = skills.find((s) => s.name === editMatch.name);
    page = skill?.manifest ? <ApiEditor data={data} existing={skill} /> : <NotFound />;
  } else if (skillMatch) {
    const skill = skills.find((s) => s.name === skillMatch.name);
    page = skill ? <SkillPage skill={skill} data={data} /> : <NotFound />;
  } else if (path === '/vault') page = <Vault data={data} />;
  else if (path === '/knowledge') page = <Knowledge data={data} />;
  else if (path === '/settings') page = <Settings />;
  else if (path === '/memory') page = <Memory />;
  else if (path === '/images') page = <ImagesPage />;
  else if (path === '/brain') page = <Galaxy />;
  else if (path === '/connections') page = <Connections data={data} />;
  else if (path === '/audit') page = <Audit data={data} />;
  else if (path === '/skills') page = <Skills data={data} />;
  else if (path === '/') page = <Overview data={data} />;
  else page = <NotFound />;

  const navItem = (to: string, label: string, active: boolean) => (
    <Link to={to} className={active ? 'on' : ''}>
      <i aria-hidden="true" />
      {label}
    </Link>
  );

  return (
    <div className="shell">
      <aside className="side">
        <Link to="/" className="logo">
          ARNEX<b>.</b>BRAIN
        </Link>
        <nav aria-label="Main menu">
          {navItem('/', 'Overview', path === '/')}
          {navItem('/skills', 'APIs', path.startsWith('/skills'))}
          {navItem('/vault', 'Vault', path === '/vault')}
          {navItem('/memory', 'Memory', path === '/memory')}
          {navItem('/brain', 'Neuron map', path === '/brain')}
          {navItem('/knowledge', 'Knowledge', path === '/knowledge')}
          {info.features?.image !== false && navItem('/images', 'Images', path === '/images')}
          {navItem('/connections', 'Connections', path === '/connections')}
          {navItem('/audit', 'Audit log', path === '/audit')}
          {navItem('/settings', 'Settings', path === '/settings')}
        </nav>
        {info.demo && (
          <p className="demo-note" role="note">
            <b>Read-only demo.</b> Sample data; changes are refused.
          </p>
        )}
        <div className="who">
          <span>Signed in</span>
          <b>{user.email}</b>
          <button
            className="btn-link"
            style={{ alignSelf: 'flex-start', marginTop: 6 }}
            onClick={() => api.logout().then(() => setUser(null))}
          >
            Log out
          </button>
        </div>
      </aside>
      <main className={`main${path === '/brain' ? ' flush' : ''}`}>
        <ErrorBoundary resetKey={path}>{page}</ErrorBoundary>
      </main>
    </div>
  );
}

function NotFound() {
  return (
    <div className="empty">
      <h3>Page not found.</h3>
      <p>This address does not exist in the panel.</p>
      <Link to="/" className="btn-alt">
        Back to overview
      </Link>
    </div>
  );
}
