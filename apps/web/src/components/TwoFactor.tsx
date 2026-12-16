import qrcode from 'qrcode-generator';
import { useMemo, useState } from 'react';

/** Einrichtung der Authenticator-App (vom Server: Geheimnis und otpauth-Adresse für den QR-Code) */
export interface TotpSetup {
  secret: string;
  uri: string;
  issuer: string;
  account: string;
}

/** QR-Code als SVG-Pfad (ohne innerHTML); Ruhezone 4 Module wie in der Norm */
export function QrCode({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const { path, n } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) d += `M${c + 4},${r + 4}h1v1h-1z`;
    return { path: d, n: count + 8 };
  }, [text]);
  return (
    <svg className="qr-code" width={size} height={size} viewBox={`0 0 ${n} ${n}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Geheimnis zum Abtippen in Vierergruppen */
const grouped = (s: string) => s.replace(/(.{4})/g, '$1 ').trim();

/** Eingabefeld für den sechsstelligen Code (oder einen Wiederherstellungscode) */
export function CodeInput(props: { value: string; onChange: (v: string) => void; recovery?: boolean; autoFocus?: boolean; label?: string }) {
  return (
    <label className="stack">
      <span>{props.label ?? (props.recovery ? 'Code aus der App oder Wiederherstellungscode' : 'Code aus der App')}</span>
      <input
        className="code-input"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        inputMode={props.recovery ? 'text' : 'numeric'}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={props.recovery ? 20 : 7}
        placeholder="123456"
        required
        autoFocus={props.autoFocus}
      />
    </label>
  );
}

/** Schritt „App einrichten“: QR-Code scannen oder Schlüssel abtippen, dann ersten Code eingeben */
export function SetupSteps({ setup }: { setup: TotpSetup }) {
  const [manual, setManual] = useState(false);
  return (
    <div className="totp-setup">
      <ol className="totp-steps">
        <li>
          Authenticator-App auf dem Handy öffnen – z. B. <strong>Microsoft Authenticator</strong>, <strong>Google Authenticator</strong>, Aegis oder FreeOTP.
        </li>
        <li>Neues Konto hinzufügen und diesen QR-Code scannen:</li>
      </ol>
      <div className="totp-qr">
        <QrCode text={setup.uri} label={`QR-Code für ${setup.issuer}, ${setup.account}`} />
        <div className="totp-manual">
          {manual ? (
            <>
              <span className="muted">Schlüssel (zeitbasiert, 6 Ziffern):</span>
              <code className="totp-secret">{grouped(setup.secret)}</code>
              <span className="muted">
                Konto: {setup.issuer} · {setup.account}
              </span>
            </>
          ) : (
            <button type="button" className="link-btn" onClick={() => setManual(true)}>
              QR-Code geht nicht? Schlüssel anzeigen
            </button>
          )}
        </div>
      </div>
      <ol className="totp-steps" start={3}>
        <li>Den sechsstelligen Code eingeben, den die App jetzt zeigt.</li>
      </ol>
    </div>
  );
}

/** Wiederherstellungscodes einmal anzeigen: kopieren, als Datei sichern, bestätigen */
export function RecoveryCodes({ codes, account, onDone, doneLabel = 'Weiter' }: { codes: string[]; account: string; onDone: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = `Kraken – Wiederherstellungscodes für ${account}\nJeder Code gilt einmal, falls das Handy mit der Authenticator-App fehlt.\n\n${codes.join('\n')}\n`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'kraken-wiederherstellungscodes.txt' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setSaved(true);
  };
  return (
    <div className="recovery">
      <p>
        <strong>Wiederherstellungscodes</strong> – für den Fall, dass das Handy verloren geht. Jeder Code gilt einmal anstelle des Codes aus der App. Sie
        werden nur jetzt angezeigt: bitte ausdrucken oder sicher ablegen (nicht auf demselben Handy).
      </p>
      <ul className="recovery-codes">
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
      <div className="recovery-actions">
        <button
          type="button"
          className="btn"
          onClick={() =>
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setSaved(true);
            })
          }
        >
          {copied ? 'Kopiert' : 'Kopieren'}
        </button>
        <button type="button" className="btn" onClick={download}>
          Als Datei speichern
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            // nur die Codes drucken (styles.css: body.print-recovery)
            document.body.classList.add('print-recovery');
            window.print();
            document.body.classList.remove('print-recovery');
          }}
        >
          Drucken
        </button>
      </div>
      <label className="totp-confirm">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> Ich habe die Codes sicher aufbewahrt
      </label>
      <button type="button" className="btn primary wide" disabled={!saved} onClick={onDone}>
        {doneLabel}
      </button>
    </div>
  );
}
