import { FormEvent, useEffect, useRef, useState } from 'react';
import { ActionMeta, ApiError } from '../api';
import { FieldRow } from './Fields';

/** Dialog für eine Aktion mit Eingaben (z. B. Name + Unterschrift). */
export function ActionDialog(props: {
  action: ActionMeta;
  onRun: (input: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      await props.onRun(values);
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
        {props.action.input.map((f) => (
          <FieldRow
            key={f.key}
            field={{ ...f, readonly: false, list: false, search: false }}
            value={values[f.key]}
            readOnly={false}
            error={errors[f.key]}
            onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))}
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
