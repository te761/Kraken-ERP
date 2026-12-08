import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ModelMeta } from '../api';
import { useMeta } from '../session';
import { PanelView } from './PanelView';
import { type ModelQuery, type Panel, PANEL_TYPES, type Range } from './types';

export interface SchemaInfo {
  available: boolean;
  reason: string | null;
  macros: [string, string][];
  hidden: string[];
  tables: {
    name: string;
    model: string | null;
    label: string | null;
    app: string | null;
    columns: { name: string; type: string; label: string | null; references: string | null; values?: [string, string][] }[];
  }[];
}

const NUMERIC = ['int', 'decimal', 'money', 'minutes'];
const GROUPABLE = ['selection', 'many2one', 'bool', 'char'];
const DATES = ['date', 'datetime'];

/** Panel bearbeiten: ohne Code (Bereich, Kennzahl, Gruppierung, Zeitraum, Filter) oder SQL; Vorschau unten */
export function PanelEditor(props: { panel: Panel; range: Range; canSql: boolean; onSave: (p: Panel) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [p, setP] = useState<Panel>(props.panel);
  const [preview, setPreview] = useState<Panel>(props.panel);
  const { data: models } = useMeta();
  useEffect(() => ref.current?.showModal(), []);
  // Vorschau nicht bei jedem Tastendruck
  useEffect(() => {
    const t = setTimeout(() => setPreview(p), p.source === 'sql' ? 99999999 : 500);
    return () => clearTimeout(t);
  }, [p]);

  const set = (patch: Partial<Panel>) => setP((x) => ({ ...x, ...patch }));
  const setQ = (patch: Partial<ModelQuery>) => setP((x) => ({ ...x, model: { ...(x.model ?? { model: '', measure: 'count' }), ...patch } }));
  const setO = (patch: Partial<Panel['options']>) => setP((x) => ({ ...x, options: { ...x.options, ...patch } }));
  const def = models?.find((m) => m.name === p.model?.model);
  const fields = (types: string[]) => def?.fields.filter((f) => types.includes(f.type)) ?? [];
  const byApp = useMemo(() => {
    const m = new Map<string, ModelMeta[]>();
    for (const x of models ?? []) if (!x.hideInMenu) m.set(x.app, [...(m.get(x.app) ?? []), x]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b, 'de'));
  }, [models]);
  const sqlAllowed = props.canSql || (props.panel.source === 'sql' && p.sql === props.panel.sql);

  return (
    <dialog ref={ref} className="dlg dlg-wide panel-editor" onClose={props.onClose}>
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave(p);
          ref.current?.close();
        }}
      >
        <h2 className="dlg-title">Panel bearbeiten</h2>
        <div className="pe-grid">
          <div className="pe-form">
            <label className="pe-row">
              <span>Titel</span>
              <input value={p.title} onChange={(e) => set({ title: e.target.value })} maxLength={120} placeholder="z. B. Umsatz je Monat" />
            </label>
            <label className="pe-row">
              <span>Darstellung</span>
              <select value={p.type} onChange={(e) => set({ type: e.target.value as Panel['type'] })}>
                {PANEL_TYPES.map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            {(props.canSql || p.source === 'sql') && (
              <div className="pe-row">
                <span>Daten</span>
                <div className="seg" role="radiogroup" aria-label="Datenquelle">
                  <button type="button" role="radio" aria-checked={p.source === 'model'} className={p.source === 'model' ? 'on' : ''} onClick={() => set({ source: 'model', model: p.model ?? { model: '', measure: 'count' } })}>
                    Ohne Code
                  </button>
                  <button type="button" role="radio" aria-checked={p.source === 'sql'} className={p.source === 'sql' ? 'on' : ''} disabled={!sqlAllowed} onClick={() => set({ source: 'sql', sql: p.sql ?? 'SELECT …' })}>
                    SQL
                  </button>
                </div>
              </div>
            )}

            {p.source === 'model' ? (
              <>
                <label className="pe-row">
                  <span>Bereich</span>
                  <select value={p.model?.model ?? ''} onChange={(e) => setQ({ model: e.target.value, field: undefined, groupBy: undefined, dateField: undefined })} required>
                    <option value="">— wählen —</option>
                    {byApp.map(([app, ms]) => (
                      <optgroup key={app} label={app}>
                        {ms.map((m) => (
                          <option key={m.name} value={m.name}>
                            {m.labelPlural}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                {def && (
                  <>
                    <div className="pe-row">
                      <span>Kennzahl</span>
                      <div className="pe-inline">
                        <select value={p.model!.measure} onChange={(e) => setQ({ measure: e.target.value as ModelQuery['measure'] })} aria-label="Kennzahl">
                          <option value="count">Anzahl</option>
                          <option value="sum">Summe</option>
                          <option value="avg">Durchschnitt</option>
                          <option value="min">Kleinster Wert</option>
                          <option value="max">Größter Wert</option>
                        </select>
                        {(p.model!.measure !== 'count' || p.type === 'list') && (
                          <select value={p.model!.field ?? ''} onChange={(e) => setQ({ field: e.target.value || undefined })} aria-label="Zahlenfeld">
                            <option value="">{p.type === 'list' ? '— kein Wert —' : '— Feld —'}</option>
                            {fields(NUMERIC).map((f) => (
                              <option key={f.key} value={f.key}>
                                {f.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    </div>
                    {p.type !== 'stat' && p.type !== 'list' && (
                      <label className="pe-row">
                        <span>Gruppieren nach</span>
                        <select value={p.model!.groupBy ?? ''} onChange={(e) => setQ({ groupBy: e.target.value || undefined })}>
                          <option value="">— nicht gruppieren —</option>
                          {fields(GROUPABLE).map((f) => (
                            <option key={f.key} value={f.key}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <div className="pe-row">
                      <span>Datum</span>
                      <div className="pe-inline">
                        <select value={p.model!.dateField ?? ''} onChange={(e) => setQ({ dateField: e.target.value || undefined })} aria-label="Datumsfeld">
                          <option value="">— keines —</option>
                          {fields(DATES).map((f) => (
                            <option key={f.key} value={f.key}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                        {(p.type === 'line' || p.type === 'bar') && p.model!.dateField && (
                          <select value={p.model!.interval ?? 'auto'} onChange={(e) => setQ({ interval: e.target.value as ModelQuery['interval'] })} aria-label="Zeitraster">
                            <option value="auto">Raster: passend</option>
                            <option value="day">je Tag</option>
                            <option value="week">je Woche</option>
                            <option value="month">je Monat</option>
                            <option value="quarter">je Quartal</option>
                            <option value="year">je Jahr</option>
                          </select>
                        )}
                      </div>
                    </div>
                    <label className="pe-check">
                      <input type="checkbox" checked={!!p.model!.ignoreRange} onChange={(e) => setQ({ ignoreRange: e.target.checked || undefined })} />
                      Zeitraum des Dashboards nicht anwenden (z. B. offene Posten, kommende Termine)
                    </label>
                    <label className="pe-row">
                      <span>Filter</span>
                      <input value={p.model!.filter ?? ''} onChange={(e) => setQ({ filter: e.target.value || undefined })} placeholder="f.state=posted&f.dueDate__lt={{heute}}" />
                    </label>
                    <p className="pe-help">
                      Wie in der Liste: <code>f.feld=wert</code>, mehrere Werte mit Komma, Bereiche mit <code>__lt</code>/<code>__gte</code>, leer mit <code>=null</code>, Datum <code>{'{{heute}}'}</code>, <code>{'{{heute+30}}'}</code>. Feldnamen:{' '}
                      {def.fields
                        .filter((f) => !f.hidden && ['selection', 'many2one', 'bool', 'date', 'datetime', 'money', 'int'].includes(f.type))
                        .slice(0, 14)
                        .map((f) => f.key)
                        .join(', ')}
                    </p>
                    {p.type === 'list' && (
                      <div className="pe-row">
                        <span>Liste</span>
                        <div className="pe-inline">
                          <select value={p.model!.sort ?? 'desc'} onChange={(e) => setQ({ sort: e.target.value as 'asc' | 'desc' })} aria-label="Reihenfolge">
                            <option value="desc">neueste zuerst</option>
                            <option value="asc">früheste zuerst</option>
                          </select>
                          <input type="number" min={1} max={50} value={p.model!.limit ?? 8} onChange={(e) => setQ({ limit: Number(e.target.value) || undefined })} aria-label="Anzahl" />
                        </div>
                      </div>
                    )}
                  </>
                )}
              </>
            ) : (
              <SqlEditor value={p.sql ?? ''} readOnly={!props.canSql} onChange={(sql) => set({ sql })} onRun={() => setPreview(p)} />
            )}

            <details className="pe-more">
              <summary>Anzeige</summary>
              <label className="pe-row">
                <span>Einheit</span>
                <select value={p.options.unit ?? 'number'} onChange={(e) => setO({ unit: e.target.value as Panel['options']['unit'] })}>
                  <option value="number">Zahl</option>
                  <option value="money">Euro</option>
                  <option value="hours">Stunden</option>
                  <option value="percent">Prozent</option>
                </select>
              </label>
              {p.type === 'stat' && (
                <>
                  <label className="pe-check">
                    <input type="checkbox" checked={!!p.options.compare} onChange={(e) => setO({ compare: e.target.checked || undefined })} />
                    mit dem Zeitraum davor vergleichen
                  </label>
                  <label className="pe-check">
                    <input type="checkbox" checked={!!p.options.lowerIsBetter} onChange={(e) => setO({ lowerIsBetter: e.target.checked || undefined })} />
                    weniger ist besser (z. B. überfällige Posten)
                  </label>
                </>
              )}
              {(p.type === 'bar' || p.type === 'line') && (
                <label className="pe-check">
                  <input type="checkbox" checked={!!p.options.stacked} onChange={(e) => setO({ stacked: e.target.checked || undefined })} />
                  Reihen stapeln
                </label>
              )}
              <label className="pe-row">
                <span>Klick öffnet</span>
                <input value={p.options.link ?? ''} onChange={(e) => setO({ link: e.target.value || undefined })} placeholder="/m/invoice?f.state=posted" />
              </label>
              <label className="pe-row">
                <span>Erklärung</span>
                <input value={p.options.description ?? ''} onChange={(e) => setO({ description: e.target.value || undefined })} maxLength={300} placeholder="erscheint beim Zeigen auf den Titel" />
              </label>
            </details>
          </div>
          {p.source === 'sql' && (
            <label className="pe-check">
              <input type="checkbox" checked={!!p.options.allCompanies} disabled={!sqlAllowed} onChange={(e) => setO({ allCompanies: e.target.checked || undefined })} />
              zeigt alle Unternehmen (ohne <code>company_id = ANY($__companies)</code>) – alle, die das Dashboard sehen, sehen dann die Daten aller Unternehmen
            </label>
          )}
          {p.source === 'sql' && <SchemaBrowser onPick={(t) => set({ sql: `${p.sql ?? ''}${t}` })} />}
        </div>

        <div className="pe-preview">
          <PanelView panel={preview} range={props.range} />
        </div>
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

function SqlEditor(props: { value: string; readOnly: boolean; onChange: (v: string) => void; onRun: () => void }) {
  return (
    <div className="pe-sql">
      <textarea
        value={props.value}
        readOnly={props.readOnly}
        spellCheck={false}
        rows={12}
        aria-label="SQL-Abfrage"
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            props.onRun();
          }
        }}
      />
      <div className="pe-sql-bar">
        <button type="button" className="btn small primary" onClick={props.onRun}>
          Ausführen (Strg+Enter)
        </button>
        <span className="muted">Nur lesend, höchstens 5000 Zeilen, 15 s. Erste Spalte = Beschriftung/Zeit, weitere = Werte.</span>
      </div>
    </div>
  );
}

/** Tabellen und Spalten zum Nachschlagen; Klick fügt den Namen ein */
export function SchemaBrowser({ onPick }: { onPick?: (text: string) => void }) {
  const q = useQuery({ queryKey: ['dashboard-schema'], queryFn: () => api<SchemaInfo>('/dashboards/schema'), staleTime: 300_000 });
  const [term, setTerm] = useState('');
  const t = term.trim().toLowerCase();
  const tables = (q.data?.tables ?? []).filter(
    (x) => !t || x.name.includes(t) || x.label?.toLowerCase().includes(t) || x.columns.some((c) => c.name.includes(t) || c.label?.toLowerCase().includes(t)),
  );
  return (
    <aside className="schema-browser" aria-label="Datenmodell">
      <input type="search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Tabelle oder Feld suchen …" aria-label="Datenmodell durchsuchen" />
      {q.data && !q.data.available && <p className="banner error">{q.data.reason}</p>}
      {q.data && (
        <details className="schema-macros">
          <summary>Platzhalter</summary>
          <dl>
            {q.data.macros.map(([k, v]) => (
              <div key={k}>
                <dt>
                  <button type="button" className="link-btn" onClick={() => onPick?.(k.split(' ')[0].replace('(spalte)', '()'))}>
                    <code>{k}</code>
                  </button>
                </dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      <ul className="schema-tables">
        {tables.slice(0, 60).map((x) => (
          <li key={x.name}>
            <details open={!!t && tables.length <= 3}>
              <summary>
                <code>{x.name}</code> {x.label && <span className="muted">{x.label}</span>}
              </summary>
              <ul>
                {x.columns
                  .filter((c) => !t || x.name.includes(t) || x.label?.toLowerCase().includes(t) || c.name.includes(t) || c.label?.toLowerCase().includes(t))
                  .map((c) => (
                    <li key={c.name}>
                      <button type="button" className="link-btn" onClick={() => onPick?.(`${x.name}.${c.name}`)} title={c.values ? c.values.map(([k, l]) => `${k} = ${l}`).join(', ') : undefined}>
                        <code>{c.name}</code>
                      </button>
                      <span className="muted">
                        {c.label ?? ''} <small>{c.type}</small>
                        {c.references && <small> → {c.references}</small>}
                      </span>
                    </li>
                  ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
    </aside>
  );
}
