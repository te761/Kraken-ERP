import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, FieldMeta, ListResult } from '../api';
import { formatValue } from '../format';
import { useModel } from '../session';

const PAGE = 80;

export function ListView() {
  const { model = '' } = useParams();
  const def = useModel(model);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const sort = params.get('sort') ?? '';
  const active = params.get('active') ?? 'true';
  const page = Number(params.get('page') ?? '0');
  const [search, setSearch] = useState(q);

  useEffect(() => setSearch(q), [q, model]);

  // Suche mit kurzer Verzögerung in die URL schreiben – so funktionieren Zurück-Taste und Links.
  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => update({ q: search || null, page: null }), 250);
    return () => clearTimeout(t);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  }

  const query = new URLSearchParams();
  if (q) query.set('q', q);
  if (sort) query.set('sort', sort);
  query.set('active', active);
  query.set('limit', String(PAGE));
  query.set('offset', String(page * PAGE));
  for (const [k, v] of params) if (k.startsWith('f.')) query.set(k, v);

  const { data, error, isFetching } = useQuery({
    queryKey: ['list', model, query.toString()],
    queryFn: () => api<ListResult>(`/models/${model}?${query}`),
    enabled: !!def,
    placeholderData: keepPreviousData,
  });

  if (!def) return <div className="page"><p className="muted">Diesen Bereich gibt es nicht oder Ihnen fehlen die Rechte.</p></div>;

  const cols = def.fields.filter((f) => f.list && !['one2many', 'many2many', 'password'].includes(f.type));
  const total = data?.total ?? 0;
  const from = total ? page * PAGE + 1 : 0;
  const to = Math.min((page + 1) * PAGE, total);
  const filtered = [...params.keys()].some((k) => k.startsWith('f.'));

  function toggleSort(f: FieldMeta) {
    const next = sort === f.key ? `-${f.key}` : sort === `-${f.key}` ? null : f.key;
    update({ sort: next, page: null });
  }

  return (
    <div className="page">
      <header className="page-head">
        <h1>{def.labelPlural}</h1>
        <div className="toolbar">
          <input
            type="search"
            className="search"
            placeholder="Suchen …"
            aria-label={`${def.labelPlural} durchsuchen`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {def.archivable && (
            <select aria-label="Archiv" value={active} onChange={(e) => update({ active: e.target.value === 'true' ? null : e.target.value, page: null })}>
              <option value="true">Aktive</option>
              <option value="false">Archivierte</option>
              <option value="all">Alle</option>
            </select>
          )}
          {def.access.create && (
            <Link className="btn primary" to={`/m/${model}/new${filtered ? `?${defaultsFromFilters(params)}` : ''}`}>
              Neu
            </Link>
          )}
        </div>
      </header>

      {filtered && (
        <p className="banner">
          Gefilterte Ansicht.{' '}
          <button type="button" className="link-btn" onClick={() => setParams(new URLSearchParams())}>
            Filter entfernen
          </button>
        </p>
      )}
      {error && <p className="banner error">{(error as Error).message}</p>}

      <div className={`table-wrap${isFetching ? ' busy' : ''}`}>
        <table className="grid">
          <thead>
            <tr>
              {cols.map((f) => (
                <th key={f.key} className={alignClass(f)} aria-sort={sort === f.key ? 'ascending' : sort === `-${f.key}` ? 'descending' : undefined}>
                  <button type="button" onClick={() => toggleSort(f)}>
                    {f.label}
                    <span className="sort-mark">{sort === f.key ? '▲' : sort === `-${f.key}` ? '▼' : ''}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data?.items.map((r) => (
              <tr
                key={r.id}
                tabIndex={0}
                className={r.active === false ? 'archived' : undefined}
                onClick={() => navigate(`/m/${model}/${r.id}`)}
                onKeyDown={(e) => e.key === 'Enter' && navigate(`/m/${model}/${r.id}`)}
              >
                {cols.map((f) => (
                  <td key={f.key} className={alignClass(f)}>
                    {f.type === 'bool' ? (r[f.key] ? '✓' : '') : formatValue(f, r[f.key], r._display?.[f.key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {data && !data.items.length && (
          <div className="empty">
            {q ? (
              <p>Keine Treffer für „{q}“.</p>
            ) : (
              <p>
                Noch keine {def.labelPlural}.{' '}
                {def.access.create && <Link to={`/m/${model}/new`}>{def.label} anlegen</Link>}
              </p>
            )}
          </div>
        )}
      </div>

      {total > PAGE && (
        <nav className="pager" aria-label="Seiten">
          <button type="button" className="btn" disabled={page === 0} onClick={() => update({ page: String(page - 1) })}>
            Zurück
          </button>
          <span className="num">
            {from}–{to} von {total}
          </span>
          <button type="button" className="btn" disabled={to >= total} onClick={() => update({ page: String(page + 1) })}>
            Weiter
          </button>
        </nav>
      )}
      {total > 0 && total <= PAGE && <p className="count num">{total} Einträge</p>}
    </div>
  );
}

function alignClass(f: FieldMeta) {
  return ['money', 'int'].includes(f.type) ? 'right' : f.type === 'bool' ? 'center' : undefined;
}

/** Aus "f.parentId=5" wird beim Anlegen "default.parentId=5". */
function defaultsFromFilters(params: URLSearchParams) {
  const d = new URLSearchParams();
  for (const [k, v] of params) if (k.startsWith('f.') && v !== 'null') d.set(`default.${k.slice(2)}`, v);
  return d.toString();
}
