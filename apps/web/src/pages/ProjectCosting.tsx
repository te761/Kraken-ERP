import { useQuery } from '@tanstack/react-query';
import { useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';
import { useMeta, useModel } from '../session';

/**
 * Nachkalkulation: was ein Projekt einbringt – Erlöse aus gebuchten Rechnungen gegen Lohn, Material, Fremdleistungen
 * und Spesen. Übersicht aller Projekte (gefiltert wie die Projektliste) und Einzelansicht mit den Belegen.
 * Berechnung und Regeln: apps/api/src/projects/costing.ts
 */
interface Summary {
  orderValue: number;
  unbilled: number;
  approvedMeasurements: number;
  revenue: number;
  labour: number;
  bonus: number;
  material: number;
  vendor: number;
  expenses: number;
  costs: number;
  result: number;
  margin: number | null;
  hours: number;
  unclockedHours: number;
  plannedHours: number;
  commitments: number;
}
interface Head {
  id: number;
  name: string;
  code: string | null;
  state: string;
  partner: string | null;
  partnerId: number | null;
  businessArea: string | null;
  manager: string | null;
  startDate: string | null;
  endDate: string | null;
}
type Row = Head & Summary;
interface UnclockedDay {
  employeeId: number;
  name: string;
  day: string;
  start: string;
  end: string;
  hours: number;
  cost: number;
  assignmentId: number;
  /** angefangene Anwesenheit ohne anrechenbare Zeit, z. B. Gehen vergessen */
  attendanceId: number | null;
  holiday: string | null;
}
interface Detail {
  project: Head;
  summary: Summary;
  labour: { employeeId: number; name: string; hours: number; clockedHours: number; bookedHours: number; unclockedHours: number; reportHours: number; plannedHours: number; rate: number | null; ownRate: boolean; cost: number }[];
  unclocked: UnclockedDay[];
  material: { productId: number; name: string; uom: string | null; qty: number; price: number | null; amount: number }[];
  vendor: { billId: number; number: string | null; vendorRef: string | null; date: string | null; partner: string | null; description: string; lines: number; amount: number }[];
  expenses: { kind: string; count: number; amount: number }[];
  invoices: { id: number; name: string; date: string | null; kind: string; type: string; state: string; amount: number }[];
  orders: { id: number; number: string | null; name: string | null; state: string; amount: number; invoiced: number }[];
  commitments: { orderId: number; number: string | null; state: string; partner: string | null; amount: number }[];
  warnings: string[];
}

const STATES: [string, string][] = [
  ['offer', 'Angebot'],
  ['active', 'In Ausführung'],
  ['paused', 'Pausiert'],
  ['done', 'Abgeschlossen'],
  ['cancelled', 'Storniert'],
];
const STATE_LABEL = Object.fromEntries(STATES);
const EXPENSE_KIND: Record<string, string> = {
  meal: 'Verpflegung',
  tariff: 'Auslöse',
  mileage: 'Fahrt mit Privat-Pkw',
  receipt: 'Beleg / Einkauf',
  lodging: 'Übernachtung',
  lodging_flat: 'Übernachtungspauschale',
};
const INVOICE_STATE: Record<string, string> = { posted: 'gebucht', paid: 'bezahlt', cancelled: 'storniert' };
const INVOICE_TYPE: Record<string, string> = { standard: 'Rechnung', down_payment: 'Abschlag', final: 'Schlussrechnung' };
const ORDER_STATE: Record<string, string> = { confirmed: 'beauftragt', done: 'abgeschlossen' };
const PO_STATE: Record<string, string> = { approved: 'freigegeben', sent: 'bestellt', received: 'geliefert' };

const eur0 = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const hrs = (n: number) => `${n.toLocaleString('de-DE', { maximumFractionDigits: 1 })} Std.`;
const pct = (n: number | null) => (n == null ? '—' : `${n.toLocaleString('de-DE', { maximumFractionDigits: 1 })} %`);
const dateDe = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('.') : '—');
const sign = (n: number) => (n < 0 ? 'neg' : undefined);

/** Kostenarten in fester Reihenfolge – die Farbe gehört zur Kostenart, nicht zum Rang */
const PARTS = [
  { key: 'labour', label: 'Lohn' },
  { key: 'bonus', label: 'Leistungsboni' },
  { key: 'material', label: 'Material' },
  { key: 'vendor', label: 'Fremdleistungen' },
  { key: 'expenses', label: 'Spesen' },
] as const;

/* ───────────── Übersicht ───────────── */

type SortKey = 'name' | 'orderValue' | 'revenue' | 'costs' | 'result' | 'margin' | 'hours' | 'unbilled' | 'commitments';
const COLUMNS: { key: SortKey; label: string; title?: string }[] = [
  { key: 'orderValue', label: 'Beauftragt', title: 'Aufträge beauftragt oder abgeschlossen, netto' },
  { key: 'revenue', label: 'Erlöse', title: 'gebuchte Rechnungen netto, Gutschriften abgezogen' },
  { key: 'costs', label: 'Kosten', title: 'Lohn, Leistungsboni, Material, Fremdleistungen, Spesen' },
  { key: 'result', label: 'Ergebnis' },
  { key: 'margin', label: 'Marge', title: 'Ergebnis in % der Erlöse' },
  { key: 'hours', label: 'Stunden' },
  { key: 'unbilled', label: 'Nicht berechnet', title: 'beauftragt, aber noch nicht in Rechnung gestellt' },
  { key: 'commitments', label: 'Obligo', title: 'bestellt, noch nicht als Kosten erfasst – nicht in den Kosten' },
];

export function ProjectCosting() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { data: meta } = useMeta();
  const hasAreas = !!meta?.some((m) => m.name === 'business_area');
  const state = params.get('state') ?? 'active';
  const area = params.get('area') ?? '';
  const [search, setSearch] = useState(params.get('q') ?? '');
  const q = useDeferredValue(search.trim());
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'name', desc: false });

  const set = (k: string, v: string, fallback = '') => {
    const next = new URLSearchParams(params);
    if (v === fallback) next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true });
  };

  const query = new URLSearchParams();
  if (state) query.set('f.state', state);
  if (area) query.set('f.businessAreaId', area);
  if (q) query.set('q', q);
  const list = useQuery({
    queryKey: ['project-costing', query.toString()],
    queryFn: () => api<{ items: Row[]; total: number; truncated: boolean }>(`/projects/costing?${query}`),
    placeholderData: (prev) => prev,
  });
  const areas = useQuery({
    queryKey: ['business-areas'],
    queryFn: () => api<{ items: { id: number; name: string }[] }>('/models/business_area?limit=200'),
    enabled: hasAreas,
  });

  const items = useMemo(() => {
    const xs = [...(list.data?.items ?? [])];
    const dir = sort.desc ? -1 : 1;
    xs.sort((a, b) => {
      if (sort.key === 'name') return a.name.localeCompare(b.name, 'de') * dir;
      const av = a[sort.key] ?? -Infinity;
      const bv = b[sort.key] ?? -Infinity;
      return (av - bv) * dir || a.name.localeCompare(b.name, 'de');
    });
    return xs;
  }, [list.data, sort]);
  const total = (k: keyof Summary) => items.reduce((s, r) => s + ((r[k] as number) ?? 0), 0);
  const totalRevenue = total('revenue');
  const totalResult = total('result');

  const head = (key: SortKey, label: string, title?: string, right = true) => (
    <th key={key} className={right ? 'right' : undefined} title={title} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button type="button" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : key !== 'name' })}>
        {label}
        <span className="sort-mark" aria-hidden>
          {sort.key === key ? (sort.desc ? '▼' : '▲') : ''}
        </span>
      </button>
    </th>
  );

  return (
    <div className="page page-wide costing">
      <PageHead icon="chart" app="Projekte" title="Nachkalkulation" sub="Erlöse, Kosten und Ergebnis je Projekt – aus gebuchten Belegen">
        <label className="sr-only" htmlFor="costing-state">
          Status
        </label>
        <select id="costing-state" value={state} onChange={(e) => set('state', e.target.value, 'active')}>
          <option value="">Alle Status</option>
          {STATES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        {hasAreas && (
          <>
            <label className="sr-only" htmlFor="costing-area">
              Geschäftsbereich
            </label>
            <select id="costing-area" value={area} onChange={(e) => set('area', e.target.value)}>
              <option value="">Alle Geschäftsbereiche</option>
              {areas.data?.items.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </>
        )}
        <input
          type="search"
          placeholder="Projekt, Nummer, Auftraggeber …"
          aria-label="Projekte suchen"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            set('q', e.target.value.trim());
          }}
        />
      </PageHead>
      {list.isError && <p className="banner error">{(list.error as Error).message}</p>}
      {list.data?.truncated && (
        <p className="banner warn">
          Es passen {list.data.total} Projekte – gerechnet sind die ersten {list.data.items.length}. Bitte Status, Geschäftsbereich oder Suche enger stellen.
        </p>
      )}
      {list.data && items.length === 0 && <p className="muted">Keine Projekte zu diesem Filter.</p>}
      {items.length > 0 && (
        <div className={`cost-table-wrap${list.isFetching ? ' busy' : ''}`}>
          <table className="grid cost-table">
            <thead>
              <tr>
                {head('name', 'Projekt', undefined, false)}
                <th className="plain">Status</th>
                {COLUMNS.map((c) => head(c.key, c.label, c.title))}
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} onClick={() => navigate(`/projekte/nachkalkulation/${r.id}`)}>
                  <td>
                    <Link to={`/projekte/nachkalkulation/${r.id}`} onClick={(e) => e.stopPropagation()}>
                      <strong>{r.name}</strong>
                    </Link>
                    {r.code && <small className="muted"> {r.code}</small>}
                    {r.partner && <small className="cost-sub">{r.partner}</small>}
                  </td>
                  <td>{STATE_LABEL[r.state] ?? r.state}</td>
                  <td className="right num">{r.orderValue ? eur0(r.orderValue) : '—'}</td>
                  <td className="right num">{r.revenue ? eur0(r.revenue) : '—'}</td>
                  <td className="right num" title={PARTS.map((p) => `${p.label} ${eur(r[p.key])}`).join(' · ')}>
                    {r.costs ? eur0(r.costs) : '—'}
                  </td>
                  <td className={`right num strong ${sign(r.result) ?? ''}`}>{r.revenue || r.costs ? eur0(r.result) : '—'}</td>
                  <td className={`right num ${r.margin != null && r.margin < 0 ? 'neg' : ''}`}>{pct(r.margin)}</td>
                  <td className="right num">
                    {r.hours ? hrs(r.hours) : '—'}
                    {r.unclockedHours > 0 && <small className="cost-sub">{hrs(r.unclockedHours)} ohne Stempelung</small>}
                  </td>
                  <td className="right num">{r.unbilled ? eur0(r.unbilled) : '—'}</td>
                  <td className="right num">{r.commitments ? eur0(r.commitments) : '—'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Summe ({items.length})</td>
                <td />
                <td className="right num">{eur0(total('orderValue'))}</td>
                <td className="right num">{eur0(totalRevenue)}</td>
                <td className="right num">{eur0(total('costs'))}</td>
                <td className={`right num ${sign(totalResult) ?? ''}`}>{eur0(totalResult)}</td>
                <td className="right num">{totalRevenue ? pct(Math.round((totalResult / totalRevenue) * 1000) / 10) : '—'}</td>
                <td className="right num">{hrs(total('hours'))}</td>
                <td className="right num">{eur0(total('unbilled'))}</td>
                <td className="right num">{eur0(total('commitments'))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <Rules />
    </div>
  );
}

/* ───────────── Einzelprojekt ───────────── */

export function ProjectCostingDetail() {
  const { id } = useParams();
  const q = useQuery({ queryKey: ['project-costing', id], queryFn: () => api<Detail>(`/projects/${id}/costing`) });
  const d = q.data;
  const s = d?.summary;
  const p = d?.project;
  return (
    <div className="page page-wide costing">
      <PageHead
        icon="chart"
        app="Projekte"
        crumbs={[{ label: 'Projekte', to: '/m/project' }, { label: 'Nachkalkulation', to: '/projekte/nachkalkulation' }, { label: p?.name ?? '…' }]}
        title={p ? `Nachkalkulation ${p.name}` : 'Nachkalkulation'}
        sub={p && [p.code, p.partner, STATE_LABEL[p.state] ?? p.state, p.businessArea, p.manager && `Leitung: ${p.manager}`].filter(Boolean).join(' · ')}
      >
        {p && (
          <Link className="btn" to={`/m/project/${p.id}`}>
            Projekt öffnen
          </Link>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && s && (
        <>
          {d.warnings.length > 0 && (
            <div className="banner warn" role="note">
              {d.warnings.length === 1 ? (
                d.warnings[0]
              ) : (
                <ul className="cost-warnings">
                  {d.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="cost-tiles">
            <Tile label="Erlöse" value={eur0(s.revenue)} note="gebuchte Rechnungen netto" />
            <Tile label="Kosten" value={eur0(s.costs)} note={`davon Lohn ${eur0(s.labour + s.bonus)}`} />
            <Tile label="Ergebnis" value={eur0(s.result)} note={s.result < 0 ? 'Verlust' : s.result > 0 ? 'Gewinn' : undefined} tone={sign(s.result)} />
            <Tile label="Marge" value={pct(s.margin)} note={s.margin == null ? 'noch keine Erlöse' : 'Ergebnis in % der Erlöse'} tone={s.margin != null && s.margin < 0 ? 'neg' : undefined} />
          </div>
          <div className="cost-tiles small">
            <Tile label="Beauftragt" value={eur0(s.orderValue)} />
            <Tile label="Noch nicht berechnet" value={eur0(s.unbilled)} note={s.approvedMeasurements ? `davon ${eur0(s.approvedMeasurements)} freigegebene Aufmaße` : undefined} />
            <Tile label="Stunden" value={hrs(s.hours)} note={s.plannedHours > s.hours ? `${hrs(s.plannedHours)} geplant` : undefined} />
            <Tile label="Obligo" value={eur0(s.commitments)} note="bestellt, noch nicht in den Kosten" />
          </div>

          <div className="cost-cols">
            <Section title="Kosten nach Art">
              <CostSplit s={s} />
            </Section>
            <Section title="Rechnungen" empty={!d.invoices.length && 'Noch keine gebuchte Rechnung.'}>
              <table className="cost-list">
                <tbody>
                  {d.invoices.map((i) => (
                    <tr key={i.id}>
                      <td>
                        <Link to={`/m/invoice/${i.id}`}>{i.name}</Link>
                        <small className="cost-sub">
                          {dateDe(i.date)} · {i.kind === 'credit_note' ? 'Gutschrift' : INVOICE_TYPE[i.type] ?? i.type} · {INVOICE_STATE[i.state] ?? i.state}
                        </small>
                      </td>
                      <td className={`right num ${sign(i.amount) ?? ''}`}>{eur(i.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </div>

          <Section title="Lohn je Mitarbeiter" empty={!d.labour.length && 'Keine Einsätze oder Bautagesberichte auf diesem Projekt.'}>
            <div className="cost-scroll">
              <table className="cost-list">
                <thead>
                  <tr>
                    <th>Mitarbeiter</th>
                    <th className="right" title="gestempelte Arbeitszeit: in der App auf das Projekt gebucht, sonst verteilt auf die Einsätze des Tages">
                      Gestempelt
                    </th>
                    <th className="right" title="vergangene Einsätze ohne Stempelung: geplante Zeit">
                      Ohne Stempelung
                    </th>
                    <th className="right" title="Tage ohne Einsatz: Arbeitszeit laut Bautagesbericht">
                      Bautagesbericht
                    </th>
                    <th className="right">Stunden</th>
                    <th className="right" title="alle Einsätze, auch künftige">
                      Geplant
                    </th>
                    <th className="right">Satz</th>
                    <th className="right">Kosten</th>
                  </tr>
                </thead>
                <tbody>
                  {d.labour.map((l) => (
                    <tr key={l.employeeId}>
                      <td>
                        <Link to={`/m/employee/${l.employeeId}`}>{l.name}</Link>
                      </td>
                      <td className="right num">
                        {l.clockedHours ? hrs(l.clockedHours) : '—'}
                        {l.bookedHours > 0 && <small className="cost-sub">davon {hrs(l.bookedHours)} gebucht</small>}
                      </td>
                      <td className="right num">{l.unclockedHours ? hrs(l.unclockedHours) : '—'}</td>
                      <td className="right num">{l.reportHours ? hrs(l.reportHours) : '—'}</td>
                      <td className="right num strong">{hrs(l.hours)}</td>
                      <td className="right num">{l.plannedHours ? hrs(l.plannedHours) : '—'}</td>
                      <td className="right num">
                        {l.rate == null ? (
                          <span className="neg">fehlt</span>
                        ) : (
                          <>
                            {eur(l.rate)}
                            {!l.ownRate && <small className="cost-sub">Vorgabe</small>}
                          </>
                        )}
                      </td>
                      <td className="right num">{eur(l.cost)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Summe</td>
                    <td colSpan={3} />
                    <td className="right num">{hrs(s.hours)}</td>
                    <td className="right num">{hrs(s.plannedHours)}</td>
                    <td />
                    <td className="right num">{eur(s.labour)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            {s.bonus > 0 && <p className="muted cost-foot">Dazu freigegebene Leistungsboni: {eur(s.bonus)}.</p>}
          </Section>

          {d.unclocked.length > 0 && <UnclockedDays projectId={d.project.id} days={d.unclocked} />}

          <div className="cost-cols">
            <Section title="Material" empty={!d.material.length && 'Kein Material an den Einsatzort gebucht.'}>
              <table className="cost-list">
                <tbody>
                  {d.material.map((m) => (
                    <tr key={m.productId}>
                      <td>
                        <Link to={`/m/product/${m.productId}`}>{m.name}</Link>
                        <small className="cost-sub">
                          {m.qty.toLocaleString('de-DE')} {m.uom ?? ''} × {m.price == null ? 'kein Einkaufspreis' : eur(m.price)}
                        </small>
                      </td>
                      <td className={`right num ${sign(m.amount) ?? ''}`}>{eur(m.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <Section title="Fremdleistungen" empty={!d.vendor.length && 'Keine freigegebene Eingangsrechnung.'}>
              <table className="cost-list">
                <tbody>
                  {d.vendor.map((v) => (
                    <tr key={v.billId}>
                      <td>
                        <Link to={`/m/vendor_bill/${v.billId}`}>{v.partner ?? v.number ?? `Eingangsrechnung ${v.billId}`}</Link>
                        <small className="cost-sub">
                          {[v.vendorRef ?? v.number, dateDe(v.date), v.lines > 1 ? `${v.lines} Positionen` : v.description].filter(Boolean).join(' · ')}
                        </small>
                      </td>
                      <td className="right num">{eur(v.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </div>

          <div className="cost-cols">
            <Section title="Spesen" empty={!d.expenses.length && 'Keine genehmigten Spesen.'}>
              <table className="cost-list">
                <tbody>
                  {d.expenses.map((x) => (
                    <tr key={x.kind}>
                      <td>
                        {EXPENSE_KIND[x.kind] ?? x.kind}
                        <small className="cost-sub">{x.count === 1 ? '1 Beleg' : `${x.count} Belege`}</small>
                      </td>
                      <td className="right num">{eur(x.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <Section title="Obligo" empty={!d.commitments.length && 'Nichts offen bestellt.'}>
              <table className="cost-list">
                <tbody>
                  {d.commitments.map((c) => (
                    <tr key={c.orderId}>
                      <td>
                        <Link to={`/m/purchase_order/${c.orderId}`}>{c.number ?? `Bestellung ${c.orderId}`}</Link>
                        <small className="cost-sub">{[c.partner, PO_STATE[c.state] ?? c.state].filter(Boolean).join(' · ')}</small>
                      </td>
                      <td className="right num">{eur(c.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </div>

          <Section title="Aufträge" empty={!d.orders.length && 'Kein beauftragter Auftrag.'}>
            <table className="cost-list">
              <thead>
                <tr>
                  <th>Auftrag</th>
                  <th className="right">Beauftragt</th>
                  <th className="right">Berechnet</th>
                  <th className="right">Offen</th>
                </tr>
              </thead>
              <tbody>
                {d.orders.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/m/sale_order/${o.id}`}>{[o.number, o.name].filter(Boolean).join(' – ') || `Auftrag ${o.id}`}</Link>
                      <small className="cost-sub">{ORDER_STATE[o.state] ?? o.state}</small>
                    </td>
                    <td className="right num">{eur(o.amount)}</td>
                    <td className="right num">{eur(o.invoiced)}</td>
                    <td className="right num">{eur(Math.max(0, o.amount - o.invoiced))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        </>
      )}
      <Rules />
    </div>
  );
}

function Tile({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div className="cost-tile">
      <span className="cost-tile-label">{label}</span>
      <strong className={`cost-tile-value ${tone ?? ''}`}>{value}</strong>
      {note && <span className="cost-tile-note">{note}</span>}
    </div>
  );
}

const weekday = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' });
const clock = (iso: string) => new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' });
const FIRST_DAYS = 10;

/** Tage, an denen mangels Stempelung die geplante Zeit als Lohn zählt: prüfen und gleich berichtigen */
function UnclockedDays({ projectId, days }: { projectId: number; days: UnclockedDay[] }) {
  const [all, setAll] = useState(false);
  const mayAttendance = !!useModel('attendance')?.access.create;
  const mayLeave = !!useModel('leave')?.access.create;
  const mayAssignment = !!useModel('assignment');
  const shown = all ? days : days.slice(0, FIRST_DAYS);
  const sum = (k: 'hours' | 'cost') => days.reduce((a, d) => a + d[k], 0);
  return (
    <Section title={`Tage ohne Stempelung (${days.length})`}>
      <p className="muted cost-intro">
        Hier zählt die geplante Zeit als Lohn. War jemand da, die Zeit nachtragen. War jemand nicht da, eine Abwesenheit eintragen oder den Einsatz ändern.
      </p>
      <div className="cost-scroll" tabIndex={0} role="region" aria-label="Tage ohne Stempelung, seitlich verschiebbar">
        <table className="cost-list cost-days">
          <thead>
            <tr>
              <th>Tag</th>
              <th>Mitarbeiter</th>
              <th className="right">Stunden</th>
              <th className="right">Kosten</th>
              <th>Berichtigen</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((d) => {
              const who = `${d.name}, ${dateDe(d.day)}`;
              const time = new URLSearchParams({ 'default.employeeId': String(d.employeeId), 'default.checkIn': d.start, 'default.checkOut': d.end, 'default.projectId': String(projectId) });
              const leave = new URLSearchParams({ 'default.employeeId': String(d.employeeId), 'default.dateFrom': d.day, 'default.dateTo': d.day });
              return (
                <tr key={`${d.employeeId}-${d.day}`}>
                  <td className="num">
                    {weekday(d.day)} {dateDe(d.day)}
                    <small className="cost-sub">
                      geplant {clock(d.start)}–{clock(d.end)}
                      {d.holiday && ` · Feiertag (${d.holiday})`}
                    </small>
                  </td>
                  <td>{d.name}</td>
                  <td className="right num">{hrs(d.hours)}</td>
                  <td className="right num">{d.cost ? eur(d.cost) : '—'}</td>
                  <td>
                    <span className="cost-fix">
                      {d.attendanceId ? (
                        <Link to={`/m/attendance/${d.attendanceId}`} aria-label={`Anwesenheit prüfen: ${who}`}>
                          Anwesenheit prüfen
                        </Link>
                      ) : (
                        mayAttendance && (
                          <Link to={`/m/attendance/new?${time}`} aria-label={`Zeit nachtragen: ${who}`}>
                            Zeit nachtragen
                          </Link>
                        )
                      )}
                      {mayLeave && (
                        <Link to={`/m/leave/new?${leave}`} aria-label={`Abwesenheit eintragen: ${who}`}>
                          Abwesenheit
                        </Link>
                      )}
                      {mayAssignment && (
                        <Link to={`/m/assignment/${d.assignmentId}`} aria-label={`Einsatz öffnen: ${who}`}>
                          Einsatz
                        </Link>
                      )}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td>Summe</td>
              <td />
              <td className="right num">{hrs(sum('hours'))}</td>
              <td className="right num">{sum('cost') ? eur(sum('cost')) : '—'}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      {days.length > FIRST_DAYS && (
        <button type="button" className="btn small cost-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Weniger anzeigen' : `Alle ${days.length} Tage anzeigen`}
        </button>
      )}
    </Section>
  );
}

function Section({ title, empty, children }: { title: string; empty?: string | false; children: ReactNode }) {
  return (
    <section className="cost-card">
      <h2>{title}</h2>
      {empty ? <p className="muted">{empty}</p> : children}
    </section>
  );
}

/** Kosten nach Art: schmaler Anteilsbalken (ohne Text) über der Liste, die Namen und Beträge trägt */
function CostSplit({ s }: { s: Summary }) {
  const parts = PARTS.map((p, i) => ({ ...p, slot: i + 1, amount: s[p.key] }));
  const positive = parts.filter((p) => p.amount > 0);
  const whole = positive.reduce((a, p) => a + p.amount, 0);
  if (!s.costs && !parts.some((p) => p.amount)) return <p className="muted">Noch keine Kosten erfasst.</p>;
  const share = (n: number) => (whole > 0 && n > 0 ? Math.round((n / whole) * 1000) / 10 : 0);
  return (
    <>
      {whole > 0 && (
        <div className="cost-split" role="img" aria-label={`Kosten nach Art: ${positive.map((p) => `${p.label} ${eur0(p.amount)} (${pct(share(p.amount))})`).join(', ')}`}>
          {positive.map((p) => (
            <span key={p.key} className={`cost-slot-${p.slot}`} style={{ flexGrow: p.amount }} title={`${p.label}: ${eur(p.amount)} (${pct(share(p.amount))})`} />
          ))}
        </div>
      )}
      <table className="cost-list">
        <tbody>
          {parts.map((p) => (
            <tr key={p.key}>
              <td>
                <span className={`cost-swatch cost-slot-${p.slot}`} aria-hidden />
                {p.label}
              </td>
              <td className="right num muted">{p.amount > 0 ? pct(share(p.amount)) : ''}</td>
              <td className={`right num ${sign(p.amount) ?? ''}`}>{eur(p.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Kosten</td>
            <td />
            <td className="right num">{eur(s.costs)}</td>
          </tr>
        </tfoot>
      </table>
    </>
  );
}

function Rules() {
  return (
    <details className="muted cost-rules">
      <summary>So wird gerechnet</summary>
      <ul>
        <li>
          <strong>Erlöse:</strong> gebuchte und bezahlte Rechnungen netto, Gutschriften abgezogen (ein Storno hebt die Rechnung auf). Jede Position zählt beim
          Projekt ihres Auftrags – eine Sammelrechnung verteilt sich so auf mehrere Projekte.
        </li>
        <li>
          <strong>Lohn:</strong> Stunden × Kostensatz (am Mitarbeiter, sonst die Vorgabe am Unternehmen). Gestempelte Arbeitszeit zählt beim Projekt, auf das
          sie in der App gebucht ist; ohne Projekt gestempelte Zeit wird auf die Einsätze des Tages nach ihrer Dauer verteilt – wie im Lohnexport je
          Kostenstelle. Vergangene Einsätze ohne Stempelung zählen mit der geplanten Zeit, Urlaubs- und Krankheitstage nicht. An Tagen ohne Einsatz und ohne
          gebuchte Zeit zählt die Arbeitszeit aus dem Bautagesbericht. Dazu kommen freigegebene Leistungsboni.
        </li>
        <li>
          <strong>Material:</strong> Lagerbewegungen mit Projekt an den Einsatzort oder in den Ausschuss, Rückgaben abgezogen, bewertet mit dem Einkaufspreis des
          Produkts.
        </li>
        <li>
          <strong>Fremdleistungen:</strong> freigegebene und bezahlte Eingangsrechnungen mit Projekt (an der Position oder am Kopf). Ware, die über das Lager kam,
          zählt erst beim Ausgeben als Material.
        </li>
        <li>
          <strong>Spesen:</strong> genehmigte Spesen mit Projekt.
        </li>
        <li>
          <strong>Obligo:</strong> bestellt, aber noch nicht als Kosten erfasst – Lagerware bis zum Wareneingang, alles andere bis zur Eingangsrechnung. Steht
          nur zur Information da und zählt nicht in den Kosten.
        </li>
      </ul>
    </details>
  );
}
