import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, ReactNode, useState } from 'react';
import { api, apiDirect, setToken } from '../api';
import { PageHead } from '../components/PageHead';
import { CodeInput, RecoveryCodes, SetupSteps, TotpSetup } from '../components/TwoFactor';
import { confirmLogout, useSession } from '../session';

/** Eigener Zugang: Passwort ändern, zweiten Faktor (Authenticator-App) einrichten, überall abmelden. */
interface Status {
  method: 'password' | 'ldap' | 'oidc';
  provider: string | null;
  twoFactor: { available: boolean; enabled: boolean; enabledAt: string | null; recoveryLeft: number; required: boolean };
}

/** was gerade offen ist */
type Flow =
  | { kind: 'none' }
  | { kind: 'setup-password' }
  | { kind: 'setup-code'; setup: TotpSetup }
  | { kind: 'recovery-code' }
  | { kind: 'disable-code' }
  | { kind: 'show-codes'; codes: string[]; text: string };

const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });


export function Security() {
  const qc = useQueryClient();
  const { me, logout } = useSession();
  const status = useQuery({ queryKey: ['security'], queryFn: () => api<Status>('/auth/security') });
  const s = status.data;

  return (
    <div className="page security">
      <PageHead icon="shield" app="Kraken" title="Anmeldung & Sicherheit" sub={me?.login} />
      {status.error && <p className="banner error">{(status.error as Error).message}</p>}
      {s && (
        <div className="security-grid">
          <TwoFactorCard status={s} refresh={() => qc.invalidateQueries({ queryKey: ['security'] })} account={me?.login ?? ''} />
          {s.method === 'password' ? (
            <PasswordCard />
          ) : (
            <section className="security-card">
              <h2>Passwort</h2>
              <p className="muted">
                Sie melden sich über {s.provider ?? 'einen Verzeichnisdienst'} an – das Passwort ändern Sie dort (z. B. Windows-Kennwort), nicht in Kraken.
              </p>
            </section>
          )}
          <section className="security-card">
            <h2>Sitzungen</h2>
            <p className="muted">Handy oder Laptop verloren, oder war jemand anderes angemeldet? Beendet die Anmeldung auf allen Geräten, auch hier.</p>
            <div>
              <button
                type="button"
                className="btn"
                onClick={async () => {
                  if (!window.confirm('Auf allen Geräten abmelden (auch hier)?')) return;
                  if (!(await confirmLogout())) return;
                  await apiDirect('/auth/logout', { method: 'POST', body: { everywhere: true } }).catch(() => undefined);
                  logout();
                }}
              >
                Überall abmelden
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function TwoFactorCard({ status, refresh, account }: { status: Status; refresh: () => void; account: string }) {
  const t = status.twoFactor;
  const [flow, setFlow] = useState<Flow>({ kind: 'none' });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const open = (f: Flow) => {
    setFlow(f);
    setPassword('');
    setCode('');
    setError('');
    setNote('');
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (flow.kind === 'setup-password') {
        const setup = await api<TotpSetup>('/auth/2fa/setup', { method: 'POST', body: { password } });
        open({ kind: 'setup-code', setup });
      } else if (flow.kind === 'setup-code') {
        const r = await api<{ recoveryCodes: string[] }>('/auth/2fa/enable', { method: 'POST', body: { code: code.trim() } });
        open({ kind: 'show-codes', codes: r.recoveryCodes, text: t.enabled ? 'Das neue Gerät gilt ab sofort, das bisherige nicht mehr.' : 'Ab der nächsten Anmeldung fragt Kraken nach dem Code.' });
        refresh();
      } else if (flow.kind === 'recovery-code') {
        const r = await api<{ recoveryCodes: string[] }>('/auth/2fa/recovery', { method: 'POST', body: { code: code.trim() } });
        open({ kind: 'show-codes', codes: r.recoveryCodes, text: 'Die bisherigen Wiederherstellungscodes gelten nicht mehr.' });
        refresh();
      } else if (flow.kind === 'disable-code') {
        await api('/auth/2fa/disable', { method: 'POST', body: { code: code.trim() } });
        open({ kind: 'none' });
        setNote('Zweiter Faktor ausgeschaltet – die Anmeldung braucht nur noch das Passwort.');
        refresh();
      }
    });
  };

  let body: ReactNode;
  if (!t.available) {
    body = <p className="muted">Sie melden sich über {status.provider ?? 'einen Anmeldedienst'} an. Den zweiten Faktor (z. B. Microsoft Authenticator) regelt dieser Dienst.</p>;
  } else if (flow.kind === 'show-codes') {
    body = (
      <>
        <p className="ok-text">{flow.text}</p>
        <RecoveryCodes codes={flow.codes} account={account} onDone={() => open({ kind: 'none' })} doneLabel="Fertig" />
      </>
    );
  } else if (flow.kind !== 'none') {
    const needsCode = flow.kind !== 'setup-password';
    body = (
      <form className="security-flow" onSubmit={submit}>
        {flow.kind === 'setup-password' && (
          <label className="stack">
            <span>Zur Bestätigung Ihr Passwort</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          </label>
        )}
        {flow.kind === 'setup-code' && <SetupSteps setup={flow.setup} />}
        {flow.kind === 'recovery-code' && <p className="muted">Neue Wiederherstellungscodes erzeugen – die bisherigen gelten danach nicht mehr.</p>}
        {flow.kind === 'disable-code' && <p className="muted">Danach genügt für die Anmeldung wieder das Passwort.</p>}
        {needsCode && <CodeInput value={code} onChange={setCode} recovery={flow.kind !== 'setup-code'} autoFocus={flow.kind !== 'setup-code'} />}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="security-actions">
          <button className={`btn ${flow.kind === 'disable-code' ? 'danger' : 'primary'}`} disabled={busy || (needsCode ? !code.trim() : !password)}>
            {flow.kind === 'setup-password' ? 'Weiter' : flow.kind === 'setup-code' ? 'Einrichten' : flow.kind === 'recovery-code' ? 'Neue Codes erzeugen' : 'Ausschalten'}
          </button>
          <button type="button" className="btn" onClick={() => open({ kind: 'none' })}>
            Abbrechen
          </button>
        </div>
      </form>
    );
  } else {
    body = (
      <>
        {t.enabled ? (
          <p>
            <span className="badge ok">Eingerichtet</span> seit {t.enabledAt ? dateFmt.format(new Date(t.enabledAt)) : '–'} ·{' '}
            <span className={t.recoveryLeft <= 3 ? 'error-text' : ''}>
              {t.recoveryLeft === 1 ? 'noch 1 Wiederherstellungscode' : `noch ${t.recoveryLeft} Wiederherstellungscodes`}
            </span>
          </p>
        ) : (
          <p>
            <span className="badge">Nicht eingerichtet</span> Die Anmeldung braucht nur das Passwort.
          </p>
        )}
        {t.required && <p className="muted">Ihre Rolle verlangt den zweiten Faktor.</p>}
        {note && <p className="ok-text">{note}</p>}
        <div className="security-actions">
          <button type="button" className={`btn${t.enabled ? '' : ' primary'}`} onClick={() => open({ kind: 'setup-password' })}>
            {t.enabled ? 'Neues Handy einrichten' : 'Einrichten'}
          </button>
          {t.enabled && (
            <button type="button" className="btn" onClick={() => open({ kind: 'recovery-code' })}>
              Neue Wiederherstellungscodes
            </button>
          )}
          {t.enabled && !t.required && (
            <button type="button" className="btn danger" onClick={() => open({ kind: 'disable-code' })}>
              Ausschalten
            </button>
          )}
        </div>
      </>
    );
  }

  return (
    <section className="security-card">
      <h2>Zwei-Faktor-Anmeldung</h2>
      <p className="muted">Nach dem Passwort zusätzlich ein Code aus einer Authenticator-App auf dem Handy – ein gestohlenes Passwort allein reicht dann nicht.</p>
      {body}
    </section>
  );
}

function PasswordCard() {
  const [f, setF] = useState({ current: '', password: '', repeat: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (f.password !== f.repeat) return setMsg({ ok: false, text: 'Die beiden neuen Passwörter stimmen nicht überein' });
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ token: string; message: string }>('/auth/password', { method: 'POST', body: { current: f.current, password: f.password } });
      // alle anderen Sitzungen sind beendet, diese geht mit dem neuen Token weiter
      setToken(r.token);
      setF({ current: '', password: '', repeat: '' });
      setMsg({ ok: true, text: r.message });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="security-card">
      <h2>Passwort ändern</h2>
      <form className="security-flow" onSubmit={submit}>
        <label className="stack">
          <span>Bisheriges Passwort</span>
          <input type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} required />
        </label>
        <label className="stack">
          <span>Neues Passwort</span>
          <input type="password" autoComplete="new-password" minLength={8} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required />
        </label>
        <label className="stack">
          <span>Neues Passwort wiederholen</span>
          <input type="password" autoComplete="new-password" minLength={8} value={f.repeat} onChange={(e) => setF({ ...f, repeat: e.target.value })} required />
        </label>
        <p className="muted">Mindestens 8 Zeichen. Danach sind Sie auf allen anderen Geräten abgemeldet.</p>
        {msg && (
          <p className={msg.ok ? 'ok-text' : 'form-error'} role={msg.ok ? 'status' : 'alert'}>
            {msg.text}
          </p>
        )}
        <div className="security-actions">
          <button className="btn primary" disabled={busy}>
            Passwort ändern
          </button>
        </div>
      </form>
    </section>
  );
}
