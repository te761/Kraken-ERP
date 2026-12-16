import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Nachbestellen: erreichte Meldebestände, gruppiert wie die Belege, die daraus entstehen – je Lieferant und Lieferort
 * eine Bestellung, je Fahrzeug und Lager eine Nachfüllung (Materialanforderung). Mengen lassen sich vor dem Anlegen ändern.
 * Rechnen und Anlegen: apps/api/src/stock/replenish.ts
 */
interface Line {
  ruleId: number;
  productId: number;
  product: string;
  code: string | null;
  uom: string | null;
  locationId: number;
  location: string;
  onHand: string;
  reserved: string;
  incoming: string;
  forecast: string;
  min: string;
  max: string;
  multiple: string | null;
  qty: string;
  price: string | null;
  amount: number;
  hints: string[];
}
interface Group {
  key: string;
  kind: 'buy' | 'refill';
  title: string;
  supplierId: number | null;
  locationId: number;
  sourceLocationId: number | null;
  blocked: string | null;
  lines: Line[];
  total: number;
}
interface Data {
  groups: Group[];
  can: { buy: boolean; refill: boolean };
}
interface Doc {
  model: 'purchase_order' | 'material_request';
  id: number;
  number: string;
  title: string;
  lines: number;
}

const n3 = (v: string | number | null) => (v == null || v === '' ? '—' : Number(v).toLocaleString('de-DE', { maximumFractionDigits: 3 }));
const eur = (v: number) => v.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const price = (v: string | null) => (v == null ? '—' : Number(v).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 4 }));
/** Eingabe mit Komma oder Punkt; mit Komma sind Punkte Tausendertrennzeichen (wie bei den LV-Preisen) */
const parse = (s: string) => {
  const t = s.trim();
  return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
};
const toInput = (v: string) => Number(v).toLocaleString('de-DE', { maximumFractionDigits: 3, useGrouping: false });

export function Replenish() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['replenish'], queryFn: () => api<Data>('/stock/replenish') });
  // geänderte Mengen und abgewählte Zeilen (je Meldebestand)
  const [qty, setQty] = useState<Record<number, string>>({});
  const [off, setOff] = useState<Set<number>>(new Set());
  const [done, setDone] = useState<{ message: string; docs: Doc[] } | null>(null);
  const create = useMutation({
    mutationFn: (lines: { ruleId: number; qty: number }[]) => api<{ message: string; docs: Doc[] }>('/stock/replenish', { method: 'POST', body: { lines } }),
    onSuccess: (r) => {
      setDone(r);
      setQty({});
      setOff(new Set());
      void qc.invalidateQueries({ queryKey: ['replenish'] });
    },
  });

  const groups = list.data?.groups ?? [];
  const can = (g: Group) => !g.blocked && (g.kind === 'buy' ? list.data?.can.buy : list.data?.can.refill);
  const qtyOf = (l: Line) => qty[l.ruleId] ?? toInput(l.qty);
  const valid = (l: Line) => parse(qtyOf(l)) > 0;
  const picked = (g: Group) => (can(g) ? g.lines.filter((l) => !off.has(l.ruleId) && valid(l)) : []);
  const amount = (l: Line) => (l.price == null || !valid(l) ? 0 : Math.round(parse(qtyOf(l)) * Number(l.price) * 100) / 100);
  const run = (gs: Group[]) => {
    setDone(null);
    create.mutate(gs.flatMap((g) => picked(g).map((l) => ({ ruleId: l.ruleId, qty: parse(qtyOf(l)) }))));
  };
  const allPicked = groups.flatMap(picked);
  const toggle = (id: number) =>
    setOff((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="page page-wide costing replenish">
      <PageHead icon="cart" app="Lager" title="Nachbestellen" sub="Erreichte Meldebestände – je Lieferant eine Bestellung, je Fahrzeug eine Nachfüllung aus dem Lager">
        <Link className="btn" to="/m/stock_reorder_rule">
          Meldebestände
        </Link>
        <button type="button" className="btn primary" disabled={!allPicked.length || create.isPending} onClick={() => run(groups)}>
          Alle ausgewählten anlegen ({allPicked.length})
        </button>
      </PageHead>
      {list.isError && <p className="banner error">{(list.error as Error).message}</p>}
      {create.isError && <p className="banner error">{(create.error as Error).message}</p>}
      {done && (
        <p className="banner ok" role="status">
          {done.message}. Öffnen:{' '}
          {done.docs.map((d, i) => (
            <span key={`${d.model}-${d.id}`}>
              {i > 0 && ', '}
              <Link to={`/m/${d.model}/${d.id}`}>{d.number}</Link>
            </span>
          ))}
        </p>
      )}
      {list.data && !groups.length && (
        <p className="muted">
          Kein Meldebestand erreicht. Meldebestände je Produkt und Lager oder Fahrzeug unter <Link to="/m/stock_reorder_rule">Lager › Meldebestände</Link>.
        </p>
      )}
      {groups.map((g) => {
        const sel = picked(g);
        const total = sel.reduce((s, l) => s + amount(l), 0);
        // Titel der Einkaufsgruppen: „Lieferant – Lieferung an Ort“
        const cut = g.kind === 'buy' && !g.blocked ? g.title.indexOf(' – Lieferung an ') : -1;
        const supplier = cut < 0 ? g.title : g.title.slice(0, cut);
        const to = cut < 0 ? null : g.title.slice(cut + ' – Lieferung an '.length);
        return (
          <section key={g.key} className="replenish-group" aria-labelledby={`rg-${g.key}`}>
            <header>
              <div>
                <span className="replenish-kind">{g.blocked ? 'Nicht bestellbar' : g.kind === 'buy' ? 'Bestellung' : 'Nachfüllen aus dem Lager'}</span>
                <h2 id={`rg-${g.key}`}>
                  {g.supplierId ? <Link to={`/m/partner/${g.supplierId}`}>{supplier}</Link> : supplier}
                  {to && <small className="muted"> Lieferung an {to}</small>}
                </h2>
                {g.blocked && <p className="muted">{g.blocked}</p>}
                {!g.blocked && !can(g) && <p className="muted">Dafür fehlt Ihnen das Recht, {g.kind === 'buy' ? 'Bestellungen' : 'Materialanforderungen'} anzulegen.</p>}
              </div>
              {can(g) && (
                <div className="replenish-actions">
                  {g.kind === 'buy' && <strong className="num">{eur(total)}</strong>}
                  <button type="button" className="btn primary" disabled={!sel.length || create.isPending} onClick={() => run([g])}>
                    {g.kind === 'buy' ? 'Bestellung anlegen' : 'Nachfüllung anlegen'}
                  </button>
                </div>
              )}
            </header>
            <div className="cost-table-wrap">
              <table className="grid cost-table">
                <thead>
                  <tr>
                    <th className="plain rp-sel">
                      <span className="sr-only">Auswählen</span>
                    </th>
                    <th className="plain">Produkt</th>
                    <th className="plain rp-loc">{g.kind === 'refill' ? 'Fahrzeug / Lager' : 'Lieferort'}</th>
                    <th className="plain right rp-n" title="Bestand samt Regalen und Fächern">
                      Bestand
                    </th>
                    <th className="plain right rp-n" title="Bestand − kommissioniert + unterwegs (Bestellungen, Nachfüllungen)">
                      Erwartet
                    </th>
                    <th className="plain right rp-mm">Melde- / Höchstbestand</th>
                    <th className="plain right rp-qty">Menge</th>
                    <th className="plain right rp-money" title={g.kind === 'refill' ? 'Einstandspreis' : 'Lieferantenpreis, sonst Einstandspreis'}>
                      {g.kind === 'refill' ? 'EK-Preis' : 'Preis'}
                    </th>
                    <th className="plain right rp-money">{g.kind === 'refill' ? 'Warenwert' : 'Betrag'}</th>
                  </tr>
                </thead>
                <tbody>
                  {g.lines.map((l) => {
                    const on = can(g) && !off.has(l.ruleId);
                    return (
                      <tr key={l.ruleId} className={on ? undefined : 'muted'}>
                        <td>
                          <input type="checkbox" checked={on} disabled={!can(g)} onChange={() => toggle(l.ruleId)} aria-label={`${l.product} auswählen`} />
                        </td>
                        <td>
                          <Link to={`/m/product/${l.productId}`}>
                            <strong>{l.product}</strong>
                          </Link>
                          {l.code && <small className="muted"> {l.code}</small>}
                          {l.hints.map((h) => (
                            <small key={h} className="cost-sub">
                              {h}
                            </small>
                          ))}
                        </td>
                        <td>{l.location}</td>
                        <td className="right num">{n3(l.onHand)}</td>
                        <td className="right num" title={`Bestand ${n3(l.onHand)} − kommissioniert ${n3(l.reserved)} + unterwegs ${n3(l.incoming)}`}>
                          {n3(l.forecast)}
                        </td>
                        <td className="right num">
                          <Link to={`/m/stock_reorder_rule/${l.ruleId}`} title="Meldebestand bearbeiten">
                            {n3(l.min)} / {n3(l.max)}
                          </Link>
                          {l.multiple && <small className="cost-sub">in Vielfachen von {n3(l.multiple)}</small>}
                        </td>
                        <td className="right">
                          <span className="replenish-qty-cell">
                            <input
                              className="replenish-qty num"
                              inputMode="decimal"
                              value={qtyOf(l)}
                              disabled={!on}
                              aria-label={`Menge ${l.product}`}
                              aria-invalid={!valid(l) || undefined}
                              onChange={(e) => setQty((s) => ({ ...s, [l.ruleId]: e.target.value }))}
                            />
                            <span className="muted">{l.uom ?? ''}</span>
                          </span>
                        </td>
                        <td className="right num">{price(l.price)}</td>
                        <td className="right num">{l.price == null ? '—' : eur(amount(l))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
