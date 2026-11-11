import { KrakenMascot } from '../components/AppIcon';
import { FormEvent, useEffect, useState } from 'react';
import { ssoError, useSession } from '../session';

interface LoginProvider {
  id: number;
  kind: 'oidc' | 'ldap';
  label: string;
}

export function Login() {
  const { login } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(ssoError ?? '');
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<LoginProvider[]>([]);
  useEffect(() => {
    fetch('/api/auth/providers')
      .then((r) => (r.ok ? r.json() : []))
      .then(setProviders)
      .catch(() => setProviders([]));
  }, []);
  const buttons = providers.filter((p) => p.kind === 'oidc');
  const directory = providers.some((p) => p.kind === 'ldap');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await login(email, password);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-brand">
          <KrakenMascot size={84} />
          <div>
            <strong>Kraken</strong>
            <span>Bitte anmelden</span>
          </div>
        </div>
        {buttons.length > 0 && (
          <div className="login-sso">
            {buttons.map((p) => (
              <a key={p.id} className="btn wide" href={`/api/auth/oidc/${p.id}/start`}>
                {p.label}
              </a>
            ))}
            <span className="login-or">oder</span>
          </div>
        )}
        <label className="stack">
          <span>{directory ? 'Windows-Anmeldename oder E-Mail' : 'E-Mail'}</span>
          <input type={directory ? 'text' : 'email'} autoComplete="username" autoCapitalize="none" spellCheck={false} value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus={!buttons.length} />
        </label>
        <label className="stack">
          <span>Passwort</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn primary wide" disabled={busy}>
          {busy ? 'Anmelden …' : 'Anmelden'}
        </button>
      </form>
    </div>
  );
}
