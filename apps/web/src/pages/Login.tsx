import { useEffect, useState, type FormEvent } from 'react';
import { api, type User } from '../api';

export function Login({ onLogin, demo }: { onLogin: (u: User) => void; demo?: { email: string; password: string } }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const next = new URLSearchParams(window.location.search).get('next');

  // A demo publishes its login: fill it in, the visitor only has to press the button
  useEffect(() => {
    if (!demo) return;
    setEmail((v) => v || demo.email);
    setPassword((v) => v || demo.password);
  }, [demo]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.login(email, password);
      onLogin(r.user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="login-top">
        <span className="logo">
          ARNEX<b>.</b>BRAIN
        </span>
        <span>MCP · OAuth 2.1</span>
      </div>
      <div className="login-body">
        <div>
          <h1>
            A second
            <br />
            brain for
            <br />
            your AI<b>.</b>
          </h1>
          <p className="login-lead">
            {next
              ? 'A client wants to connect. Log in to continue to the consent screen.'
              : 'Memory, knowledge, the Vault and your own skills connect to your AI client as typed MCP tools; secrets stay encrypted on this server.'}
          </p>
        </div>
        <form className="login-form" onSubmit={submit}>
          {demo && (
            <p className="demo-note" role="note">
              <b>Read-only demo.</b> The login is filled in for you: <code>{demo.email}</code> / <code>{demo.password}</code>. Everything inside is sample data and nothing can be changed.
            </p>
          )}
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!error} />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={!!error} />
          </div>
          {error && (
            <span className="err" role="alert">
              {error}
            </span>
          )}
          <div className="inline">
            <button className="btn" type="submit" disabled={busy}>
              {busy ? 'Logging in' : 'Log in'} <span className="g">↗</span>
            </button>
          </div>
        </form>
      </div>
      <div className="login-foot">
        <span>© {new Date().getFullYear()} ArnexBrain</span>
        <span>Panel account</span>
      </div>
    </div>
  );
}
