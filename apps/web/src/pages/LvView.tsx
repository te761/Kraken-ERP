import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api, download, openPdf } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Leistungsverzeichnis eines Angebots: Titel, Positionen und Hinweise mit Ordnungszahl, Zwischensummen und Zusammenstellung.
 * Einheitspreise lassen sich direkt eintragen (Enter springt zur nächsten Position) – gedacht für eingelesene
 * GAEB-Leistungsverzeichnisse mit vielen Positionen. Gliederung und Summen rechnet die API (billing/structure.ts).
 */
interface Row {
  kind: 'section' | 'item' | 'note' | 'sum';
  oz: string;
  depth: number;
  sum: number | null;
  id: number;
  description: string;
  longText: string | null;
  quantity: string;
  uom: string | null;
  unitPrice: string;
  discount: string;
  subtotal: string | null;
  optional: boolean;
  provis: string | null;
}
interface Lv {
  order: { id: number; number: string | null; name: string | null; state: string; partner: string | null; amountUntaxed: string; gaeb: { phase: string; version: string; file: string | null; project: string | null } | null };
  canEdit: boolean;
  stats: { items: number; unpriced: number };
  rows: Row[];
  top: { oz: string; description: string; sum: number }[];
}

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const qty = (s: string) => Number(s).toLocaleString('de-DE', { maximumFractionDigits: 2 });
/** Eingabe wie „1.234,50“ oder „1234.5“ → „1234.50“; leer/ungültig → null */
export function parsePrice(text: string): string | null {
  const t = text.replace(/\s|€/g, '');
  if (!t) return '0.00';
  const normal = t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t;
  if (!/^-?\d+(\.\d+)?$/.test(normal)) return null;
  return Number(normal).toFixed(2);
}

const STATE: Record<string, string> = { draft: 'Angebot', sent: 'Angebot versendet', confirmed: 'Beauftragt', done: 'Abgeschlossen', cancel: 'Storniert' };

export function LvView() {
  const { id } = useParams();
  const qc = useQueryClient();
  const location = useLocation();
  const [flash, setFlash] = useState<string | null>((location.state as { flash?: string } | null)?.flash ?? null);
  const [error, setError] = useState<string | null>(null);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [longTexts, setLongTexts] = useState(false);
  const q = useQuery({ queryKey: ['lv', id], queryFn: () => api<Lv>(`/sale-orders/${id}/lv`) });
  const d = q.data;
  const inputs = useRef(new Map<number, HTMLInputElement>());

  const rows = useMemo(() => {
    if (!d) return [];
    if (!onlyOpen) return d.rows;
    return d.rows.filter((r) => r.kind === 'item' && Number(r.unitPrice) === 0);
  }, [d, onlyOpen]);
  const itemIds = rows.filter((r) => r.kind === 'item').map((r) => r.id);

  async function save(r: Row, text: string) {
    const price = parsePrice(text);
    if (price === null) {
      setError(`Pos. ${r.oz}: „${text}“ ist kein Preis`);
      return false;
    }
    if (price === Number(r.unitPrice).toFixed(2)) return true;
    try {
      await api(`/models/sale_order_line/${r.id}`, { method: 'PATCH', body: { unitPrice: price } });
      setError(null);
      await qc.invalidateQueries({ queryKey: ['lv', id] });
      qc.invalidateQueries({ queryKey: ['record', 'sale_order'] });
      qc.invalidateQueries({ queryKey: ['list', 'sale_order_line'] });
      return true;
    } catch (e) {
      setError(`Pos. ${r.oz}: ${(e as Error).message}`);
      return false;
    }
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>, r: Row) {
    if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const step = e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey) ? -1 : 1;
    const next = itemIds[itemIds.indexOf(r.id) + step];
    // speichern passiert beim Verlassen des Felds (blur)
    if (next) inputs.current.get(next)?.focus();
    else e.currentTarget.blur();
  }

  async function exportX84() {
    try {
      const res = await api<{ message: string; download?: number }>(`/models/sale_order/${id}/actions/gaebExport`, { method: 'POST', body: {} });
      if (res.download) await download(`/attachments/${res.download}`);
      setFlash(res.message);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const o = d?.order;
  const title = o ? `Leistungsverzeichnis ${o.number ?? ''}` : 'Leistungsverzeichnis';
  return (
    <div className="page page-wide lv">
      <PageHead
        icon="file-text"
        app="Faktura"
        crumbs={[{ label: 'Aufträge', to: '/m/sale_order' }, ...(o ? [{ label: o.number ?? `#${o.id}`, to: `/m/sale_order/${o.id}` }] : []), { label: 'Leistungsverzeichnis' }]}
        title={title}
        sub={o && [o.name, o.partner, STATE[o.state] ?? o.state, o.gaeb && `GAEB X${o.gaeb.phase} (DA XML ${o.gaeb.version})${o.gaeb.file ? ` aus ${o.gaeb.file}` : ''}`].filter(Boolean).join(' · ')}
      >
        {o && (
          <>
            <Link className="btn" to={`/m/sale_order/${o.id}`}>
              Auftrag öffnen
            </Link>
            <button type="button" className="btn" onClick={() => openPdf(`/models/sale_order/${o.id}/pdf`).catch((e) => setError((e as Error).message))}>
              PDF
            </button>
            {['draft', 'sent'].includes(o.state) && (
              <button type="button" className="btn primary" onClick={exportX84}>
                GAEB-Angebot (X84)
              </button>
            )}
          </>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {flash && (
        <p className="banner" role="status">
          {flash}
        </p>
      )}
      {error && (
        <p className="banner error" role="alert">
          {error}
        </p>
      )}
      {d && (
        <>
          <div className="lv-bar">
            <span>
              <strong>{d.stats.items}</strong> Positionen
              {d.stats.unpriced > 0 ? (
                <>
                  , <strong className="lv-open">{d.stats.unpriced}</strong> ohne Preis
                </>
              ) : (
                ', alle mit Preis'
              )}
            </span>
            <label>
              <input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /> Nur Positionen ohne Preis
            </label>
            <label>
              <input type="checkbox" checked={longTexts} onChange={(e) => setLongTexts(e.target.checked)} /> Langtexte zeigen
            </label>
            <span className="lv-total">
              Summe netto <strong>{eur(Number(d.order.amountUntaxed))}</strong>
            </span>
          </div>
          {!d.canEdit && <p className="muted">Preise sind nur im Angebot änderbar (Status Angebot oder versendet) und mit dem Recht, Auftragspositionen zu bearbeiten.</p>}
          {d.rows.length === 0 ? (
            <p className="muted">
              Noch keine Positionen. GAEB-Datei (.X83) am Auftrag unter „Fotos und Dateien“ hinzufügen und „GAEB-LV einlesen“ wählen – oder Positionen und Überschriften am Auftrag anlegen.
            </p>
          ) : (
            <div className="table-wrap">
              <table className="lv-table">
                <thead>
                  <tr>
                    <th>OZ</th>
                    <th>Kurztext</th>
                    <th className="right">Menge</th>
                    <th>Einheit</th>
                    <th className="right">Einheitspreis</th>
                    <th className="right">Gesamtbetrag</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) =>
                    r.kind === 'section' ? (
                      <tr key={`s${r.id}`} className={`lv-section lv-d${Math.min(r.depth, 3)}`}>
                        <td>{r.oz}</td>
                        <td colSpan={4}>{r.description}</td>
                        <td className="right num">{eur(r.sum ?? 0)}</td>
                      </tr>
                    ) : r.kind === 'sum' ? (
                      <tr key={`e${r.id}`} className="lv-sum">
                        <td />
                        <td colSpan={4} className="right">
                          Summe {r.oz} {r.description}
                        </td>
                        <td className="right num">{eur(r.sum ?? 0)}</td>
                      </tr>
                    ) : r.kind === 'note' ? (
                      <tr key={`n${r.id}`} className="lv-note">
                        <td>{r.oz}</td>
                        <td colSpan={5}>
                          {r.description}
                          {longTexts && r.longText && <div className="lv-long">{r.longText}</div>}
                        </td>
                      </tr>
                    ) : (
                      <tr key={`i${r.id}`} className={r.optional ? 'lv-optional' : undefined}>
                        <td className="lv-oz">{r.oz}</td>
                        <td>
                          <Link to={`/m/sale_order_line/${r.id}`}>{r.description}</Link>
                          {r.optional && <span className="badge">{r.provis ? 'Bedarfsposition' : 'Wahlposition'} – nicht in der Summe</span>}
                          {longTexts && r.longText && <div className="lv-long">{r.longText}</div>}
                        </td>
                        <td className="right num">{qty(r.quantity)}</td>
                        <td>{r.uom ?? ''}</td>
                        <td className="right">
                          {d.canEdit ? (
                            <PriceInput
                              row={r}
                              register={(el) => (el ? inputs.current.set(r.id, el) : inputs.current.delete(r.id))}
                              onSave={(t) => save(r, t)}
                              onKey={(e) => onKey(e, r)}
                            />
                          ) : (
                            <span className="num">{eur(Number(r.unitPrice))}</span>
                          )}
                          {Number(r.discount) > 0 && <small className="muted"> −{Number(r.discount).toLocaleString('de-DE')} %</small>}
                        </td>
                        <td className={`right num${r.optional ? ' muted' : ''}`}>{r.optional ? `(${eur(Number(r.subtotal ?? 0))})` : eur(Number(r.subtotal ?? 0))}</td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
          )}
          {d.top.length > 1 && !onlyOpen && (
            <section className="lv-summary">
              <h2>Zusammenstellung</h2>
              <table>
                <tbody>
                  {d.top.map((t) => (
                    <tr key={t.oz}>
                      <td>{t.oz}</td>
                      <td>{t.description}</td>
                      <td className="right num">{eur(t.sum)}</td>
                    </tr>
                  ))}
                  <tr className="lv-sum">
                    <td />
                    <td>Summe netto</td>
                    <td className="right num">{eur(Number(d.order.amountUntaxed))}</td>
                  </tr>
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </div>
  );
}

/** Preisfeld: zeigt den Preis deutsch formatiert, speichert beim Verlassen; rot, solange er ungültig ist */
function PriceInput(props: { row: Row; register: (el: HTMLInputElement | null) => void; onSave: (text: string) => Promise<boolean>; onKey: (e: KeyboardEvent<HTMLInputElement>) => void }) {
  const shown = (v: string) => (Number(v) === 0 ? '' : Number(v).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const [text, setText] = useState(shown(props.row.unitPrice));
  const [bad, setBad] = useState(false);
  useEffect(() => setText(shown(props.row.unitPrice)), [props.row.unitPrice]);
  return (
    <input
      ref={props.register}
      className={`lv-price${bad ? ' invalid' : ''}`}
      inputMode="decimal"
      aria-label={`Einheitspreis Pos. ${props.row.oz}`}
      placeholder="0,00"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onKeyDown={props.onKey}
      onBlur={async () => setBad(!(await props.onSave(text)))}
    />
  );
}
