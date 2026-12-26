import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, FieldMeta, HistoryEntry, ListResult, ModelMeta } from '../api';
import { formatDateTime, formatValue } from '../format';
import { usePhone } from '../sections';
import { useModel } from '../session';

/** Handy: So viele Karten einer eingebetteten Liste stehen da, der Rest auf Knopfdruck (ein paar mehr lohnen keinen Knopf) */
const PHONE_ROWS = 5;
const PHONE_SLACK = 3;

/** Untergeordnete Datensätze (one2many), z. B. Ansprechpartner eines Kunden. */
export function One2Many({ field, parentId, readOnly = false }: { field: FieldMeta; parentId: number | null; readOnly?: boolean }) {
  const target = useModel(field.relation);
  const navigate = useNavigate();
  const phone = usePhone();
  const [all, setAll] = useState(false);
  const filter = `f.${field.inverse}=${parentId}`;
  const { data, isPending, error } = useQuery({
    queryKey: ['list', field.relation, filter],
    queryFn: () => api<ListResult>(`/models/${field.relation}?${filter}&limit=50`),
    enabled: !!parentId && !!target,
  });
  if (!target) return null;
  // Neuer Untersatz: Verknüpfung vorbelegen und ihre Sichtbarkeitsbedingung erfüllen
  // (z. B. Ansprechpartner: "Gehört zu" ist nur bei "kein Unternehmen" sichtbar).
  const inverseField = target.fields.find((f) => f.key === field.inverse);
  const defaults = new URLSearchParams({ [`default.${field.inverse}`]: String(parentId) });
  for (const [k, v] of Object.entries(inverseField?.showIf ?? {})) defaults.set(`default.${k}`, String(v));
  // Zeilenart (Auftragspositionen): Überschriften und Hinweistexte über die ganze Breite statt als Position mit Menge 0
  const typed = target.fields.some((f) => f.key === 'displayType');
  // Textspalten und Häkchen, die in keiner Zeile etwas enthalten (z. B. OZ ohne Leistungsverzeichnis), machen anderen Platz
  const filled = (f: FieldMeta) => !data || !['char', 'bool'].includes(f.type) || data.items.some((r) => r[f.key] !== null && r[f.key] !== undefined && r[f.key] !== '' && r[f.key] !== false);
  // Spalten und Reihenfolge wie in der Liste des Bereichs (auch angepasst unter „Liste anpassen“)
  const rank = (f: FieldMeta) => target.listColumns?.indexOf(f.key) ?? -1;
  const cols = target.fields
    .filter((f) => f.list && !f.hidden && f.key !== field.inverse && f.key !== 'displayType' && !['one2many', 'many2many'].includes(f.type))
    .sort((a, b) => (rank(a) < 0 ? 999 : rank(a)) - (rank(b) < 0 ? 999 : rank(b)))
    .filter(filled)
    .slice(0, 7);
  const ozFirst = cols[0]?.key === 'positionNo';
  // Handy (Karten statt Tabelle, styles.css): erste Textspalte ist die Überschrift, Leeres entfällt
  const phoneRole = (f: FieldMeta, r: ListResult['items'][number]) => {
    const empty = (x: FieldMeta) => r[x.key] === null || r[x.key] === undefined || r[x.key] === '' || r[x.key] === false;
    if (empty(f)) return 'phone-off';
    const title = cols.find((x) => x.key !== 'positionNo' && ['char', 'text', 'many2one'].includes(x.type) && !empty(x));
    if (f === title) return 'phone-title';
    // z. B. Beschreibung = Name des Produkts: nicht zweimal
    const text = (x: FieldMeta) => formatValue(x, r[x.key], r._display?.[x.key]);
    return title && text(f) === text(title) ? 'phone-off' : undefined;
  };
  const rows = data?.items ?? [];
  const short = phone && !all && rows.length > PHONE_ROWS + PHONE_SLACK;

  return (
    <div className="o2m">
      {!parentId ? (
        <p className="muted">Nach dem Speichern können hier {field.label} hinzugefügt werden.</p>
      ) : (
        <>
          {isPending && <p className="muted">Lädt …</p>}
          {error && <p className="field-error" role="alert">{(error as Error).message}</p>}
          {data && data.items.length > 0 && (
            <table className="grid compact">
              <thead>
                <tr>{cols.map((f) => <th key={f.key}>{f.label}</th>)}</tr>
              </thead>
              <tbody>
                {(short ? rows.slice(0, PHONE_ROWS) : rows).map((r) => {
                  const open = () => navigate(`/m/${target.name}/${r.id}`);
                  const kind = typed ? String(r.displayType ?? 'item') : 'item';
                  return (
                    <tr key={r.id} tabIndex={0} className={kind !== 'item' ? `o2m-${kind}` : undefined} onClick={open} onKeyDown={(e) => e.key === 'Enter' && open()}>
                      {kind === 'item' ? (
                        cols.map((f) => <td key={f.key} data-label={f.label} className={phoneRole(f, r)}>{f.type === 'bool' ? (r[f.key] ? '✓' : '') : formatValue(f, r[f.key], r._display?.[f.key])}</td>)
                      ) : (
                        <>
                          {ozFirst && <td>{String(r.positionNo ?? '')}</td>}
                          <td colSpan={cols.length - (ozFirst ? 1 : 0)} className={kind === 'section' && Number(r.level) > 1 ? 'o2m-sub' : undefined}>
                            {String(r.description ?? '')}
                          </td>
                        </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {data && !data.items.length && <p className="muted">{field.label}: noch keine Einträge.</p>}
          <div className="o2m-actions">
            {short && (
              <button type="button" className="btn small" onClick={() => setAll(true)}>
                {rows.length - PHONE_ROWS} weitere anzeigen
              </button>
            )}
            {target.access.create && !readOnly && (
              <Link className="btn small" to={`/m/${target.name}/new?${defaults}`}>
                {target.label} hinzufügen
              </Link>
            )}
            {data && !short && data.total > data.items.length && (
              <Link to={`/m/${target.name}?${filter}`}>Alle {data.total} anzeigen</Link>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const ACTIONS: Record<HistoryEntry['action'], string> = {
  create: 'angelegt',
  write: 'geändert',
  archive: 'archiviert',
  unarchive: 'wiederhergestellt',
  delete: 'gelöscht',
  note: 'eine Notiz geschrieben',
  action: 'ausgeführt',
  attach: 'eine Datei hinzugefügt',
  detach: 'eine Datei gelöscht',
};

/** Änderungsverlauf: wer hat wann was geändert. */
export function History({ def, id, canNote = true }: { def: ModelMeta; id: number; canNote?: boolean }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const { data } = useQuery({
    queryKey: ['history', def.name, id],
    queryFn: () => api<HistoryEntry[]>(`/models/${def.name}/${id}/history`),
  });
  async function addNote(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    try {
      await api(`/models/${def.name}/${id}/notes`, { method: 'POST', body: { text } });
      setText('');
      setError('');
      qc.invalidateQueries({ queryKey: ['history', def.name, id] });
    } catch (err) {
      setError((err as Error).message);
    }
  }
  const fieldOf = (k: string) => def.fields.find((f) => f.key === k);
  const show = (f: FieldMeta | undefined, v: unknown, names?: Record<string, string>) => {
    if (f?.type === 'many2one' && v != null) return names?.[String(v)] ?? `#${v}`;
    if (f?.type === 'many2many' && Array.isArray(v)) return v.map((x) => names?.[String(x)] ?? `#${x}`).join(', ') || '—';
    return formatValue(f, v) || '—';
  };

  return (
    <aside className="history" aria-label="Verlauf">
      <h2>Verlauf</h2>
      {canNote && <form className="note-form" onSubmit={addNote}>
        <textarea rows={2} placeholder="Notiz schreiben …" aria-label="Notiz" value={text} onChange={(e) => setText(e.target.value)} />
        {text.trim() && <button className="btn small primary">Notiz speichern</button>}
        {error && <p className="field-error">{error}</p>}
      </form>}
      {data && !data.length && <p className="muted">Noch keine Änderungen erfasst.</p>}
      <ol>
        {data?.map((e) => (
          <li key={e.id}>
            <div className="history-head">
              <strong>{e.userName ?? 'System'}</strong>
              {e.source && <span className="muted" title="Ausgelöst über den Dienstzugang"> (über {e.source})</span>} hat {e.action === 'create' ? 'den Datensatz ' : ''}
              {/* nach dem Anonymisieren (Datenschutz) stehen im Verlauf keine Werte mehr */}
              {e.action === 'action' ? ((e.changes as { action?: string } | null)?.action ? `„${(e.changes as { action: string }).action}“ ` : 'eine Aktion ') : ''}
              {ACTIONS[e.action]}
              {(e.action === 'attach' || e.action === 'detach') && (e.changes as { name?: string } | null)?.name && `: ${(e.changes as { name: string }).name}`}
              <time dateTime={e.at}>{formatDateTime(e.at)}</time>
            </div>
            {e.action === 'note' && <p className="note-body">{String((e.changes as { body?: string })?.body ?? '')}</p>}
            {e.action === 'write' && e.changes && (
              <dl>
                {Object.entries(e.changes as Record<string, [unknown, unknown]>).map(([k, [from, to]]) => {
                  const f = fieldOf(k);
                  if (f?.type === 'json') {
                    // Formularinhalt: nur zählen, wie viele Angaben sich geändert haben
                    const a = (from ?? {}) as Record<string, unknown>;
                    const b = (to ?? {}) as Record<string, unknown>;
                    const n = new Set([...Object.keys(a), ...Object.keys(b)].filter((x) => JSON.stringify(a[x]) !== JSON.stringify(b[x]))).size;
                    return (
                      <div key={k}>
                        <dt>{f.label}</dt>
                        <dd>{n === 1 ? '1 Angabe geändert' : `${n} Angaben geändert`}</dd>
                      </div>
                    );
                  }
                  return (
                    <div key={k}>
                      <dt>{f?.label ?? k}</dt>
                      <dd>
                        <span className="old">{show(f, from, e.names?.[k])}</span> → {show(f, to, e.names?.[k])}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
          </li>
        ))}
      </ol>
    </aside>
  );
}
