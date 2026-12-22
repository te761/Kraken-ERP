/**
 * Druckvorlage einrichten (Einstellungen › Druckvorlagen, Feld „spec“): links Briefbogen und Aufbau je Beleg, rechts die Vorschau.
 * Die Vorschau druckt der Server mit Beispieldaten (POST /print-layouts/preview), gespeichert wird erst mit „Speichern“.
 * Prüfung und Wirkung: apps/api/src/core/printLayout.ts.
 */
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Lock, RotateCcw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, apiDirect, fileUrl } from '../api';

interface Design {
  logo: number | null;
  logoPosition: 'left' | 'right';
  logoHeight: number;
  accent: string;
  bar: string | null;
  font: string;
  showName: boolean;
  showAddress: boolean;
  headerText: string;
  footerText: string;
  footerContact: boolean;
  footerBank: boolean;
  foldMarks: boolean;
}
interface Saved {
  key: string;
  label?: string;
  hidden?: boolean;
}
type Part = 'columns' | 'info' | 'blocks';
export interface PrintSpec {
  design?: Partial<Design>;
  documents?: Record<string, Partial<Record<Part, Saved[]>>>;
}
interface Item {
  key: string;
  label: string;
  locked?: boolean;
  off?: boolean;
  custom?: string;
}
interface Catalog {
  design: Design;
  fonts: [string, string][];
  documents: ({ key: string; label: string } & Record<Part, Item[]>)[];
}
type Row = Item & { hidden: boolean; own?: string };

/** gespeicherte Reihenfolge über den Standard gelegt (wie merge() auf dem Server, aber mit den ausgeblendeten) */
function rowsOf(all: Item[], saved: Saved[] | undefined): Row[] {
  if (!saved) return all.map((c) => ({ ...c, hidden: !!c.off }));
  const out: Row[] = [];
  for (const s of saved) {
    const c = all.find((x) => x.key === s.key);
    if (c) out.push({ ...c, own: s.label, hidden: !c.locked && !!s.hidden });
  }
  all.forEach((c, n) => {
    if (out.some((o) => o.key === c.key)) return;
    const before = all.slice(0, n).reverse().find((p) => out.some((o) => o.key === p.key));
    out.splice(before ? out.findIndex((o) => o.key === before.key) + 1 : 0, 0, { ...c, hidden: !!c.off });
  });
  return out;
}

export function PrintLayoutEditor(props: { value: PrintSpec | null | undefined; companyId: number | null; readOnly: boolean; error?: string; onChange: (v: PrintSpec) => void }) {
  const spec = props.value ?? {};
  const { data: cat, error } = useQuery({ queryKey: ['print-catalog'], queryFn: () => api<Catalog>('/print-layouts/catalog') });
  const [tab, setTab] = useState('design');
  if (error) return <p className="banner error">{(error as Error).message}</p>;
  if (!cat) return <p className="muted">Lädt …</p>;
  const doc = cat.documents.find((d) => d.key === tab);
  const setPart = (part: Part, list: Saved[] | undefined) => {
    const { [part]: _old, ...rest } = spec.documents?.[tab] ?? {};
    const next = list ? { ...rest, [part]: list } : rest;
    props.onChange({ ...spec, documents: { ...spec.documents, [tab]: next } });
  };
  return (
    <div className="pl">
      <div className="pl-side">
        {props.error && (
          <p className="banner error" role="alert">
            {props.error}
          </p>
        )}
        <div className="pl-tabs" role="group" aria-label="Was einrichten?">
          {[{ key: 'design', label: 'Briefbogen' }, ...cat.documents].map((d) => (
            <button key={d.key} type="button" className={`btn${tab === d.key ? ' primary' : ''}`} aria-pressed={tab === d.key} onClick={() => setTab(d.key)}>
              {d.label}
            </button>
          ))}
        </div>
        <fieldset className="pl-set" disabled={props.readOnly}>
          {!doc ? (
            <DesignForm cat={cat} value={{ ...cat.design, ...spec.design }} onChange={(patch) => props.onChange({ ...spec, design: { ...spec.design, ...patch } })} />
          ) : (
            <div key={doc.key}>
              <ItemList title="Spalten der Positionen" help="„Pos.“ steht immer vorn, der Betrag hinten." all={doc.columns} saved={spec.documents?.[tab]?.columns} rename onChange={(l) => setPart('columns', l)} fixed={['pos', 'subtotal']} />
              <ItemList title="Angaben rechts oben" help="Leere Angaben fallen beim Drucken weg. Höchstens 10." all={doc.info} saved={spec.documents?.[tab]?.info} rename onChange={(l) => setPart('info', l)} />
              <ItemList title="Bausteine" help="Reihenfolge von oben nach unten." all={doc.blocks} saved={spec.documents?.[tab]?.blocks} onChange={(l) => setPart('blocks', l)} />
              <p className="field-help">
                <Lock size={12} aria-hidden /> gehört auf den Beleg und lässt sich nicht ausblenden{tab === 'invoice' ? ' (Pflichtangaben nach § 14 UStG)' : ''}. Eigene Felder der Belege und Positionen erscheinen hier von selbst.
              </p>
            </div>
          )}
        </fieldset>
      </div>
      <Preview spec={spec} companyId={props.companyId} document={doc?.key ?? 'quote'} label={doc?.label ?? 'Angebot'} />
    </div>
  );
}

/* ───────────── Briefbogen ───────────── */

function DesignForm({ cat, value: d, onChange }: { cat: Catalog; value: Design; onChange: (patch: Partial<Design>) => void }) {
  const id = useId();
  const check = (key: 'showName' | 'showAddress' | 'footerContact' | 'footerBank' | 'foldMarks', label: string) => (
    <label className="pl-check">
      <input type="checkbox" checked={d[key]} onChange={(e) => onChange({ [key]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <>
      <p className="field-help">Gilt für alle Schreiben auf dem Briefbogen: Angebote, Rechnungen, Mahnungen, Berichte, Protokolle und Stammdatenblätter.</p>
      <section className="au-block">
        <h3>Logo</h3>
        <LogoInput value={d.logo} onChange={(logo) => onChange({ logo })} />
        {d.logo !== null && (
          <div className="pl-grid">
            <label htmlFor={`${id}-pos`}>Position</label>
            <select id={`${id}-pos`} value={d.logoPosition} onChange={(e) => onChange({ logoPosition: e.target.value as Design['logoPosition'] })}>
              <option value="right">rechts</option>
              <option value="left">links</option>
            </select>
            <label htmlFor={`${id}-h`}>Höhe</label>
            <span className="pl-range">
              <input id={`${id}-h`} type="range" min={8} max={35} value={d.logoHeight} onChange={(e) => onChange({ logoHeight: Number(e.target.value) })} />
              <output htmlFor={`${id}-h`}>{d.logoHeight} mm</output>
            </span>
            {d.logoPosition === 'right' && (d.showName || d.showAddress) && <p className="field-help pl-wide">Rechts teilt sich das Logo den Platz mit Firmenname und Anschrift und wird höchstens {d.showName ? 13 : 20} mm hoch.</p>}
          </div>
        )}
      </section>
      <section className="au-block">
        <h3>Farben und Schrift</h3>
        <div className="pl-grid">
          <label htmlFor={`${id}-accent`}>Hauptfarbe</label>
          <input id={`${id}-accent`} type="color" value={d.accent} onChange={(e) => onChange({ accent: e.target.value })} />
          <label htmlFor={`${id}-bar`}>Balken oben</label>
          <span className="pl-inline">
            <input type="checkbox" aria-label="Balken oben drucken" checked={d.bar !== null} onChange={(e) => onChange({ bar: e.target.checked ? cat.design.bar : null })} />
            <input id={`${id}-bar`} type="color" value={d.bar ?? '#ffffff'} disabled={d.bar === null} onChange={(e) => onChange({ bar: e.target.value })} />
          </span>
          <label htmlFor={`${id}-font`}>Schrift</label>
          <select id={`${id}-font`} value={d.font} onChange={(e) => onChange({ font: e.target.value })}>
            {cat.fonts.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </div>
      </section>
      <section className="au-block">
        <h3>Kopf</h3>
        {check('showName', 'Firmenname')}
        {check('showAddress', 'Anschrift')}
        <label htmlFor={`${id}-ht`}>Eigene Zeile</label>
        <input id={`${id}-ht`} type="text" maxLength={80} value={d.headerText} placeholder="z. B. Ihr Meisterbetrieb seit 1987" onChange={(e) => onChange({ headerText: e.target.value })} />
      </section>
      <section className="au-block">
        <h3>Fuß</h3>
        {check('footerContact', 'Telefon, E-Mail, Website')}
        {check('footerBank', 'Bankverbindung')}
        <label htmlFor={`${id}-ft`}>Eigene Zeile</label>
        <input id={`${id}-ft`} type="text" maxLength={200} value={d.footerText} placeholder="z. B. Zertifiziert nach DVGW GW 301" onChange={(e) => onChange({ footerText: e.target.value })} />
        <p className="field-help">Name, Anschrift, Register, Geschäftsführung und Steuernummer stehen immer im Fuß (Pflichtangaben).</p>
      </section>
      <section className="au-block">
        <h3>Sonstiges</h3>
        {check('foldMarks', 'Falz- und Lochmarken')}
      </section>
    </>
  );
}

/** Bild (auch SVG) im Browser auf höchstens 1200 Punkte bringen und als PNG hochladen */
async function toPng(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {
      throw new Error('Das ist kein lesbares Bild (PNG, JPEG, WebP oder SVG)');
    });
    const w = img.naturalWidth || 600;
    const h = img.naturalHeight || 200;
    const vector = file.type === 'image/svg+xml';
    const scale = Math.min(vector ? Infinity : 1, 1200 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}

function LogoInput({ value, onChange }: { value: number | null; onChange: (id: number | null) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!value) return setSrc(null);
    let url: string | null = null;
    let gone = false;
    fileUrl(`/print-layouts/logo/${value}`)
      .then((u) => {
        url = u;
        if (gone) URL.revokeObjectURL(u);
        else setSrc(u);
      })
      .catch((e) => setError((e as Error).message));
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [value]);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      onChange((await apiDirect<{ id: number }>('/print-layouts/logo', { method: 'POST', body: { data: await toPng(file) } })).id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pl-logo">
      {src && <img src={src} alt="Logo" />}
      <input
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        aria-label="Logo hochladen"
        disabled={busy}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      {value !== null && (
        <button type="button" className="btn" onClick={() => onChange(null)}>
          Logo entfernen
        </button>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/* ───────────── Spalten, Angaben, Bausteine ───────────── */

function ItemList(props: { title: string; help: string; all: Item[]; saved: Saved[] | undefined; rename?: boolean; fixed?: string[]; onChange: (l: Saved[] | undefined) => void }) {
  const rows = rowsOf(props.all, props.saved);
  const fixed = props.fixed ?? [];
  const save = (next: Row[]) => props.onChange(next.map((r) => ({ key: r.key, ...(r.own ? { label: r.own } : {}), hidden: r.hidden })));
  const patch = (key: string, p: Partial<Row>) => save(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const canMove = (i: number, by: number) => !fixed.includes(rows[i].key) && !!rows[i + by] && !fixed.includes(rows[i + by].key);
  const move = (i: number, by: number) => {
    const next = [...rows];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    save(next);
  };
  return (
    <section className="au-block">
      <h3>
        {props.title}
        {props.saved && (
          <button type="button" className="btn small" onClick={() => props.onChange(undefined)}>
            <RotateCcw size={13} aria-hidden /> Standard
          </button>
        )}
      </h3>
      <p className="field-help">{props.help}</p>
      <ul className="pl-items">
        {rows.map((r, i) => (
          <li key={r.key} className={r.hidden ? 'off' : undefined}>
            {r.locked ? (
              <Lock size={14} role="img" aria-label="immer dabei" />
            ) : (
              <input type="checkbox" checked={!r.hidden} aria-label={`${r.label} drucken`} onChange={(e) => patch(r.key, { hidden: !e.target.checked })} />
            )}
            {props.rename ? (
              <input type="text" maxLength={40} value={r.own ?? ''} placeholder={r.label} aria-label={`Bezeichnung für ${r.label}`} disabled={r.hidden} onChange={(e) => patch(r.key, { own: e.target.value })} />
            ) : (
              <span>{r.label}</span>
            )}
            <button type="button" className="icon-btn" aria-label={`${r.label} nach oben`} disabled={!canMove(i, -1)} onClick={() => move(i, -1)}>
              <ArrowUp size={15} />
            </button>
            <button type="button" className="icon-btn" aria-label={`${r.label} nach unten`} disabled={!canMove(i, 1)} onClick={() => move(i, 1)}>
              <ArrowDown size={15} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ───────────── Vorschau ───────────── */

function Preview({ spec, companyId, document, label }: { spec: PrintSpec; companyId: number | null; document: string; label: string }) {
  const [pages, setPages] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const run = useRef(0);
  const body = JSON.stringify({ spec, companyId, document });
  useEffect(() => {
    const mine = ++run.current;
    setBusy(true);
    const t = setTimeout(() => {
      apiDirect<{ pages: string[] }>('/print-layouts/preview', { method: 'POST', body: JSON.parse(body) })
        .then((r) => {
          if (mine !== run.current) return;
          setPages(r.pages);
          setError(null);
        })
        .catch((e) => mine === run.current && setError((e as Error).message))
        .finally(() => mine === run.current && setBusy(false));
    }, 400);
    return () => {
      clearTimeout(t);
      run.current++;
    };
  }, [body]);
  return (
    <div className="pl-preview" aria-busy={busy}>
      <p className="muted">
        Vorschau: {label} mit Beispieldaten {busy && '– wird gedruckt …'}
      </p>
      {error && (
        <p className="banner error" role="alert">
          {error}
        </p>
      )}
      {pages.map((p, i) => (
        <img key={i} src={p} alt={`Vorschau ${label}, Seite ${i + 1}`} className={busy ? 'busy' : undefined} />
      ))}
    </div>
  );
}
