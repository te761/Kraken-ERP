import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DragEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, fileToUpload, fileUrl, ListResult } from '../api';
import { Combobox } from '../components/Fields';
import { PageHead } from '../components/PageHead';
import { toNumber } from '../number';

/**
 * Aufmaßblätter: Sammelscans der ausgefüllten Vordrucke hochladen, Kraken liest sie und ordnet sie dem Beleg zu;
 * das Büro prüft Blatt für Blatt (Scan links, Positionen rechts) und übernimmt die Mengen ins Aufmaß.
 */
type SheetState = 'processing' | 'new' | 'assigned' | 'done' | 'ignored' | 'error';
interface Recognized {
  labels: string[];
  date: string | null;
  candidates: { taskId: number; name: string; voucherNumber: string | null; score: number; reasons: string[] }[];
  orders: { orderId: number; number: string; reason: string }[];
  quantities: { orderLineId: number; quantity: number; text: string }[];
}
interface Sheet {
  id: number;
  number: string;
  fileName: string;
  state: SheetState;
  voucherNumber: string | null;
  taskId: number | null;
  orderId: number | null;
  measurementId: number | null;
  matchNote: string | null;
  confidence: number | null;
  ocrText: string | null;
  recognized: Recognized | null;
}
interface Review {
  sheet: Sheet;
  file: { id: number; name: string; mimeType: string } | null;
  task: { id: number; name: string; street: string | null; city: string | null } | null;
  order: { id: number; number: string; name: string | null; state: string; partnerName: string } | null;
  lines: { id: number; description: string; code: string | null; uom: string | null; quantity: string; qtyMeasured: string; unitPrice: string }[];
  drafts: { id: number; number: string; state: string }[];
  siblings: { id: number; number: string; state: SheetState }[];
  prev: number | null;
  next: number | null;
}

const STATE_LABEL: Record<SheetState, string> = {
  processing: 'Wird gelesen',
  new: 'Nicht zugeordnet',
  assigned: 'Zugeordnet',
  done: 'Übernommen',
  ignored: 'Aussortiert',
  error: 'Nicht lesbar',
};
const TABS: { key: string; label: string; states: SheetState[] }[] = [
  { key: 'todo', label: 'Zu prüfen', states: ['processing', 'new', 'assigned', 'error'] },
  { key: 'done', label: 'Übernommen', states: ['done'] },
  { key: 'ignored', label: 'Aussortiert', states: ['ignored'] },
];
const qty = (n: number | string) => Number(n).toLocaleString('de-DE', { maximumFractionDigits: 3 });

export function MeasurementSheets() {
  const { id } = useParams();
  return id ? <SheetReview id={Number(id)} /> : <SheetList />;
}

function SheetList() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [tab, setTab] = useState('todo');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const states = TABS.find((t) => t.key === tab)!.states;
  const summary = useQuery({ queryKey: ['sheets', 'summary'], queryFn: () => api<Record<string, number>>('/measurement-sheets/summary'), refetchInterval: (q) => (q.state.data?.processing ? 2000 : false) });
  const list = useQuery({
    queryKey: ['sheets', 'list', tab, summary.data?.processing ?? 0],
    queryFn: () => api<ListResult>(`/models/measurement_sheet?f.state=${states.join(',')}&limit=200&sort=id`),
  });
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      const payload = [];
      for (const f of files) payload.push(await fileToUpload(f));
      return api<{ created: number; duplicates: string[]; rejected: string[] }>('/measurement-sheets/upload', { method: 'POST', body: { files: payload } });
    },
    onSuccess: (r) => {
      const parts = [`${r.created} Blätter hochgeladen – werden gelesen`];
      if (r.duplicates.length) parts.push(`${r.duplicates.length} schon vorhanden`);
      if (r.rejected.length) parts.push(`nicht übernommen: ${r.rejected.join(', ')}`);
      setMsg({ ok: !r.rejected.length, text: parts.join(' · ') });
      setTab('todo');
      qc.invalidateQueries({ queryKey: ['sheets'] });
    },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });
  const s = summary.data ?? {};
  const todo = (s.new ?? 0) + (s.assigned ?? 0) + (s.error ?? 0);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    const files = Array.from(e.dataTransfer.files).filter((f) => /pdf|image/.test(f.type));
    if (files.length) upload.mutate(files);
  };

  return (
    <div className={`page sheets${drag ? ' is-drag' : ''}`} onDragOver={(e) => (e.preventDefault(), setDrag(true))} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
      <PageHead
        icon="scan"
        app="Faktura"
        title="Aufmaßblätter"
        sub={
          s.processing
            ? `${s.processing} werden gelesen …`
            : todo
              ? `${todo} zu prüfen${s.assigned ? `, davon ${s.assigned} schon zugeordnet` : ''}`
              : summary.data && 'Nichts zu prüfen'
        }
      >
        <button type="button" className="btn primary" onClick={() => input.current?.click()} disabled={upload.isPending}>
          {upload.isPending ? 'Wird hochgeladen …' : 'Blätter hochladen'}
        </button>
        <input
          ref={input}
          type="file"
          accept="application/pdf,image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files?.length) upload.mutate(Array.from(e.target.files));
            e.target.value = '';
          }}
        />
      </PageHead>
      {msg && (
        <p className={`banner${msg.ok ? ' ok' : ' error'}`} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </p>
      )}
      <div className="bank-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)}>
            {t.label}
            {t.key === 'todo' && todo ? <span className="tab-count">{todo}</span> : null}
          </button>
        ))}
      </div>
      {list.data && !list.data.items.length && (
        <div className="empty sheet-drop" onClick={() => input.current?.click()}>
          <p>{tab === 'todo' ? 'Sammelscan (PDF) oder Fotos der Aufmaßblätter hierher ziehen.' : 'Keine Blätter.'}</p>
          {tab === 'todo' && <p className="muted">Jede Seite wird ein Blatt. Kraken liest Kundenreferenz, Nummern aus eigenen Feldern, Bestellnummer und Adresse und ordnet das Blatt dem Beleg zu.</p>}
        </div>
      )}
      {!!list.data?.items.length && (
        <table className="grid sheet-table">
          <thead>
            <tr>
              <th>Blatt</th>
              <th>Status</th>
              <th>Beleg</th>
              <th>Auftrag</th>
              <th>Kunde</th>
              <th>Erkannt</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((r) => (
              <tr key={r.id} tabIndex={0} onClick={() => navigate(`/aufmassblaetter/${r.id}`)} onKeyDown={(e) => e.key === 'Enter' && navigate(`/aufmassblaetter/${r.id}`)}>
                <td>
                  <strong>{String(r.number)}</strong>
                  <br />
                  <small className="muted">{String(r.fileName)}</small>
                </td>
                <td>
                  <span className={`chip state-${String(r.state)}`}>{STATE_LABEL[r.state as SheetState]}</span>
                </td>
                <td>{String(r._display?.taskId ?? r.voucherNumber ?? '—')}</td>
                <td>{String(r._display?.orderId ?? '—')}</td>
                <td>{String(r._display?.partnerId ?? '—')}</td>
                <td className="muted">{String(r.matchNote ?? '')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SheetImage({ id }: { id: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let u: string | null = null;
    let live = true;
    fileUrl(`/measurement-sheets/${id}/image`).then(
      (x) => {
        u = x;
        if (live) setUrl(x);
      },
      () => setUrl(null),
    );
    return () => {
      live = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [id]);
  if (!url) return <div className="sheet-image loading">Vorschau wird geladen …</div>;
  return (
    <button type="button" className={`sheet-image${zoom ? ' zoom' : ''}`} onClick={() => setZoom((z) => !z)} aria-label={zoom ? 'Verkleinern' : 'Vergrößern'}>
      <img src={url} alt="Gescanntes Aufmaßblatt" />
    </button>
  );
}

function SheetReview({ id }: { id: number }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const review = useQuery({ queryKey: ['sheets', 'review', id], queryFn: () => api<Review>(`/measurement-sheets/${id}/review`), refetchInterval: (q) => (q.state.data?.sheet.state === 'processing' ? 1500 : false) });
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [extra, setExtra] = useState<{ description: string; quantity: string }[]>([]);
  const [target, setTarget] = useState<number | 0>(0);
  const [withSiblings, setWithSiblings] = useState<number[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; link?: string } | null>(null);
  const r = review.data;

  // Vorschläge übernehmen, sobald das Blatt geladen ist
  useEffect(() => {
    if (!r) return;
    const init: Record<number, string> = {};
    for (const q of r.sheet.recognized?.quantities ?? []) init[q.orderLineId] = String(q.quantity).replace('.', ',');
    setAmounts(init);
    setExtra([]);
    setTarget(r.drafts[0]?.id ?? 0);
    setWithSiblings(r.siblings.filter((s) => s.state !== 'processing').map((s) => s.id));
    setMsg(null);
  }, [r?.sheet.id, r?.sheet.orderId, r?.sheet.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => qc.invalidateQueries({ queryKey: ['sheets'] });
  const patch = useMutation({
    mutationFn: (values: Record<string, unknown>) => api(`/models/measurement_sheet/${id}`, { method: 'PATCH', body: values }),
    onSuccess: refresh,
    onError: (e) => setMsg({ ok: false, text: (e as ApiError).message }),
  });
  const action = useMutation({
    mutationFn: (p: { key: string; body?: unknown }) => api<{ message: string }>(`/models/measurement_sheet/${id}/actions/${p.key}`, { method: 'POST', body: p.body ?? {} }),
    onSuccess: (res) => {
      setMsg({ ok: true, text: res.message });
      refresh();
    },
    onError: (e) => setMsg({ ok: false, text: (e as ApiError).message }),
  });
  const take = useMutation({
    mutationFn: () =>
      api<{ measurementId: number; number: string; lines: number }>('/measurement-sheets/takeover', {
        method: 'POST',
        body: {
          sheetIds: [id, ...withSiblings],
          measurementId: target || null,
          lines: [
            ...Object.entries(amounts)
              .map(([k, v]) => ({ orderLineId: Number(k), quantity: toNumber(v) || 0 }))
              .filter((l) => l.quantity > 0),
            ...extra.filter((e) => e.description.trim() && toNumber(e.quantity) > 0).map((e) => ({ orderLineId: null, quantity: toNumber(e.quantity), description: e.description.trim() })),
          ],
        },
      }),
    onSuccess: (res) => {
      refresh();
      const text = `${res.lines} Position(en) ins Aufmaß ${res.number} übernommen`;
      if (r?.next) {
        navigate(`/aufmassblaetter/${r.next}`);
        setTimeout(() => setMsg({ ok: true, text, link: `/m/measurement/${res.measurementId}` }), 0);
      } else setMsg({ ok: true, text, link: `/m/measurement/${res.measurementId}` });
    },
    onError: (e) => setMsg({ ok: false, text: (e as ApiError).message }),
  });
  const suggested = useMemo(() => new Map((r?.sheet.recognized?.quantities ?? []).map((q) => [q.orderLineId, q])), [r]);

  if (!r)
    return (
      <div className="page">
        <PageHead icon="scan" app="Faktura" title="Aufmaßblatt" crumbs={[{ label: 'Aufmaßblätter', to: '/aufmassblaetter' }, { label: '…' }]} />
        {review.isError ? <p className="banner error">{(review.error as Error).message}</p> : <p className="muted">Wird geladen …</p>}
      </div>
    );
  const s = r.sheet;
  const editable = ['new', 'assigned', 'error'].includes(s.state);
  const canTake = editable && !!r.order && r.order.state === 'confirmed';
  const rec = s.recognized;

  return (
    <div className="page page-wide sheet-review">
      <PageHead
        icon="scan"
        app="Faktura"
        title={`Aufmaßblatt ${s.number}`}
        crumbs={[{ label: 'Faktura' }, { label: 'Aufmaßblätter', to: '/aufmassblaetter' }, { label: s.number }]}
        sub={
          <>
            <span className={`chip state-${s.state}`}>{STATE_LABEL[s.state]}</span> {s.fileName}
          </>
        }
      >
        <button type="button" className="btn" disabled={!r.prev} onClick={() => navigate(`/aufmassblaetter/${r.prev}`)}>
          Vorheriges
        </button>
        <button type="button" className="btn" disabled={!r.next} onClick={() => navigate(`/aufmassblaetter/${r.next}`)}>
          Nächstes
        </button>
      </PageHead>
      {msg && (
        <p className={`banner${msg.ok ? ' ok' : ' error'}`} role={msg.ok ? 'status' : 'alert'}>
          {msg.text} {msg.link && <Link to={msg.link}>Aufmaß öffnen</Link>}
        </p>
      )}
      <div className="sheet-split">
        <SheetImage id={id} />
        <div className="sheet-panel">
          <section className="card sheet-assign">
            <h2 className="section-title">Zuordnung</h2>
            {s.state === 'processing' && <p className="muted">Das Blatt wird gerade gelesen …</p>}
            {s.matchNote && <p className={s.state === 'assigned' || s.state === 'done' ? 'ok-text' : 'muted'}>{s.matchNote}</p>}
            {!!rec?.labels.length && (
              <p className="sheet-labels">
                {rec.labels.map((l) => (
                  <span key={l} className="chip">
                    {l}
                  </span>
                ))}
                {rec.date && <span className="chip">Datum {rec.date.split('-').reverse().join('.')}</span>}
              </p>
            )}
            <div className="sheet-fields">
              <label>
                <span>Aufgabe / Beleg</span>
                {editable ? (
                  <Combobox
                    id="sheet-task"
                    relation="task"
                    displayField="name"
                    text={r.task ? `${r.task.name}${s.voucherNumber ? ` · ${s.voucherNumber}` : ''}` : ''}
                    placeholder="Aufgabe suchen …"
                    onPick={(taskId) => patch.mutate({ taskId, orderId: null })}
                    onClear={s.taskId ? () => patch.mutate({ taskId: null, orderId: null }) : undefined}
                    openLink={s.taskId ? `/m/task/${s.taskId}` : undefined}
                  />
                ) : (
                  <span>{r.task ? <Link to={`/m/task/${r.task.id}`}>{r.task.name}</Link> : '—'}</span>
                )}
              </label>
              <label>
                <span>Auftrag</span>
                {editable ? (
                  <Combobox
                    id="sheet-order"
                    relation="sale_order"
                    displayField="number"
                    text={r.order ? `${r.order.number} · ${r.order.partnerName}` : ''}
                    placeholder="Auftrag suchen …"
                    optionLabel={(o) => `${o.number ?? ''} · ${o.name ?? ''}`}
                    onPick={(orderId) => patch.mutate({ orderId })}
                    onClear={s.orderId ? () => patch.mutate({ orderId: null }) : undefined}
                    openLink={s.orderId ? `/m/sale_order/${s.orderId}` : undefined}
                  />
                ) : (
                  <span>{r.order ? <Link to={`/m/sale_order/${r.order.id}`}>{r.order.number}</Link> : '—'}</span>
                )}
              </label>
            </div>
            {editable && !s.taskId && !!rec?.candidates.length && (
              <div className="sheet-candidates">
                <p className="muted">Mögliche Belege:</p>
                {rec.candidates.map((c) => (
                  <button key={c.taskId} type="button" className="bank-sugg" onClick={() => patch.mutate({ taskId: c.taskId, orderId: null })}>
                    <span className="bank-sugg-label">{c.name}</span>
                    <span className="bank-sugg-why">{c.reasons.join(', ')}</span>
                  </button>
                ))}
              </div>
            )}
            {r.order && r.order.state !== 'confirmed' && <p className="banner error">Der Auftrag {r.order.number} ist nicht beauftragt – Mengen lassen sich erst nach „Beauftragen“ übernehmen.</p>}
          </section>

          {r.order && (
            <section className="card sheet-lines">
              <h2 className="section-title">Mengen laut Blatt</h2>
              <p className="muted">Vorgeschlagene Mengen stammen aus der Texterkennung – handschriftliche Zahlen bitte mit dem Scan vergleichen.</p>
              <table className="grid compact">
                <thead>
                  <tr>
                    <th>Leistung</th>
                    <th className="right">Beauftragt</th>
                    <th className="right">Bisher</th>
                    <th className="right">Menge</th>
                  </tr>
                </thead>
                <tbody>
                  {r.lines.map((l) => {
                    const sug = suggested.get(l.id);
                    return (
                      <tr key={l.id}>
                        <td>
                          {l.code && <small className="muted">{l.code} </small>}
                          {l.description}
                          {sug && (
                            <small className="sheet-sugg" title={sug.text}>
                              vorgeschlagen aus „{sug.text.length > 60 ? `${sug.text.slice(0, 60)} …` : sug.text}“
                            </small>
                          )}
                        </td>
                        <td className="right num">
                          {qty(l.quantity)} {l.uom}
                        </td>
                        <td className="right num">{qty(l.qtyMeasured)}</td>
                        <td className="right">
                          <input
                            className={`num right qty${sug ? ' suggested' : ''}`}
                            inputMode="decimal"
                            aria-label={`Menge ${l.description}`}
                            disabled={!canTake}
                            value={amounts[l.id] ?? ''}
                            onChange={(e) => setAmounts({ ...amounts, [l.id]: e.target.value })}
                          />
                        </td>
                      </tr>
                    );
                  })}
                  {extra.map((x, i) => (
                    <tr key={`x${i}`}>
                      <td colSpan={3}>
                        <input placeholder="Nachtrag: Leistung beschreiben" maxLength={500} value={x.description} onChange={(e) => setExtra(extra.map((y, j) => (j === i ? { ...y, description: e.target.value } : y)))} aria-label="Nachtrag" />
                      </td>
                      <td className="right">
                        <input className="num right qty" inputMode="decimal" value={x.quantity} onChange={(e) => setExtra(extra.map((y, j) => (j === i ? { ...y, quantity: e.target.value } : y)))} aria-label="Menge Nachtrag" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {canTake && (
                <button type="button" className="btn small" onClick={() => setExtra([...extra, { description: '', quantity: '' }])}>
                  Nachtrag hinzufügen
                </button>
              )}
              {canTake && (
                <div className="sheet-take">
                  {r.siblings.length > 0 && (
                    <fieldset>
                      <legend>Weitere Seiten zu diesem Beleg mit übernehmen</legend>
                      {r.siblings.map((x) => (
                        <label key={x.id} className="check-row">
                          <input type="checkbox" checked={withSiblings.includes(x.id)} disabled={x.state === 'processing'} onChange={(e) => setWithSiblings(e.target.checked ? [...withSiblings, x.id] : withSiblings.filter((y) => y !== x.id))} />
                          <Link to={`/aufmassblaetter/${x.id}`}>{x.number}</Link>
                        </label>
                      ))}
                    </fieldset>
                  )}
                  <label>
                    <span>In</span>
                    <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>
                      <option value={0}>neues Aufmaß</option>
                      {r.drafts.map((d) => (
                        <option key={d.id} value={d.id}>
                          Aufmaß {d.number} ({d.state === 'rejected' ? 'abgelehnt, in Arbeit' : 'Entwurf'})
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="button" className="btn primary" disabled={take.isPending} onClick={() => take.mutate()}>
                    Ins Aufmaß übernehmen
                  </button>
                </div>
              )}
              {s.state === 'done' && s.measurementId && (
                <p>
                  Übernommen in <Link to={`/m/measurement/${s.measurementId}`}>das Aufmaß</Link>.
                </p>
              )}
            </section>
          )}

          <section className="card">
            <details>
              <summary>Gelesener Text{s.confidence != null ? ` (Texterkennung, Sicherheit ${s.confidence} %)` : ''}</summary>
              <pre className="sheet-ocr">{s.ocrText || '—'}</pre>
            </details>
            <div className="bank-tools">
              {editable && (
                <button type="button" className="btn small" disabled={action.isPending} onClick={() => action.mutate({ key: 'ignore', body: {} })}>
                  Aussortieren
                </button>
              )}
              {editable && (
                <button type="button" className="btn small" disabled={action.isPending} onClick={() => action.mutate({ key: 'reread' })}>
                  Neu lesen
                </button>
              )}
              {s.state === 'ignored' && (
                <button type="button" className="btn small" disabled={action.isPending} onClick={() => action.mutate({ key: 'restore' })}>
                  Wieder aufnehmen
                </button>
              )}
              <Link className="btn small" to={`/m/measurement_sheet/${s.id}`}>
                Datensatz
              </Link>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
