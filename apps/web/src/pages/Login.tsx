import { KrakenMascot } from '../components/AppIcon';
import { FormEvent, useEffect, useState } from 'react';
import { CodeInput, RecoveryCodes, SetupSteps, TotpSetup } from '../components/TwoFactor';
import type { Me } from '../api';
import { ssoError, useSession } from '../session';

/** Schritte: Passwort → (Code | App einrichten → Wiederherstellungscodes) */
type Step = { kind: 'password' } | { kind: 'code' } | { kind: 'setup'; setup: TotpSetup } | { kind: 'recovery'; codes: string[]; res: { token: string; user: Me } };

interface LoginProvider {
  id: number;
  kind: 'oidc' | 'ldap';
  label: string;
}

export function Login() {
  const { login, accept } = useSession();
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [code, setCode] = useState('');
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
      const res = await login(email, password, step.kind === 'password' ? undefined : code.trim());
      if ('twoFactor' in res) {
        setCode('');
        setStep(res.twoFactor === 'code' ? { kind: 'code' } : { kind: 'setup', setup: res.setup });
      } else if (res.recoveryCodes?.length) {
        setStep({ kind: 'recovery', codes: res.recoveryCodes, res });
      }
    } catch (err) {
      setError((err as Error).message);
      if (step.kind !== 'password') setCode('');
    } finally {
      setBusy(false);
    }
  }

  const back = () => {
    setStep({ kind: 'password' });
    setPassword('');
    setCode('');
    setError('');
  };
  const brand = (sub: string) => (
    <div className="login-brand">
      <KrakenMascot size={84} />
      <div>
        <strong>Kraken</strong>
        <span>{sub}</span>
      </div>
    </div>
  );

  if (step.kind === 'recovery') {
    return (
      <div className="login">
        <div className="login-card is-wide">
          {brand('Zweiter Faktor eingerichtet')}
          <RecoveryCodes codes={step.codes} account={step.res.user.login} onDone={() => accept(step.res)} doneLabel="Weiter zu Kraken" />
        </div>
      </div>
    );
  }

  if (step.kind !== 'password') {
    return (
      <div className="login">
        <form className={`login-card${step.kind === 'setup' ? ' is-wide' : ''}`} onSubmit={submit}>
          {brand(step.kind === 'code' ? 'Bestätigen Sie die Anmeldung' : 'Zweiten Faktor einrichten')}
          {step.kind === 'code' ? (
            <p className="login-hint">Bitte den sechsstelligen Code aus Ihrer Authenticator-App eingeben. Handy nicht zur Hand? Dann einen Ihrer Wiederherstellungscodes.</p>
          ) : (
            <>
              <p className="login-hint">Ihr Zugang ist durch eine Authenticator-App geschützt: Nach dem Passwort fragt Kraken künftig nach einem Code vom Handy. Bitte jetzt einmal einrichten.</p>
              <SetupSteps setup={step.setup} />
            </>
          )}
          <CodeInput value={code} onChange={setCode} recovery={step.kind === 'code'} autoFocus={step.kind === 'code'} />
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn primary wide" disabled={busy || !code.trim()}>
            {busy ? 'Prüfen …' : step.kind === 'code' ? 'Anmelden' : 'Einrichten und anmelden'}
          </button>
          <button type="button" className="link-btn" onClick={back}>
            Zurück zur Anmeldung
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        {brand('Bitte anmelden')}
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
