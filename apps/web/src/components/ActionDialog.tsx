import { useQuery } from '@tanstack/react-query';
import { FormEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ActionMeta, api, ApiError } from '../api';
import { matches } from '../format';
import { FieldRow } from './Fields';

/** Dialog für eine Aktion mit Eingaben (z. B. Name + Unterschrift). */
export function ActionDialog(props: {
  action: ActionMeta;
  /** Adresse der Vorbelegung, z. B. /models/sale_order/4/actions/invoice/defaults */
  defaultsUrl?: string;
  /** Adresse des Hinweises zur Eingabe (Aktionen der Liste) */
  hintUrl?: string;
  /** Datensatz, an dem die Aktion läuft – für eingeschränkte Auswahl (z. B. nur Angebote dieses Leads) */
  record?: Record<string, unknown>;
  onRun: (input: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [shownNames, setShownNames] = useState<Record<string, unknown>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // erst bestätigen, wenn die Vorbelegung da ist – sonst liefe die Aktion ohne die vorgeschlagenen Werte
  const [loading, setLoading] = useState(!!props.action.hasDefaults && !!props.defaultsUrl);

  useEffect(() => {
    ref.current?.showModal();
    // Fokus auf den Titel: der Bildschirmleser liest ihn vor, und eine Auswahl als erstes Feld klappt nicht gleich auf
    title.current?.focus();
    if (props.action.hasDefaults && props.defaultsUrl) {
      api<Record<string, unknown>>(props.defaultsUrl)
        .then(({ _display, ...d }) => {
          setValues((v) => ({ ...d, ...v }));
          if (_display) setShownNames((s) => ({ ...(_display as Record<string, unknown>), ...s }));
        })
        .catch(() => undefined)
        .finally(() => setLoading(false));
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Nur sichtbare Felder senden (z. B. kein Abschlagswert bei normaler Rechnung)
  // Ketten auflösen: ein ausgeblendetes Feld zählt für andere Bedingungen als leer
  let shown = props.action.input;
  for (let i = 0; i < 3; i++) {
    const effective = Object.fromEntries(shown.map((f) => [f.key, values[f.key]]));
    shown = props.action.input.filter((f) => matches(f.showIf, effective));
  }

  const input = JSON.stringify(Object.fromEntries(shown.map((f) => [f.key, values[f.key]])));
  const hint = useQuery({
    queryKey: ['action-hint', props.hintUrl, input],
    queryFn: () => api<{ hint: { text: string; link?: { to: string; label: string } } | null }>(`${props.hintUrl}?input=${encodeURIComponent(input)}`),
    enabled: !!props.hintUrl && !loading,
    staleTime: 0,
    retry: false,
  }).data?.hint;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || loading) return;
    setBusy(true);
    setMessage('');
    try {
      const body: Record<string, unknown> = {};
      for (const f of shown) if (values[f.key] !== undefined) body[f.key] = values[f.key];
      await props.onRun(body);
      ref.current?.close();
      props.onClose();
    } catch (err) {
      setErrors((err as ApiError).fields ?? {});
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="dlg" onClose={props.onClose}>
      <form onSubmit={submit} noValidate>
        <h2 ref={title} tabIndex={-1} className="dlg-title">
          {props.action.label}
        </h2>
        {/* versteckte Eingaben (hidden) tragen nur Vorgaben aus dem Datensatz, z. B. für showIf */}
        {shown.filter((f) => !f.hidden).map((f) => (
          <FieldRow
            key={f.key}
            field={{ ...f, readonly: false, list: false, search: false }}
            value={values[f.key]}
            readOnly={false}
            error={errors[f.key]}
            display={shownNames[f.key]}
            record={props.record}
            onChange={(v, d) => {
              setValues((s) => ({ ...s, [f.key]: v }));
              setShownNames((s) => ({ ...s, [f.key]: d }));
            }}
          />
        ))}
        {hint && (
          <p className="banner warn" role="status">
            {hint.text} {hint.link && <Link to={hint.link.to}>{hint.link.label}</Link>}
          </p>
        )}
        {message && <p className="form-error" role="alert">{message}</p>}
        <div className="dlg-actions">
          <button type="button" className="btn" onClick={() => ref.current?.close()}>
            Abbrechen
          </button>
          <button className="btn primary" disabled={busy || loading}>
            {busy ? 'Bitte warten …' : props.action.label}
          </button>
        </div>
      </form>
    </dialog>
  );
}
