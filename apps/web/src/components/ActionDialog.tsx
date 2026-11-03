import { FormEvent, useEffect, useRef, useState } from 'react';
import { ActionMeta, api, ApiError } from '../api';
import { matches } from '../format';
import { FieldRow } from './Fields';

/** Dialog für eine Aktion mit Eingaben (z. B. Name + Unterschrift). */
export function ActionDialog(props: {
  action: ActionMeta;
  /** Pfad des Datensatzes für die Vorbelegung, z. B. /models/sale_order/4 */
  recordPath?: string;
  onRun: (input: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [shownNames, setShownNames] = useState<Record<string, unknown>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
    if (props.action.hasDefaults && props.recordPath) {
      api<Record<string, unknown>>(`${props.recordPath}/actions/${props.action.key}/defaults`)
        .then((d) => setValues((v) => ({ ...d, ...v })))
        .catch(() => undefined);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Nur sichtbare Felder senden (z. B. kein Abschlagswert bei normaler Rechnung)
  // Ketten auflösen: ein ausgeblendetes Feld zählt für andere Bedingungen als leer
  let shown = props.action.input;
  for (let i = 0; i < 3; i++) {
    const effective = Object.fromEntries(shown.map((f) => [f.key, values[f.key]]));
    shown = props.action.input.filter((f) => matches(f.showIf, effective));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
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
        <h2>{props.action.label}</h2>
        {shown.map((f) => (
          <FieldRow
            key={f.key}
            field={{ ...f, readonly: false, list: false, search: false }}
            value={values[f.key]}
            readOnly={false}
            error={errors[f.key]}
            display={shownNames[f.key]}
            onChange={(v, d) => {
              setValues((s) => ({ ...s, [f.key]: v }));
              setShownNames((s) => ({ ...s, [f.key]: d }));
            }}
          />
        ))}
        {message && <p className="form-error" role="alert">{message}</p>}
        <div className="dlg-actions">
          <button type="button" className="btn" onClick={() => ref.current?.close()}>
            Abbrechen
          </button>
          <button className="btn primary" disabled={busy}>
            {busy ? 'Bitte warten …' : props.action.label}
          </button>
        </div>
      </form>
    </dialog>
  );
}
