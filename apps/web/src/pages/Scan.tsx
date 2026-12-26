import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, ListResult, Rec } from '../api';
import { Combobox } from '../components/Fields';
import { PageHead } from '../components/PageHead';
import { useCameraScanner } from '../scanner';
import { useModel } from '../session';
import { parseNumber } from '../number';

/**
 * Scannen (mobil zuerst): QR-Etikett am Lagerplatz, Barcode am Produkt, Kabelstück- oder Belegnummer.
 * Kamera, Handscanner (tippt wie eine Tastatur und schickt Enter) oder Eintippen – alles landet im selben Feld.
 */
type Mode = 'info' | 'take' | 'move' | 'count';
const MODES: [Mode, string][] = [
  ['info', 'Nachsehen'],
  ['take', 'Entnehmen'],
  ['move', 'Umlagern'],
  ['count', 'Zählen'],
];

interface StockRow {
  locationId: number;
  location: string;
  locationCode: string;
  productId: number;
  product: string;
  productCode: string | null;
  uom: string | null;
  quantity: string;
  free: string;
}
interface Hit {
  model: string;
  id: number;
  label: string;
  title: string;
  record: Rec;
  stock: StockRow[];
}
interface Ref {
  id: number;
  name: string;
  code?: string;
  uom?: string | null;
}

const num = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 3 });
/** getippte Menge für den Server; Ungültiges unverändert, damit er es ablehnt */
const read = (s: string) => parseNumber(s) ?? s;
const qtyText = (v: string | number, uom?: string | null) => `${num.format(Number(v))}${uom ? ` ${uom}` : ''}`;

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`erp.scan.${key}`);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try {
    if (v === null || v === undefined) localStorage.removeItem(`erp.scan.${key}`);
    else localStorage.setItem(`erp.scan.${key}`, JSON.stringify(v));
  } catch {
    /* privater Modus – dann eben ohne Merken */
  }
}

export function Scan() {
  const qc = useQueryClient();
  const moveDef = useModel('stock_move');
  const inventoryDef = useModel('stock_inventory');
  const [mode, setModeState] = useState<Mode>(() => load<Mode>('mode', 'info'));
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [hit, setHit] = useState<Hit | null>(null);
  const [from, setFromState] = useState<Ref | null>(() => load<Ref | null>('from', null));
  const [fromStock, setFromStock] = useState<StockRow[]>([]);
  const [product, setProduct] = useState<Ref | null>(null);
  const [to, setTo] = useState<Ref | null>(null);
  const [qty, setQty] = useState('');
  const [task, setTask] = useState<Ref | null>(null);
  const [piece, setPiece] = useState<Rec | null>(null);
  const [inventoryId, setInventoryId] = useState<number | null>(() => load<number | null>('inventory', null));
  const [countLoc, setCountLoc] = useState<Ref | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const qtyInput = useRef<HTMLInputElement>(null);

  const setMode = (m: Mode) => {
    setModeState(m);
    save('mode', m);
    setMsg(null);
    setTo(null);
    setPiece(null);
  };
  const setFrom = (r: Ref | null, stock: StockRow[] = []) => {
    setFromState(r);
    setFromStock(stock);
    save('from', r);
  };

  // Ziele für Entnahmen: Verbrauch auf der Baustelle oder Ausschuss
  const sinks = useQuery({
    queryKey: ['list', 'stock_location', 'scan-sinks'],
    queryFn: () => api<ListResult>('/models/stock_location?f.kind=site,scrap&limit=50&sort=id'),
    enabled: !!moveDef,
  });
  const [sinkId, setSinkId] = useState<number | null>(null);
  const sink = sinkId ?? (sinks.data?.items.find((l) => l.kind === 'site')?.id as number | undefined) ?? null;

  const inventories = useQuery({
    queryKey: ['list', 'stock_inventory', 'scan-running'],
    queryFn: () => api<ListResult>('/models/stock_inventory?f.state=counting&limit=50'),
    enabled: !!inventoryDef,
  });
  const running = inventories.data?.items ?? [];
  const inventory = running.find((i) => i.id === inventoryId) ?? (running.length === 1 ? running[0] : undefined);

  const counted = useQuery({
    queryKey: ['list', 'stock_inventory_line', 'scan', inventory?.id, countLoc?.id],
    queryFn: () => api<ListResult>(`/models/stock_inventory_line?f.inventoryId=${inventory!.id}&f.locationId=${countLoc!.id}&limit=200`),
    enabled: mode === 'count' && !!inventory && !!countLoc,
  });

  // Nach einem Wechsel des Platzes dessen Bestand frisch holen (z. B. nach dem Neuladen der Seite)
  useEffect(() => {
    if (from?.code && !fromStock.length) {
      api<Hit>(`/scan?code=${encodeURIComponent(from.code)}`)
        .then((h) => h.model === 'stock_location' && setFromStock(h.stock))
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from?.id]);

  async function lookup(raw: string) {
    const c = raw.trim();
    if (!c) return;
    setBusy(true);
    setMsg(null);
    try {
      const h = await api<Hit>(`/scan?code=${encodeURIComponent(c)}`);
      route(h);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
      setCode('');
    }
  }

  const camera = useCameraScanner((c) => void lookup(c));

  function asRef(h: Hit): Ref {
    return { id: h.id, name: h.title, code: (h.record.barcode as string) || (h.record.defaultCode as string) || undefined };
  }

  /** Gescannten Datensatz in den passenden Schritt des Modus einsetzen */
  function route(h: Hit) {
    setHit(h);
    if (h.model === 'stock_inventory' && h.record.state === 'counting') {
      setMode('count');
      setInventoryId(h.id);
      save('inventory', h.id);
      return;
    }
    if (mode === 'take' || mode === 'move') {
      if (h.model === 'stock_location') {
        // dasselbe Etikett noch einmal im Bild: nichts zurücksetzen, nur den Bestand auffrischen
        if (from?.id === h.id) {
          setFromStock(h.stock);
          return;
        }
        if (mode === 'move' && from && product) {
          setTo(asRef(h));
          return;
        }
        setFrom(asRef(h), h.stock);
        setProduct(null);
        setTo(null);
        setPiece(null);
        return;
      }
      if (h.model === 'product') {
        if (product?.id === h.id) return;
        setProduct({ ...asRef(h), uom: (h.record._display?.uomId as string) ?? null });
        setPiece(null);
        setTimeout(() => qtyInput.current?.focus(), 50);
        return;
      }
      if (h.model === 'cable_piece' && mode === 'take') {
        setPiece(h.record);
        setProduct(null);
        return;
      }
    }
    if (mode === 'count') {
      if (h.model === 'stock_location') {
        if (countLoc?.id !== h.id) {
          setCountLoc(asRef(h));
          setProduct(null);
        }
        return;
      }
      if (h.model === 'product') {
        setProduct({ ...asRef(h), uom: (h.record._display?.uomId as string) ?? null });
        setTimeout(() => qtyInput.current?.focus(), 50);
        return;
      }
    }
    if (mode !== 'info') setMsg({ ok: true, text: `${h.label} ${h.title} – in diesem Schritt nicht verwendet, unten angezeigt` });
  }

  function pickRow(r: StockRow) {
    setProduct({ id: r.productId, name: r.product, uom: r.uom, code: r.productCode ?? undefined });
    if (from && r.locationId !== from.id) setFromState({ id: r.locationId, name: r.location, code: r.locationCode });
    setTimeout(() => qtyInput.current?.focus(), 50);
  }

  async function run(fn: () => Promise<string>) {
    setBusy(true);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
    } catch (e) {
      const err = e as ApiError;
      setMsg({ ok: false, text: err.fields ? Object.values(err.fields)[0] ?? err.message : err.message });
    } finally {
      setBusy(false);
    }
  }

  async function refreshFrom() {
    if (!from?.code) return;
    const h = await api<Hit>(`/scan?code=${encodeURIComponent(from.code)}`).catch(() => null);
    if (h?.model === 'stock_location') setFromStock(h.stock);
  }

  const book = (target: Ref | null) =>
    run(async () => {
      if (!from || !product || !target) throw new Error('Bitte erst Platz, Produkt und Ziel wählen');
      await api('/scan/move', {
        method: 'POST',
        body: {
          productId: product.id,
          quantity: read(qty),
          fromLocationId: from.id,
          toLocationId: target.id,
          taskId: task?.id ?? null,
          reference: mode === 'take' ? 'Entnahme (Scan)' : 'Umlagerung (Scan)',
        },
      });
      const text = `${qtyText(read(qty), product.uom)} ${product.name}: ${from.name} → ${target.name}`;
      setProduct(null);
      setQty('');
      if (mode === 'move') setTo(null);
      void qc.invalidateQueries({ queryKey: ['list'] });
      await refreshFrom();
      input.current?.focus();
      return `Gebucht – ${text}`;
    });

  const cut = () =>
    run(async () => {
      const r = await api<{ message: string }>(`/models/cable_piece/${piece!.id}/actions/cut`, {
        method: 'POST',
        body: { length: read(qty), taskId: task?.id ?? null, reference: task ? undefined : 'Scan' },
      });
      setPiece(null);
      setQty('');
      return `${piece!.number}: ${r.message}`;
    });

  const count = () =>
    run(async () => {
      if (!inventory || !countLoc || !product) throw new Error('Bitte Inventur, Platz und Produkt wählen');
      await api('/scan/count', { method: 'POST', body: { inventoryId: inventory.id, locationId: countLoc.id, productId: product.id, countedQty: read(qty) } });
      const text = `${product.name}: ${qtyText(read(qty), product.uom)} gezählt`;
      setProduct(null);
      setQty('');
      void counted.refetch();
      input.current?.focus();
      return text;
    });

  function submit(e: FormEvent) {
    e.preventDefault();
    void lookup(code);
  }

  const freeOf = (rows: StockRow[]) => rows.find((r) => r.productId === product?.id && r.locationId === from?.id);
  const free = freeOf(fromStock);

  return (
    <div className="page scan-page">
      <PageHead icon="scan" app="Lager" title="Scannen" sub="Etikett, Barcode oder Nummer – mit Kamera, Handscanner oder per Hand" />

      <div className="scan-modes" role="tablist" aria-label="Was möchten Sie tun?">
        {MODES.filter(([m]) => (m === 'take' || m === 'move' ? !!moveDef : m === 'count' ? !!inventoryDef : true)).map(([m, l]) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? 'on' : undefined} onClick={() => setMode(m)}>
            {l}
          </button>
        ))}
      </div>

      <div className="scan-grid">
        <section className="scan-input card">
          <div className={`scan-cam ${camera.state}`}>
            <video ref={camera.videoRef} playsInline muted aria-label="Kamerabild" />
            {camera.state === 'on' && <span className="scan-frame" aria-hidden />}
            {camera.state !== 'on' && (
              <button type="button" className="btn primary scan-cam-btn" onClick={() => void camera.start()} disabled={camera.state === 'starting'}>
                {camera.state === 'starting' ? 'Kamera startet …' : 'Kamera einschalten'}
              </button>
            )}
          </div>
          {camera.state === 'on' && (
            <button type="button" className="btn scan-cam-off" onClick={camera.stop}>
              Kamera aus
            </button>
          )}
          {camera.error && <p className="banner error">{camera.error}</p>}
          <form className="scan-manual" onSubmit={submit}>
            <label htmlFor="scan-code" className="sr-only">Code</label>
            <input
              id="scan-code"
              ref={input}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Code eintippen, z. B. LP-00018"
              autoComplete="off"
              autoCapitalize="characters"
              enterKeyHint="search"
            />
            <button type="submit" className="btn" disabled={busy || !code.trim()}>
              Suchen
            </button>
          </form>
          {msg && (
            <p className={`banner ${msg.ok ? 'ok' : 'error'}`} role={msg.ok ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
        </section>

        <section className="scan-work card" aria-live="polite">
          {mode === 'info' && <HitView hit={hit} />}

          {(mode === 'take' || mode === 'move') && (
            <>
              <Slot label="Von" value={from?.name} hint="Fahrzeug, Lager oder Fach scannen" onClear={() => setFrom(null)} />
              {piece ? (
                <div className="scan-piece">
                  <Slot label="Kabelstück" value={`${piece.number} · ${piece._display?.productId ?? ''}`} onClear={() => setPiece(null)} />
                  <p className="muted">Restlänge {qtyText(String(piece.remainingLength), 'm')}</p>
                  <QtyField inputRef={qtyInput} value={qty} onChange={setQty} label="Zuschnitt (m)" />
                  <TaskField task={task} onChange={setTask} />
                  <button type="button" className="btn primary scan-go" disabled={busy || !qty} onClick={cut}>
                    Zuschnitt buchen
                  </button>
                </div>
              ) : (
                <>
                  <Slot label="Produkt" value={product?.name} hint="Produkt scannen oder unten antippen" onClear={() => setProduct(null)} />
                  <QtyField
                    inputRef={qtyInput}
                    value={qty}
                    onChange={setQty}
                    label={`Menge${product?.uom ? ` (${product.uom})` : ''}`}
                    note={free ? `frei ${qtyText(free.free, free.uom)}` : undefined}
                  />
                  {mode === 'take' ? (
                    <>
                      <TaskField task={task} onChange={setTask} />
                      <label className="scan-field">
                        <span>Nach</span>
                        <select value={sink ?? ''} onChange={(e) => setSinkId(Number(e.target.value))}>
                          {sinks.data?.items.map((l) => (
                            <option key={l.id} value={l.id}>{String(l.completeName ?? l.name)}</option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="btn primary scan-go"
                        disabled={busy || !from || !product || !qty || !sink}
                        onClick={() => book(sink ? { id: sink, name: String(sinks.data?.items.find((l) => l.id === sink)?.name ?? '') } : null)}
                      >
                        Entnahme buchen
                      </button>
                    </>
                  ) : (
                    <>
                      <Slot label="Nach" value={to?.name} hint="Zielplatz scannen" onClear={() => setTo(null)} />
                      <button type="button" className="btn primary scan-go" disabled={busy || !from || !product || !qty || !to} onClick={() => book(to)}>
                        Umlagern
                      </button>
                    </>
                  )}
                </>
              )}
              {from && <StockList title={`Bestand ${from.name.split(" / ").pop()}`} rows={fromStock} onPick={pickRow} selected={product?.id} />}
            </>
          )}

          {mode === 'count' && (
            <>
              {running.length === 0 ? (
                <p className="scan-empty">
                  Keine Inventur läuft.{' '}
                  {inventoryDef && <Link to="/m/stock_inventory/new">Inventur anlegen</Link>} und „Zählliste erstellen“ wählen – danach hier zählen.
                </p>
              ) : (
                <label className="scan-field">
                  <span>Inventur</span>
                  <select
                    value={inventory?.id ?? ''}
                    onChange={(e) => {
                      setInventoryId(Number(e.target.value));
                      save('inventory', Number(e.target.value));
                    }}
                  >
                    {!inventory && <option value="">— wählen —</option>}
                    {running.map((i) => (
                      <option key={i.id} value={i.id}>
                        {String(i.number)} {i.name ? `· ${i.name}` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Slot label="Platz" value={countLoc?.name} hint="Fach oder Regal scannen" onClear={() => setCountLoc(null)} />
              <Slot label="Produkt" value={product?.name} hint="Produkt scannen" onClear={() => setProduct(null)} />
              <QtyField inputRef={qtyInput} value={qty} onChange={setQty} label={`Gezählt${product?.uom ? ` (${product.uom})` : ''}`} />
              <button type="button" className="btn primary scan-go" disabled={busy || !inventory || !countLoc || !product || qty === ''} onClick={count}>
                Zählung speichern
              </button>
              {countLoc && counted.data && (
                <div className="scan-stock">
                  <h3>Zählliste {countLoc.name.split(' / ').pop()}</h3>
                  {counted.data.items.length ? (
                    <ul>
                      {counted.data.items.map((l) => (
                        <li key={l.id} className={l.countedQty == null ? 'todo' : undefined}>
                          <button
                            type="button"
                            onClick={() => {
                              setProduct({ id: l.productId as number, name: String(l._display?.productId ?? '') });
                              setTimeout(() => qtyInput.current?.focus(), 50);
                            }}
                          >
                            <span>{String(l._display?.productId ?? '')}</span>
                            <span className="num">
                              {l.countedQty == null ? `offen · Buchbestand ${num.format(Number(l.expectedQty))}` : `${num.format(Number(l.countedQty))} gezählt`}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">An diesem Platz steht laut Buchbestand nichts – gefundene Ware einfach scannen und zählen.</p>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Slot(props: { label: string; value?: string | null; hint?: string; onClear: () => void }) {
  return (
    <div className={`scan-slot${props.value ? ' filled' : ''}`}>
      <span className="scan-slot-label">{props.label}</span>
      {props.value ? (
        <>
          {/* Lagerpfad: Platz groß, darüber liegende Orte klein */}
          <span className="scan-slot-value">
            <strong>{props.value.split(' / ').pop()}</strong>
            {props.value.includes(' / ') && <small>{props.value.split(' / ').slice(0, -1).join(' / ')}</small>}
          </span>
          <button type="button" className="link-btn" onClick={props.onClear} aria-label={`${props.label} entfernen`}>
            ändern
          </button>
        </>
      ) : (
        <span className="scan-slot-hint">{props.hint}</span>
      )}
    </div>
  );
}

function QtyField(props: { label: string; value: string; onChange: (v: string) => void; note?: string; inputRef: React.RefObject<HTMLInputElement | null> }) {
  return (
    <label className="scan-field">
      <span>{props.label}</span>
      <input ref={props.inputRef} inputMode="decimal" className="num right" value={props.value} onChange={(e) => props.onChange(e.target.value)} />
      {props.note && <small>{props.note}</small>}
    </label>
  );
}

function TaskField(props: { task: Ref | null; onChange: (t: Ref | null) => void }) {
  const taskDef = useModel('task');
  if (!taskDef) return null;
  return (
    <div className="scan-field">
      <label htmlFor="scan-task">Für Aufgabe (optional)</label>
      <Combobox
        id="scan-task"
        relation="task"
        displayField={taskDef.displayField}
        text={props.task?.name ?? ''}
        placeholder="Aufgabe suchen …"
        onPick={(id, name) => props.onChange({ id, name })}
        onClear={props.task ? () => props.onChange(null) : undefined}
      />
    </div>
  );
}

function StockList(props: { title: string; rows: StockRow[]; onPick?: (r: StockRow) => void; selected?: number; byLocation?: boolean }) {
  const multi = new Set(props.rows.map((r) => r.locationId)).size > 1;
  return (
    <div className="scan-stock">
      <h3>{props.title}</h3>
      {props.rows.length ? (
        <ul>
          {props.rows.map((r) => (
            <li key={`${r.locationId}-${r.productId}`} className={r.productId === props.selected ? 'sel' : undefined}>
              <button type="button" onClick={() => props.onPick?.(r)} disabled={!props.onPick}>
                {props.byLocation ? (
                  <span>{r.location}</span>
                ) : (
                  <span>
                    {r.product}
                    {multi && <small>{r.location}</small>}
                  </span>
                )}
                <span className="num">{qtyText(r.quantity, r.uom)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Kein Bestand.</p>
      )}
    </div>
  );
}

function HitView({ hit }: { hit: Hit | null }) {
  const def = useModel(hit?.model);
  if (!hit) return <p className="scan-empty">Etikett am Fach, Barcode am Produkt oder eine Nummer (KP-, BE-, MA-, INV-) scannen.</p>;
  const r = hit.record;
  const facts: [string, ReactNode][] = [];
  if (hit.model === 'stock_location') facts.push(['Platz', String(r.completeName ?? '')], ['Barcode', String(r.barcode ?? '')]);
  if (hit.model === 'product') {
    if (r.defaultCode) facts.push(['Referenz', String(r.defaultCode)]);
    facts.push(['Bestand gesamt', qtyText(String(r.qtyOnHand ?? 0), r._display?.uomId as string)]);
  }
  if (hit.model === 'cable_piece') facts.push(['Kabel', String(r._display?.productId ?? '')], ['Restlänge', qtyText(String(r.remainingLength), 'm')], ['Platz', String(r._display?.locationId ?? '—')]);
  const stateField = def?.fields.find((f) => f.key === 'state');
  if (r.state && stateField?.options) facts.push(['Status', stateField.options.find(([k]) => k === r.state)?.[1] ?? String(r.state)]);
  return (
    <div className="scan-hit">
      <p className="scan-hit-kind">{hit.label}</p>
      <h2>{hit.title}</h2>
      <dl>
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {def && (
        <Link className="btn" to={`/m/${hit.model}/${hit.id}`}>
          {hit.label} öffnen
        </Link>
      )}
      {hit.stock.length > 0 && <StockList title={hit.model === 'product' ? 'Wo liegt es?' : 'Bestand'} rows={hit.stock} byLocation={hit.model === 'product'} />}
    </div>
  );
}
