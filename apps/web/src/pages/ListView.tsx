import { PageHead } from '../components/PageHead';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Cell,
  ColumnDef,
  ColumnSizingState,
  flexRender,
  getCoreRowModel,
  RowSelectionState,
  useReactTable,
  VisibilityState,
} from '@tanstack/react-table';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ActionMeta, api, download, FieldMeta, ListResult, ModelMeta, Rec, saveFile } from '../api';
import { ActionDialog } from '../components/ActionDialog';
import { Dropdown } from '../components/Layout';
import { formatValue, matches, stateTone } from '../format';
import { AdjustLink, ViewSwitch } from '../components/ViewSwitch';
import { KanbanView } from './KanbanView';
import { useMeta, useModel } from '../session';

const PAGE = 80;

const PlanningView = lazy(() => import('./PlanningView'));
const CalendarView = lazy(() => import('./CalendarView'));
const OrgChartView = lazy(() => import('./OrgChartView'));

export function ListView() {
  const { model = '' } = useParams();
  const def = useModel(model);
  const { isPending: metaPending } = useMeta();
  const [params] = useSearchParams();
  if (!def) return <div className="page"><p className="muted">{metaPending ? 'Lädt …' : 'Diesen Bereich gibt es nicht oder Ihnen fehlen die Rechte.'}</p></div>;
  const view = params.get('view') ?? def.defaultView;
  // key: Spalten- und Auswahlzustand je Modell neu aufbauen
  if (view === 'kanban' && def.kanban) return <KanbanView key={model} def={def} />;
  if (view === 'planning' && def.defaultView === 'planning') {
    return (
      <Suspense fallback={<div className="page"><p className="muted">Plantafel wird geladen …</p></div>}>
        <PlanningView key={model} def={def} />
      </Suspense>
    );
  }
  if (view === 'calendar' && def.calendar) {
    return (
      <Suspense fallback={<div className="page"><p className="muted">Kalender wird geladen …</p></div>}>
        <CalendarView key={model} def={def} />
      </Suspense>
    );
  }
  if (view === 'org' && def.orgChart) {
    return (
      <Suspense fallback={<div className="page"><p className="muted">Organigramm wird geladen …</p></div>}>
        <OrgChartView key={model} def={def} />
      </Suspense>
    );
  }
  return <List key={model} def={def} />;
}

/* ───────────── Spalten-Einstellungen je Liste im Browser merken ───────────── */

/**
 * v2: nur die eigenen Abweichungen vom Standard der Liste – so kommt ein geänderter Standard („Liste anpassen“) auch bei
 * allen an, die ihre Spalten schon einmal angefasst haben. Ältere Einträge (alle Spalten) werden beim Laden umgerechnet.
 */
interface Prefs {
  v?: 2;
  visibility: VisibilityState;
  sizing: ColumnSizingState;
  /** auch Spalten zeigen, in denen nichts steht */
  showEmpty?: boolean;
}

function loadPrefs(model: string): Prefs | null {
  try {
    const raw = localStorage.getItem(`erp.list.${model}`);
    return raw ? (JSON.parse(raw) as Prefs) : null;
  } catch {
    return null;
  }
}

function savePrefs(model: string, prefs: Prefs) {
  try {
    localStorage.setItem(`erp.list.${model}`, JSON.stringify(prefs));
  } catch {
    /* ohne Speicher gelten die Einstellungen nur bis zum Neuladen */
  }
}

const COLUMN_TYPES = (f: FieldMeta) => !f.hidden && (!f.restricted || f.restricted.canSee) && !['one2many', 'many2many', 'password', 'secret', 'json'].includes(f.type);

function List({ def }: { def: ModelMeta }) {
  const model = def.name;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  // ohne Angabe in der Adresse sortiert der Server nach dem Standard aus „Liste anpassen“ – den hier auch anzeigen
  const sort = params.get('sort') ?? def.defaultSort ?? '';
  const active = params.get('active') ?? 'true';
  const page = Math.max(0, Math.trunc(Number(params.get('page') ?? '0')) || 0);
  const [search, setSearch] = useState(q);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [listAction, setListAction] = useState<ActionMeta | null>(null);
  const [bulkAction, setBulkAction] = useState<ActionMeta | null>(null);

  async function runListAction(a: ActionMeta, input: Record<string, unknown>) {
    const res = await api<{ message: string; file?: { name: string; mimeType: string; base64: string } }>(`/models/${def.name}/list-actions/${a.key}`, { method: 'POST', body: input });
    if (res.file) saveFile(res.file);
    setMessage({ kind: 'ok', text: res.message });
  }

  // Spalten in der Reihenfolge der Liste (Standard oder „Liste anpassen“), danach alle übrigen
  const fields = useMemo(() => {
    const all = def.fields.filter(COLUMN_TYPES);
    const order = def.listColumns ?? [];
    return [...order.flatMap((k) => all.filter((f) => f.key === k)), ...all.filter((f) => !order.includes(f.key))];
  }, [def]);
  const initial = useMemo(() => {
    const stored = loadPrefs(model);
    const visibility: VisibilityState = {};
    for (const f of fields) {
      const own = stored?.visibility[f.key];
      // alter Eintrag ohne v2: nur zählen, was vom Standard abweicht
      visibility[f.key] = own !== undefined && (stored?.v === 2 || own !== f.list) ? own : f.list;
    }
    return { visibility, sizing: stored?.sizing ?? {}, showEmpty: !!stored?.showEmpty };
  }, [model, fields]);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(initial.visibility);
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>(initial.sizing);
  const [showEmpty, setShowEmpty] = useState(initial.showEmpty);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  // Aufklappmenüs schließen, wenn außerhalb geklickt wird
  useEffect(() => {
    const close = (e: MouseEvent) => {
      document.querySelectorAll<HTMLDetailsElement>('details.menu[open]').forEach((d) => {
        if (!d.contains(e.target as Node)) d.open = false;
      });
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);

  useEffect(() => {
    const own = Object.fromEntries(fields.filter((f) => columnVisibility[f.key] !== undefined && columnVisibility[f.key] !== f.list).map((f) => [f.key, columnVisibility[f.key]]));
    savePrefs(model, { v: 2, visibility: own, sizing: columnSizing, showEmpty: showEmpty || undefined });
  }, [model, fields, columnVisibility, columnSizing, showEmpty]);
  useEffect(() => setSearch(q), [q]);

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  }

  // Suche mit kurzer Verzögerung in die URL schreiben – so funktionieren Zurück-Taste und Links.
  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => update({ q: search || null, page: null }), 250);
    return () => clearTimeout(t);
  });

  // Filter der Liste – gilt auch für den Export
  const filterQuery = new URLSearchParams();
  if (q) filterQuery.set('q', q);
  if (params.get('sort')) filterQuery.set('sort', sort);
  filterQuery.set('active', active);
  for (const [k, v] of params) if (k.startsWith('f.')) filterQuery.set(k, v);

  const pageQuery = new URLSearchParams(filterQuery);
  pageQuery.set('limit', String(PAGE));
  pageQuery.set('offset', String(page * PAGE));

  const { data, error, isFetching, isPending, isPlaceholderData } = useQuery({
    queryKey: ['list', model, pageQuery.toString()],
    queryFn: () => api<ListResult>(`/models/${model}?${pageQuery}`),
    placeholderData: keepPreviousData,
  });

  // Seite hinter dem Ende (letzte Seite gelöscht oder archiviert, alter Link): zur letzten vorhandenen
  const lastPage = data ? Math.max(0, Math.ceil(data.total / PAGE) - 1) : 0;
  useEffect(() => {
    if (data && !isPlaceholderData && page > lastPage) update({ page: lastPage ? String(lastPage) : null });
  }, [data, isPlaceholderData, page, lastPage]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auswahl gilt für die angezeigte Seite; beim Blättern oder Filtern zurücksetzen
  useEffect(() => setRowSelection({}), [pageQuery.toString()]); // eslint-disable-line react-hooks/exhaustive-deps

  const columns = useMemo<ColumnDef<Rec>[]>(
    () => [
      {
        id: '_select',
        size: 40,
        enableResizing: false,
        enableHiding: false,
        header: ({ table }) => (
          <input
            type="checkbox"
            aria-label="Alle auf dieser Seite auswählen"
            checked={table.getIsAllRowsSelected()}
            ref={(el) => {
              if (el) el.indeterminate = table.getIsSomeRowsSelected();
            }}
            onChange={table.getToggleAllRowsSelectedHandler()}
          />
        ),
        cell: ({ row }) => (
          <input
            type="checkbox"
            aria-label="Auswählen"
            checked={row.getIsSelected()}
            onClick={(e) => e.stopPropagation()}
            onChange={row.getToggleSelectedHandler()}
          />
        ),
      },
      ...fields.map<ColumnDef<Rec>>((f) => ({
        id: f.key,
        header: f.label,
        size: columnSize(f, def.displayField),
        minSize: 60,
        meta: { field: f },
        cell: ({ row }) => {
          const r = row.original;
          if (f.type === 'bool') return r[f.key] ? '✓' : '';
          if (f.key === 'state' && f.type === 'selection' && r[f.key]) return <span className={`pill tone-${stateTone(r[f.key])}`}>{formatValue(f, r[f.key])}</span>;
          return formatValue(f, r[f.key], r._display?.[f.key]);
        },
      })),
    ],
    [fields, def.displayField],
  );

  /*
   * Spalten, in denen in keiner Zeile etwas steht, machen den anderen Platz. Nur wenn die ganze Liste geladen ist – auf den
   * übrigen Seiten könnte etwas stehen – und erst ab drei Zeilen. Eine Suche blendet nichts zusätzlich aus, sonst springen
   * die Spalten beim Tippen. Selbst eingeblendete, Pflicht- und Ja/Nein-Spalten bleiben.
   */
  const narrowed = !!q || active !== 'true' || [...params.keys()].some((k) => k.startsWith('f.'));
  const [emptyInAll, setEmptyInAll] = useState<string[]>([]);
  const emptyHere = useMemo(() => {
    const rows = data?.items ?? [];
    if (!data || isPlaceholderData || rows.length < data.total || rows.length < 3) return null;
    return fields.filter((f) => f.list && !f.required && f.type !== 'bool' && rows.every((r) => isBlank(r[f.key]))).map((f) => f.key);
  }, [data, isPlaceholderData, fields]);
  useEffect(() => {
    if (!data || isPlaceholderData || narrowed) return;
    setEmptyInAll(emptyHere ?? []);
  }, [data, isPlaceholderData, narrowed, emptyHere]);
  const sortKey = sort.replace(/^-/, '');
  const emptyColumns = emptyInAll.filter((k) => columnVisibility[k] !== false && k !== sortKey && (data?.items ?? []).every((r) => isBlank(r[k])));
  const hiddenEmpty = showEmpty ? [] : emptyColumns;
  const shownVisibility: VisibilityState = { ...columnVisibility, ...Object.fromEntries(hiddenEmpty.map((k) => [k, false])) };

  const table = useReactTable({
    data: data?.items ?? [],
    columns,
    getRowId: (r) => String(r.id),
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true,
    manualPagination: true,
    enableRowSelection: true,
    columnResizeMode: 'onChange',
    state: { columnVisibility: shownVisibility, columnSizing, rowSelection },
    onColumnVisibilityChange: setColumnVisibility,
    onColumnSizingChange: setColumnSizing,
    onRowSelectionChange: setRowSelection,
  });

  const selectedIds = Object.keys(rowSelection).filter((k) => rowSelection[k]).map(Number);
  const selectedRows = (data?.items ?? []).filter((r) => rowSelection[String(r.id)]);
  const bulkArchive = !!def?.archivable && def.access.write && selectedRows.some((r) => r.active !== false);
  const visibleColumns = fields.filter((f) => columnVisibility[f.key] !== false).map((f) => f.key);
  const total = data?.total ?? 0;
  const from = total ? page * PAGE + 1 : 0;
  const to = Math.min((page + 1) * PAGE, total);
  const filtered = [...params.keys()].some((k) => k.startsWith('f.'));

  function toggleSort(key: string) {
    // auf, ab, zurück zum Standard; die Spalte der Standardsortierung wechselt nur zwischen auf und ab
    const next = sort === key ? `-${key}` : sort === `-${key}` ? (def.defaultSort?.replace(/^-/, '') === key ? key : '') : key;
    update({ sort: !next || next === def.defaultSort ? null : next, page: null });
  }

  async function runExport(format: 'xlsx' | 'csv', onlySelected: boolean) {
    const qs = new URLSearchParams(filterQuery);
    qs.set('format', format);
    qs.set('columns', visibleColumns.join(','));
    if (onlySelected) qs.set('ids', selectedIds.join(','));
    setBusy(true);
    try {
      await download(`/models/${model}/export?${qs}`);
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  /** Aktion des Modells für alle ausgewählten Datensätze (z. B. „Als Produkt übernehmen“) */
  async function runBulkAction(a: ActionMeta, input: Record<string, unknown>) {
    const res = await api<{ done: number; errors: { id: number; message: string }[] }>(`/models/${model}/bulk-action`, {
      method: 'POST',
      body: { ids: selectedIds, key: a.key, input },
    });
    const failed = res.errors.length ? ` ${res.errors.length} nicht möglich: ${[...new Set(res.errors.map((e) => e.message))].join('; ')}` : '';
    setMessage({ kind: res.errors.length ? 'error' : 'ok', text: `„${a.label}“: ${res.done} erledigt.${failed}` });
    setRowSelection({});
    qc.invalidateQueries({ queryKey: ['list'] });
  }

  async function startBulkAction(a: ActionMeta) {
    if (a.input.length) return setBulkAction(a);
    if (a.confirm && !confirm(a.confirm)) return;
    setBusy(true);
    try {
      await runBulkAction(a, {});
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function runBulk(action: 'archive' | 'unarchive' | 'delete') {
    if (action === 'delete' && !confirm(`${selectedIds.length} ${def.labelPlural} endgültig löschen?`)) return;
    setBusy(true);
    try {
      const res = await api<{ done: number; errors: { id: number; message: string }[] }>(`/models/${model}/bulk`, {
        method: 'POST',
        body: { ids: selectedIds, action },
      });
      const verb = { archive: 'archiviert', unarchive: 'wiederhergestellt', delete: 'gelöscht' }[action];
      const failed = res.errors.length ? ` ${res.errors.length} nicht möglich: ${[...new Set(res.errors.map((e) => e.message))].join('; ')}` : '';
      setMessage({ kind: res.errors.length ? 'error' : 'ok', text: `${res.done} ${verb}.${failed}` });
      setRowSelection({});
      qc.invalidateQueries({ queryKey: ['list'] });
      qc.invalidateQueries({ queryKey: ['count'] });
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHead icon={def.icon} app={def.app} title={def.labelPlural}>
          <ViewSwitch def={def} current="list" />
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
          <details className="menu">
            <summary className="btn">Spalten</summary>
            <div className="menu-panel" role="group" aria-label="Sichtbare Spalten">
              {table.getAllLeafColumns().filter((c) => c.getCanHide()).map((c) => (
                <label key={c.id} className="menu-check">
                  <input type="checkbox" checked={columnVisibility[c.id] !== false} onChange={(e) => setColumnVisibility((v) => ({ ...v, [c.id]: e.target.checked }))} />
                  <span>
                    {String(c.columnDef.header)}
                    {hiddenEmpty.includes(c.id) && <span className="muted"> – leer, ausgeblendet</span>}
                  </span>
                </label>
              ))}
              <label className="menu-check menu-check-all">
                <input type="checkbox" checked={!showEmpty} onChange={(e) => setShowEmpty(!e.target.checked)} />
                Leere Spalten ausblenden
              </label>
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  const v: VisibilityState = {};
                  for (const f of fields) v[f.key] = f.list;
                  setColumnVisibility(v);
                  setColumnSizing({});
                  setShowEmpty(false);
                }}
              >
                Standard wiederherstellen
              </button>
            </div>
          </details>
          {def.listActions?.map((a) => (
            <button key={a.key} type="button" className="btn" onClick={() => setListAction(a)}>
              {a.label}
            </button>
          ))}
          <Dropdown className="btn-menu list-more" closeOnPick label="Mehr" title="Exportieren und Anpassen">
            <button type="button" disabled={busy || !total} onClick={() => runExport('xlsx', false)}>
              Als Excel exportieren ({total})
            </button>
            <button type="button" disabled={busy || !total} onClick={() => runExport('csv', false)}>
              Als CSV exportieren ({total})
            </button>
            <p className="menu-note">Sichtbare Spalten mit aktueller Suche und Sortierung</p>
            <AdjustLink def={def} list />
          </Dropdown>
          {def.access.create && (
            <Link className="btn primary" to={`/m/${model}/new${filtered ? `?${defaultsFromFilters(params)}` : ''}`}>
              Neu
            </Link>
          )}
      </PageHead>

      {selectedIds.length > 0 && (
        <div className="bulkbar" role="region" aria-label="Aktionen für Auswahl">
          <strong>{selectedIds.length} ausgewählt</strong>
          <button type="button" className="btn small" disabled={busy} onClick={() => runExport('xlsx', true)}>
            Als Excel exportieren
          </button>
          {def.actions
            .filter((a) => a.bulk && selectedRows.some((r) => matches(a.visibleIf, r)))
            .map((a) => (
              <button key={a.key} type="button" className="btn small" disabled={busy} onClick={() => startBulkAction(a)}>
                {a.label}
              </button>
            ))}
          {def.archivable && def.access.write && selectedRows.some((r) => r.active === false) && (
            <button type="button" className="btn small" disabled={busy} onClick={() => runBulk('unarchive')}>
              Wiederherstellen
            </button>
          )}
          {/* wie im Formular: Seltenes und Endgültiges nicht neben die täglichen Knöpfe */}
          {(bulkArchive || def.access.delete) && (
            <Dropdown className="btn-menu small" closeOnPick label="Mehr" title="Weitere Aktionen" disabled={busy}>
              {bulkArchive && (
                <button type="button" onClick={() => runBulk('archive')}>
                  Archivieren
                </button>
              )}
              {def.access.delete && (
                <button type="button" className="danger" onClick={() => runBulk('delete')}>
                  Löschen
                </button>
              )}
            </Dropdown>
          )}
          <button type="button" className="link-btn" onClick={() => setRowSelection({})}>
            Auswahl aufheben
          </button>
        </div>
      )}

      {filtered && (
        <p className="banner">
          Gefilterte Ansicht.{' '}
          <button type="button" className="link-btn" onClick={() => update({ ...Object.fromEntries([...params.keys()].filter((k) => k.startsWith('f.')).map((k) => [k, null])), page: null })}>
            Filter entfernen
          </button>
        </p>
      )}
      {message && (
        <p className={`banner ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {error && <p className="banner error">{(error as Error).message}</p>}
      {bulkAction && (
        <ActionDialog
          action={{ ...bulkAction, label: `${bulkAction.label} (${selectedIds.length} ausgewählt)` }}
          defaultsUrl={`/models/${model}/${selectedIds[0]}/actions/${bulkAction.key}/defaults`}
          onRun={(input) => runBulkAction(bulkAction, input)}
          onClose={() => setBulkAction(null)}
        />
      )}
      {listAction && (
        <ActionDialog
          action={listAction}
          defaultsUrl={`/models/${def.name}/list-actions/${listAction.key}/defaults`}
          hintUrl={listAction.hasHint ? `/models/${def.name}/list-actions/${listAction.key}/hint` : undefined}
          onRun={(input) => runListAction(listAction, input)}
          onClose={() => setListAction(null)}
        />
      )}

      {/* Handy: die Liste erscheint als Karten ohne Spaltenköpfe, sortiert wird hier */}
      <label className="phone-sort">
        <span>Sortieren</span>
        <select value={sort} onChange={(e) => update({ sort: !e.target.value || e.target.value === def.defaultSort ? null : e.target.value, page: null })}>
          {!def.defaultSort && <option value="">Standard</option>}
          {fields
            .filter((f) => columnVisibility[f.key] !== false || sort.replace(/^-/, '') === f.key)
            .flatMap((f) => [
              <option key={f.key} value={f.key}>
                {f.label} ↑
              </option>,
              <option key={`-${f.key}`} value={`-${f.key}`}>
                {f.label} ↓
              </option>,
            ])}
          {sort && !fields.some((f) => f.key === sort.replace(/^-/, '')) && <option value={sort}>Standard</option>}
        </select>
      </label>

      <div className={`table-wrap records${isFetching ? ' busy' : ''}`}>
        <table className="grid resizable" style={{ width: table.getTotalSize() }}>
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((h) => {
                  const f = (h.column.columnDef.meta as { field?: FieldMeta } | undefined)?.field;
                  const dir = f && (sort === f.key ? 'ascending' : sort === `-${f.key}` ? 'descending' : undefined);
                  return (
                    <th key={h.id} style={{ width: h.getSize() }} className={f ? alignClass(f) : 'select'} aria-sort={dir}>
                      {f ? (
                        <button type="button" onClick={() => toggleSort(f.key)}>
                          {f.label}
                          <span className="sort-mark">{dir === 'ascending' ? '▲' : dir === 'descending' ? '▼' : ''}</span>
                        </button>
                      ) : (
                        flexRender(h.column.columnDef.header, h.getContext())
                      )}
                      {h.column.getCanResize() && (
                        <span
                          className={`resizer${h.column.getIsResizing() ? ' active' : ''}`}
                          onMouseDown={h.getResizeHandler()}
                          onTouchStart={h.getResizeHandler()}
                          onDoubleClick={() => h.column.resetSize()}
                          aria-hidden
                        />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr
                key={row.id}
                tabIndex={0}
                className={[row.original.active === false ? 'archived' : '', row.getIsSelected() ? 'selected' : ''].join(' ').trim() || undefined}
                onClick={() => navigate(`/m/${model}/${row.original.id}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') navigate(`/m/${model}/${row.original.id}`);
                  if (e.key === ' ' && e.target === e.currentTarget) {
                    e.preventDefault();
                    row.toggleSelected();
                  }
                }}
              >
                {phoneCells(row.getVisibleCells()).map(({ cell, field: f, role }) => {
                  return (
                    <td key={cell.id} className={f ? [alignClass(f), role].filter(Boolean).join(' ') || undefined : 'select'} data-label={f?.label} onClick={f ? undefined : (e) => e.stopPropagation()}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {isPending && (
          <div className="list-loading" role="status" aria-label="Lädt">
            {Array.from({ length: 8 }, (_, i) => (
              <span key={i} />
            ))}
          </div>
        )}
        {data && !data.items.length && page <= lastPage && (
          <div className="empty">
            {q ? (
              <p>
                Keine Treffer für „{q}“{filtered || active === 'true' ? (filtered ? ' mit diesem Filter' : def.archivable ? ' unter den aktiven Einträgen' : '') : ''}.
              </p>
            ) : filtered ? (
              <p>Kein Eintrag passt zum Filter.</p>
            ) : active === 'false' ? (
              <p>Keine archivierten {def.labelPlural}.</p>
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
      {total > 0 && total <= PAGE && (
        <p className="count num">
          {hiddenEmpty.length > 0 && (
            <span className="empty-columns">
              {hiddenEmpty.length === 1 ? '1 leere Spalte' : `${hiddenEmpty.length} leere Spalten`} ausgeblendet ({hiddenEmpty.map((k) => fields.find((f) => f.key === k)?.label).join(', ')}){' '}
              <button type="button" className="link-btn" onClick={() => setShowEmpty(true)}>
                Einblenden
              </button>
            </span>
          )}
          {total} Einträge
        </p>
      )}
    </div>
  );
}

/** so viele ausgefüllte Angaben zeigt eine Karte auf dem Handy außer der Überschrift (der Rest steht im Formular) */
const PHONE_FACTS = 5;

/** Rolle jeder Zelle in der Kartenansicht auf dem Handy: Überschrift, leer oder über dem, was auf eine Karte passt */
function phoneCells(cells: Cell<Rec, unknown>[]) {
  let title = false;
  let facts = 0;
  return cells.map((cell) => {
    const field = (cell.column.columnDef.meta as { field?: FieldMeta } | undefined)?.field;
    if (!field) return { cell, field, role: undefined };
    const v = cell.row.original[field.key];
    if (isBlank(v) || v === false) return { cell, field, role: 'phone-off' };
    if (!title && field.type !== 'bool' && field.type !== 'selection') {
      title = true;
      return { cell, field, role: 'phone-title' };
    }
    return { cell, field, role: ++facts > PHONE_FACTS ? 'phone-off' : undefined };
  });
}

const isBlank = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

/** Breite einer Spalte, solange niemand sie zieht: Der Name bekommt Platz, Nummern brauchen weniger */
function columnSize(f: FieldMeta, displayField: string) {
  if (f.type === 'bool') return 90;
  if (['money', 'decimal', 'int', 'date', 'minutes'].includes(f.type)) return 120;
  if (f.key === 'number') return 140;
  return f.key === displayField || f.key === 'name' ? 260 : 170;
}

function alignClass(f: FieldMeta) {
  return ['money', 'decimal', 'int', 'minutes'].includes(f.type) ? 'right' : f.type === 'bool' ? 'center' : undefined;
}

/** Aus "f.parentId=5" wird beim Anlegen "default.parentId=5". */
function defaultsFromFilters(params: URLSearchParams) {
  const d = new URLSearchParams();
  for (const [k, v] of params) if (k.startsWith('f.') && v !== 'null') d.set(`default.${k.slice(2)}`, v);
  return d.toString();
}
