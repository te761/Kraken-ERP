import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api, FieldMeta, HistoryEntry, ListResult, ModelMeta } from '../api';
import { formatDateTime, formatValue } from '../format';
import { useModel } from '../session';

/** Untergeordnete Datensätze (one2many), z. B. Ansprechpartner eines Kunden. */
export function One2Many({ field, parentId }: { field: FieldMeta; parentId: number | null }) {
  const target = useModel(field.relation);
  const navigate = useNavigate();
  const filter = `f.${field.inverse}=${parentId}`;
  const { data } = useQuery({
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
  const cols = target.fields.filter((f) => f.list && f.key !== field.inverse && !['one2many', 'many2many'].includes(f.type)).slice(0, 5);

  return (
    <div className="o2m">
      {!parentId ? (
        <p className="muted">Nach dem Speichern können hier {field.label} hinzugefügt werden.</p>
      ) : (
        <>
          {data && data.items.length > 0 && (
            <table className="grid compact">
              <thead>
                <tr>{cols.map((f) => <th key={f.key}>{f.label}</th>)}</tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.id} tabIndex={0} onClick={() => navigate(`/m/${target.name}/${r.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/m/${target.name}/${r.id}`)}>
                    {cols.map((f) => (
                      <td key={f.key}>{f.type === 'bool' ? (r[f.key] ? '✓' : '') : formatValue(f, r[f.key], r._display?.[f.key])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data && !data.items.length && <p className="muted">Noch keine {field.label}.</p>}
          <div className="o2m-actions">
            {target.access.create && (
              <Link className="btn small" to={`/m/${target.name}/new?${defaults}`}>
                {target.label} hinzufügen
              </Link>
            )}
            {data && data.total > data.items.length && (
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
};

/** Änderungsverlauf: wer hat wann was geändert. */
export function History({ def, id }: { def: ModelMeta; id: number }) {
  const { data } = useQuery({
    queryKey: ['history', def.name, id],
    queryFn: () => api<HistoryEntry[]>(`/models/${def.name}/${id}/history`),
  });
  const fieldOf = (k: string) => def.fields.find((f) => f.key === k);
  const show = (f: FieldMeta | undefined, v: unknown, names?: Record<string, string>) => {
    if (f?.type === 'many2one' && v != null) return names?.[String(v)] ?? `#${v}`;
    if (f?.type === 'many2many' && Array.isArray(v)) return v.map((x) => names?.[String(x)] ?? `#${x}`).join(', ') || '—';
    return formatValue(f, v) || '—';
  };

  return (
    <aside className="history" aria-label="Verlauf">
      <h2>Verlauf</h2>
      {data && !data.length && <p className="muted">Noch keine Änderungen erfasst.</p>}
      <ol>
        {data?.map((e) => (
          <li key={e.id}>
            <div className="history-head">
              <strong>{e.userName ?? 'System'}</strong> hat {e.action === 'create' ? 'den Datensatz ' : ''}
              {ACTIONS[e.action]}
              <time dateTime={e.at}>{formatDateTime(e.at)}</time>
            </div>
            {e.action === 'write' && e.changes && (
              <dl>
                {Object.entries(e.changes as Record<string, [unknown, unknown]>).map(([k, [from, to]]) => {
                  const f = fieldOf(k);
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
