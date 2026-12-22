import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { GridLayout, type Layout } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import { Copy, Pencil, Plus, Settings2 } from 'lucide-react';
import { api } from '../api';
import { useMeta } from '../session';
import { useApps } from '../apps';
import { PageHead } from '../components/PageHead';
import { PanelEditor } from '../dashboards/PanelEditor';
import { PanelView } from '../dashboards/PanelView';
import { type Dashboard, type DashboardList, newPanelId, type Panel, type Range, RANGES } from '../dashboards/types';

/**
 * Ein Dashboard (auch die Übersicht einer App): Panels im 12er-Raster, Zeitraum oben rechts.
 * Bearbeiten: Panels ziehen und in der Größe ändern, hinzufügen, bearbeiten, entfernen; Name und Freigabe.
 */
export function DashboardView() {
  const { id, app } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const key = app ? ['dashboard', 'app', app] : ['dashboard', Number(id)];
  const q = useQuery({ queryKey: key, queryFn: () => api<Dashboard>(app ? `/dashboards/app/${encodeURIComponent(app)}` : `/dashboards/${id}`), retry: false });
  const list = useQuery({ queryKey: ['dashboards'], queryFn: () => api<DashboardList>('/dashboards'), staleTime: 60_000 });
  const can = list.data?.can ?? { create: false, sql: false, manage: false };

  const [range, setRange] = useState<Range | null>(null);
  // Geschäftsbereich oben (in der Adresse, damit ein Link genau diese Sicht zeigt)
  const [search, setSearch] = useSearchParams();
  const area = Number(search.get('bereich')) || null;
  const meta = useMeta().data;
  const mayAreas = !!meta?.some((m) => m.name === 'business_area');
  const areas = useQuery({
    queryKey: ['dashboard-areas'],
    queryFn: () => api<{ items: { id: number; name: string }[] }>('/models/business_area?limit=200'),
    enabled: mayAreas,
    staleTime: 300_000,
  }).data?.items;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Dashboard | null>(null);
  const [editPanel, setEditPanel] = useState<Panel | null>(null);
  const [settings, setSettings] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const { width, ref: containerRef, mounted } = useWidth();
  const apps = useApps();

  useEffect(() => {
    setRange(null);
    setEditing(false);
    setDraft(null);
  }, [id, app]);
  // neu angelegt → gleich bearbeiten
  useEffect(() => {
    if (q.data && (location.state as { edit?: boolean } | null)?.edit && !editing) startEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);

  const d = editing ? draft : q.data;
  const activeRange = range ?? d?.timeRange ?? '30d';

  const save = useMutation({
    mutationFn: (x: Dashboard) =>
      api<Dashboard>(`/dashboards/${x.id}`, {
        method: 'PUT',
        body: { name: x.name, description: x.description, visibility: x.visibility, roleIds: x.roleIds, timeRange: x.timeRange, panels: x.panels },
      }),
    onSuccess: () => {
      setEditing(false);
      setDraft(null);
      setMessage({ kind: 'ok', text: 'Gespeichert' });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      void qc.invalidateQueries({ queryKey: ['dashboards'] });
      void qc.invalidateQueries({ queryKey: ['panel'] });
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const copy = useMutation({
    mutationFn: () => api<Dashboard>(`/dashboards/${q.data!.id}/copy`, { method: 'POST' }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['dashboards'] });
      navigate(`/dashboards/${r.id}`, { state: { edit: true } });
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/dashboards/${q.data!.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['dashboards'] });
      navigate('/dashboards', { replace: true });
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });

  function startEdit() {
    if (!q.data) return;
    setDraft(structuredClone(q.data));
    setEditing(true);
    setMessage(null);
  }
  const patchPanels = (fn: (ps: Panel[]) => Panel[]) => setDraft((x) => (x ? { ...x, panels: fn(x.panels) } : x));

  const layout: Layout = useMemo(() => (d?.panels ?? []).map((p) => ({ i: p.id, x: p.x, y: p.y, w: p.w, h: p.h, minW: 2, minH: 2 })), [d?.panels]);
  const narrow = mounted && width < 760;
  const rowHeight = 34;

  if (q.isError) {
    return (
      <div className="page">
        <PageHead app={app ?? 'Dashboards'} icon="chart" title={app ? `Übersicht ${app}` : 'Dashboard'} crumbs={[{ label: 'Dashboards', to: '/dashboards' }, { label: 'Nicht gefunden' }]} />
        <p className="banner error">{(q.error as Error).message}</p>
      </div>
    );
  }
  if (!d) return <div className="page muted">Lädt …</div>;

  const sorted = [...d.panels].sort((a, b) => a.y - b.y || a.x - b.x);
  return (
    <div className="page dashboard-page">
      <PageHead
        app={d.app ?? 'Dashboards'}
        icon={d.app ? apps.find((a) => a.name === d.app)?.icon : 'chart'}
        title={editing ? <input className="dash-title-input" value={draft!.name} onChange={(e) => setDraft({ ...draft!, name: e.target.value })} aria-label="Name des Dashboards" /> : d.name}
        sub={!editing ? d.description ?? undefined : undefined}
        crumbs={d.app ? [{ label: d.app }, { label: 'Übersicht' }] : [{ label: 'Dashboards', to: '/dashboards' }, { label: d.name }]}
      >
        {!!areas?.length && (
          <select
            className="dash-range"
            value={area ?? ''}
            aria-label="Geschäftsbereich"
            onChange={(e) => {
              const next = new URLSearchParams(search);
              if (e.target.value) next.set('bereich', e.target.value);
              else next.delete('bereich');
              setSearch(next, { replace: true });
            }}
          >
            <option value="">Alle Geschäftsbereiche</option>
            {areas.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <select
          className="dash-range"
          value={activeRange}
          aria-label="Zeitraum"
          onChange={(e) => {
            const r = e.target.value as Range;
            setRange(r);
            if (editing) setDraft({ ...draft!, timeRange: r });
          }}
        >
          {RANGES.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        {editing ? (
          <>
            <button type="button" className="btn" onClick={() => setEditPanel({ id: newPanelId(draft!.panels), title: '', type: 'stat', x: 0, y: 1000, w: 3, h: 3, source: 'model', model: { model: '', measure: 'count' }, options: {} })}>
              <Plus size={16} aria-hidden /> Panel
            </button>
            <button type="button" className="btn" onClick={() => setSettings(true)}>
              <Settings2 size={16} aria-hidden /> Freigabe
            </button>
            <button type="button" className="btn" onClick={() => (setEditing(false), setDraft(null))}>
              Abbrechen
            </button>
            <button type="button" className="btn primary" disabled={save.isPending} onClick={() => save.mutate(draft!)}>
              Speichern
            </button>
          </>
        ) : (
          <>
            {q.data!.canEdit && (
              <button type="button" className="btn" onClick={startEdit}>
                <Pencil size={16} aria-hidden /> Bearbeiten
              </button>
            )}
            {can.create && (
              <button type="button" className="btn" onClick={() => copy.mutate()} title="Als eigenes Dashboard kopieren und anpassen">
                <Copy size={16} aria-hidden /> Kopieren
              </button>
            )}
          </>
        )}
      </PageHead>
      {message && (
        <p className={`banner ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {!d.panels.length && (
        <div className="dash-blank">
          <p>{d.hiddenPanels ? 'Für die Kennzahlen dieser Übersicht fehlen Ihnen die Leserechte.' : 'Noch keine Panels.'}</p>
          {!editing && q.data!.canEdit && (
            <button type="button" className="btn primary" onClick={startEdit}>
              Bearbeiten und Panels hinzufügen
            </button>
          )}
        </div>
      )}
      <div ref={containerRef} className={`dash-grid${editing ? ' is-editing' : ''}`}>
        {narrow ? (
          <div className="dash-stack">
            {sorted.map((p) => (
              <div key={p.id} style={{ minHeight: p.type === 'stat' ? 120 : 300 }} className="dash-stack-item">
                <PanelView panel={p} range={activeRange} area={area} dashboardId={editing ? undefined : d.id} editing={editing} onEdit={() => setEditPanel(p)} onRemove={() => patchPanels((ps) => ps.filter((x) => x.id !== p.id))} />
              </div>
            ))}
          </div>
        ) : (
          mounted && (
            <GridLayout
              width={width}
              layout={layout}
              gridConfig={{ cols: 12, rowHeight, margin: [16, 16], containerPadding: [0, 0] }}
              dragConfig={{ enabled: editing, handle: '.dash-panel-head', cancel: 'button' }}
              resizeConfig={{ enabled: editing, handles: ['se'] }}
              onLayoutChange={(l) => {
                if (!editing) return;
                patchPanels((ps) =>
                  ps.map((p) => {
                    const it = l.find((x) => x.i === p.id);
                    return it ? { ...p, x: it.x, y: it.y, w: it.w, h: it.h } : p;
                  }),
                );
              }}
            >
              {d.panels.map((p) => (
                <div key={p.id}>
                  <PanelView
                    panel={p}
                    range={activeRange}
                    area={area}
                    dashboardId={editing && !samePanel(p, q.data!.panels) ? undefined : d.id}
                    editing={editing}
                    onEdit={() => setEditPanel(p)}
                    onRemove={() => patchPanels((ps) => ps.filter((x) => x.id !== p.id))}
                  />
                </div>
              ))}
            </GridLayout>
          )
        )}
      </div>
      {editing && q.data!.mine && !q.data!.appDefault && (
        <p className="dash-danger">
          <button type="button" className="btn danger small" onClick={() => window.confirm('Dashboard löschen?') && remove.mutate()}>
            Dashboard löschen
          </button>
        </p>
      )}
      {editPanel && (
        <PanelEditor
          panel={editPanel}
          range={activeRange}
          canSql={can.sql}
          onClose={() => setEditPanel(null)}
          onSave={(p) => patchPanels((ps) => (ps.some((x) => x.id === p.id) ? ps.map((x) => (x.id === p.id ? p : x)) : [...ps, p]))}
        />
      )}
      {settings && draft && (
        <ShareDialog
          value={draft}
          roles={list.data?.roles ?? []}
          onClose={() => setSettings(false)}
          onSave={(v) => setDraft({ ...draft, ...v })}
        />
      )}
    </div>
  );
}

/** Breite des Rasters messen (auch wenn es erst nach dem Laden erscheint) */
function useWidth() {
  const [width, setWidth] = useState(0);
  const obs = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    obs.current?.disconnect();
    if (!el) return;
    obs.current = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    obs.current.observe(el);
  }, []);
  return { width, ref, mounted: width > 0 };
}

/** Panel unverändert gegenüber dem gespeicherten Stand? (dann reicht die gespeicherte Abfrage) */
function samePanel(p: Panel, saved: Panel[]) {
  const s = saved.find((x) => x.id === p.id);
  return !!s && JSON.stringify({ ...s, x: 0, y: 0, w: 0, h: 0 }) === JSON.stringify({ ...p, x: 0, y: 0, w: 0, h: 0 });
}

function ShareDialog(props: { value: Dashboard; roles: { id: number; name: string }[]; onClose: () => void; onSave: (v: Pick<Dashboard, 'description' | 'visibility' | 'roleIds'>) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [v, setV] = useState({ description: props.value.description, visibility: props.value.visibility, roleIds: props.value.roleIds });
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="dlg" onClose={props.onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave(v);
          ref.current?.close();
        }}
      >
        <h2 className="dlg-title">Beschreibung und Freigabe</h2>
        <label className="pe-row">
          <span>Beschreibung</span>
          <input value={v.description ?? ''} onChange={(e) => setV({ ...v, description: e.target.value || null })} maxLength={500} />
        </label>
        {props.value.appDefault ? (
          <p className="muted">Übersicht der App „{props.value.app}“ – sehen alle, die die App sehen. Jedes Panel zeigt nur, was die Person lesen darf.</p>
        ) : (
          <fieldset className="pe-fieldset">
            <legend>Wer sieht das Dashboard?</legend>
            {(
              [
                ['private', 'Nur ich'],
                ['roles', 'Ich und diese Rollen'],
                ['all', 'Alle'],
              ] as const
            ).map(([k, l]) => (
              <label key={k} className="pe-check">
                <input type="radio" name="vis" checked={v.visibility === k} onChange={() => setV({ ...v, visibility: k })} /> {l}
              </label>
            ))}
            {v.visibility === 'roles' && (
              <div className="pe-roles">
                {props.roles.map((r) => (
                  <label key={r.id} className="pe-check">
                    <input
                      type="checkbox"
                      checked={v.roleIds.includes(r.id)}
                      onChange={(e) => setV({ ...v, roleIds: e.target.checked ? [...v.roleIds, r.id] : v.roleIds.filter((x) => x !== r.id) })}
                    />
                    {r.name}
                  </label>
                ))}
              </div>
            )}
            <p className="pe-help">Panels ohne Code zeigen jeder Person nur, was sie lesen darf. SQL-Panels zeigen allen dasselbe – nur mit Bedacht teilen.</p>
          </fieldset>
        )}
        <div className="dlg-actions">
          <button type="button" className="btn" onClick={() => ref.current?.close()}>
            Abbrechen
          </button>
          <button className="btn primary">Übernehmen</button>
        </div>
      </form>
    </dialog>
  );
}
