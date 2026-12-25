import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChangeEvent, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, fileToUpload } from '../api';
import { PageHead } from '../components/PageHead';
import { toNumber } from '../number';

/**
 * Bankabgleich: Kontoauszug (camt.053/052/054) einlesen, Eindeutiges ordnet Kraken selbst zu,
 * der Rest steht hier mit Vorschlägen – ein Klick ordnet zu, eine Suche findet jede offene Rechnung.
 */
interface Suggestion {
  /**
   * return = Rücklastschrift: id ist die Zahlung, die zurückgenommen wird.
   * debit = Einzug eines Lastschrift-Laufs (id = Zahlung), debit_run = Sammelgutschrift eines Laufs (id = Lauf):
   * die Zahlung ist schon gebucht, die Zuordnung verknüpft sie nur mit dem Umsatz.
   * transfer / transfer_run = ebenso eine Überweisung bzw. die Sammelbuchung eines Zahlungslaufs (Lieferanten).
   * set = Verrechnung (Rechnung minus Gutschrift): alle `items` zusammen zuordnen.
   */
  model: 'invoice' | 'vendor_bill' | 'return' | 'debit' | 'debit_run' | 'transfer' | 'transfer_run' | 'set';
  id: number;
  label: string;
  amount: number;
  writeoff?: number;
  /** Grund des Ausgleichs ohne Zahlung (Standard Skonto); construction_tax = 15 % Bauabzugsteuer vom Kunden einbehalten */
  writeoffReason?: 'skonto' | 'construction_tax';
  reason: string;
  items?: { model: 'invoice' | 'vendor_bill'; id: number; amount: number }[];
}
const WRITEOFF_LABEL: Record<string, string> = { skonto: 'Skonto', construction_tax: 'Bauabzugsteuer' };
interface Assigned {
  model: 'invoice' | 'vendor_bill';
  id: number;
  number: string | null;
  amount: number;
  writeoff: number;
  reason: string | null;
}
interface Line {
  id: number;
  bookingDate: string;
  amount: string;
  currency: string;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  remittance: string | null;
  reversal: boolean;
  returnReason: string | null;
  state: 'open' | 'partial' | 'matched' | 'ignored';
  matchedAmount: string;
  note: string | null;
  partnerName: string | null;
  statementName: string;
  suggestions: Suggestion[] | null;
  assigned: Assigned[];
}
interface Lines {
  counts: Record<string, { n: number; sum: number }>;
  items: Line[];
}
interface OpenItem {
  model: 'invoice' | 'vendor_bill';
  id: number;
  label: string;
  amount: number;
  due: string | null;
  skontoUntil?: string | null;
  skontoAmount?: number;
  /** Gegenrichtung zum Umsatz (z. B. Gutschrift bei einem Zahlungseingang): wird mit dem gewählten Beleg verrechnet */
  net?: boolean;
}
type PickItem = { model: string; id: number; amount?: number; writeoff?: number; writeoffReason?: string | null };

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const date = (d: string | null | undefined) => (d ? d.split('-').reverse().join('.') : '');
const iban = (s: string | null) => (s ? s.replace(/(.{4})/g, '$1 ').trim() : '');
const linkOf = (a: { model: string; id: number }) => `/m/${a.model}/${a.id}`;

export function BankReconcile() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'open' | 'done'>('open');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const lines = useQuery({ queryKey: ['bank', 'lines', tab], queryFn: () => api<Lines>(`/bank/lines?state=${tab}`) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['bank'] });

  const upload = useMutation({
    mutationFn: async (files: FileList) => {
      const out: string[] = [];
      for (const f of Array.from(files)) {
        const u = await fileToUpload(f);
        const r = await api<{ statements: { name: string; lines: number; duplicates: number; matched: number; already: boolean; warning?: string | null }[] }>('/bank/statements', {
          method: 'POST',
          body: { name: u.name, data: u.data },
        });
        for (const s of r.statements) {
          out.push(
            s.already
              ? `${f.name}: schon eingelesen`
              : `${s.lines} Umsätze eingelesen, ${s.matched} automatisch zugeordnet${s.duplicates ? `, ${s.duplicates} schon bekannt` : ''}${s.warning ? ` – ${s.warning}` : ''}`,
          );
        }
      }
      return out.join(' · ');
    },
    onSuccess: (text) => {
      setMsg({ ok: true, text });
      setTab('open');
      refresh();
    },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });
  const rematch = useMutation({
    mutationFn: () => api<{ matched: number }>('/bank/rematch', { method: 'POST', body: {} }),
    onSuccess: (r) => {
      setMsg({ ok: true, text: r.matched ? `${r.matched} weitere Umsätze zugeordnet` : 'Nichts Neues eindeutig zuzuordnen' });
      refresh();
    },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  });

  const c = lines.data?.counts ?? {};
  const openN = (c.open?.n ?? 0) + (c.partial?.n ?? 0);
  const openSum = (c.open?.sum ?? 0) + (c.partial?.sum ?? 0);

  return (
    <div className="page bank">
      <PageHead
        icon="bank"
        app="Faktura"
        title="Bankabgleich"
        crumbs={[{ label: 'Faktura' }, { label: 'Kontoauszüge', to: '/m/bank_statement' }, { label: 'Bankabgleich' }]}
        sub={lines.data ? (openN ? `${openN} Umsätze offen · ${eur(openSum)} nicht zugeordnet` : 'Alle Umsätze zugeordnet') : ' '}
      >
        <button type="button" className="btn" onClick={() => rematch.mutate()} disabled={rematch.isPending || !openN}>
          Erneut zuordnen
        </button>
        <button type="button" className="btn primary" onClick={() => file.current?.click()} disabled={upload.isPending}>
          {upload.isPending ? 'Wird eingelesen …' : 'Kontoauszug einlesen'}
        </button>
        <input
          ref={file}
          type="file"
          accept=".xml,.camt,application/xml,text/xml"
          multiple
          hidden
          onChange={(e: ChangeEvent<HTMLInputElement>) => {
            if (e.target.files?.length) upload.mutate(e.target.files);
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
        <button type="button" role="tab" aria-selected={tab === 'open'} className={tab === 'open' ? 'on' : ''} onClick={() => setTab('open')}>
          Offen{openN ? <span className="tab-count">{openN}</span> : null}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'done'} className={tab === 'done' ? 'on' : ''} onClick={() => setTab('done')}>
          Erledigt
        </button>
      </div>

      {lines.data && !lines.data.items.length && (
        <div className="empty bank-empty">
          {tab === 'open' ? (
            <>
              <p>Keine offenen Umsätze.</p>
              <p className="muted">
                Den Tagesauszug im Online-Banking als <strong>camt.053</strong> (XML) herunterladen und hier einlesen. Zahlungen mit Rechnungsnummer im
                Verwendungszweck ordnet Kraken selbst zu.
              </p>
            </>
          ) : (
            <p>Noch nichts zugeordnet.</p>
          )}
        </div>
      )}

      <ul className="bank-list">
        {lines.data?.items.map((l) => <BankLine key={l.id} line={l} onDone={refresh} onMessage={setMsg} />)}
      </ul>
    </div>
  );
}

function BankLine({ line, onDone, onMessage }: { line: Line; onDone: () => void; onMessage: (m: { ok: boolean; text: string }) => void }) {
  const amount = Number(line.amount);
  const free = Math.round((Math.abs(amount) - Number(line.matchedAmount)) * 100) / 100;
  const [searching, setSearching] = useState(false);
  const [ignoring, setIgnoring] = useState(false);
  const [note, setNote] = useState('');
  const run = useMutation({
    mutationFn: (p: { url: string; body?: unknown }) => api(p.url, { method: 'POST', body: p.body ?? {} }),
    onSuccess: () => {
      setSearching(false);
      setIgnoring(false);
      onDone();
    },
    onError: (e) => onMessage({ ok: false, text: (e as ApiError).message }),
  });
  const assign = (items: { model: string; id: number; amount?: number; writeoff?: number; writeoffReason?: string | null }[]) =>
    run.mutate({ url: `/bank/lines/${line.id}/assign`, body: { items } });
  const done = line.state === 'matched' || line.state === 'ignored';

  return (
    <li className={`bank-line is-${line.state}${amount > 0 ? ' in' : ' out'}`}>
      <div className="bank-main">
        <div className="bank-who">
          <span className="bank-date num">{date(line.bookingDate)}</span>
          <strong>{line.counterpartyName ?? '—'}</strong>
          {line.reversal && <span className="badge warn" title={line.returnReason ? `Rückgabegrund ${line.returnReason}` : undefined}>Rücklastschrift{line.returnReason ? ` ${line.returnReason}` : ''}</span>}
          {line.partnerName && line.partnerName !== line.counterpartyName && <span className="muted">· {line.partnerName}</span>}
        </div>
        <p className="bank-text">{line.remittance ?? <span className="muted">ohne Verwendungszweck</span>}</p>
        {line.counterpartyIban && <p className="bank-iban muted num">{iban(line.counterpartyIban)}</p>}
      </div>
      <div className="bank-amount">
        <span className="num">{line.currency && line.currency !== 'EUR' ? `${amount.toLocaleString('de-DE', { minimumFractionDigits: 2 })} ${line.currency}` : eur(amount)}</span>
        {line.currency && line.currency !== 'EUR' && <small className="badge warn">Fremdwährung</small>}
        {line.state === 'partial' && <small className="muted">noch {eur(free)} frei</small>}
        {line.state === 'ignored' && <small className="muted">{line.note ?? 'ohne Beleg'}</small>}
      </div>

      {line.assigned.length > 0 && (
        <ul className="bank-assigned">
          {line.assigned.map((a) => (
            <li key={`${a.model}${a.id}`}>
              <Link to={linkOf(a)}>{a.number}</Link>
              <span className="num">{eur(a.amount)}</span>
              {a.writeoff > 0 && <span className="muted">+ {eur(a.writeoff)} {WRITEOFF_LABEL[a.reason ?? ''] ?? 'ausgebucht'}</span>}
            </li>
          ))}
          {line.note && line.state !== 'ignored' && <li className="muted">{line.note}</li>}
        </ul>
      )}

      {!done && (
        <div className="bank-do">
          {(line.suggestions ?? []).map((s) => (
            <button key={`${s.model}${s.id}`} type="button" className="bank-sugg" disabled={run.isPending} onClick={() => {
                if (s.model === 'return') {
                  if (window.confirm('Die Zahlung an der Rechnung zurücknehmen? Die Rechnung ist danach wieder offen.')) run.mutate({ url: `/bank/lines/${line.id}/return`, body: { paymentId: s.id } });
                } else if (s.model === 'set') assign(s.items ?? []);
                else if (s.model === 'debit' || s.model === 'debit_run' || s.model === 'transfer' || s.model === 'transfer_run') assign([{ model: s.model, id: s.id }]);
                else assign([{ model: s.model, id: s.id, amount: s.amount, writeoff: s.writeoff ?? 0, writeoffReason: s.writeoff ? (s.writeoffReason ?? 'skonto') : null }]);
              }}>
              <span className="bank-sugg-label">{s.label}</span>
              <span className="bank-sugg-why">
                {s.reason}
                {s.writeoff ? ` · ${eur(s.amount)} + ${eur(s.writeoff)} ${WRITEOFF_LABEL[s.writeoffReason ?? 'skonto']}` : ''}
              </span>
            </button>
          ))}
          {!(line.suggestions ?? []).length && line.state === 'open' && <p className="muted bank-none">Kein passender Beleg gefunden.</p>}
          <div className="bank-tools">
            <button type="button" className="btn small" onClick={() => setSearching((v) => !v)} aria-expanded={searching}>
              {amount > 0 ? 'Rechnung suchen' : 'Beleg suchen'}
            </button>
            {line.state === 'open' && (
              <button type="button" className="btn small" onClick={() => setIgnoring((v) => !v)} aria-expanded={ignoring}>
                Ohne Beleg
              </button>
            )}
            {line.state === 'partial' && (
              <button type="button" className="btn small" disabled={run.isPending} onClick={() => run.mutate({ url: `/bank/lines/${line.id}/unassign` })}>
                Zuordnung lösen
              </button>
            )}
          </div>
          {ignoring && (
            <form
              className="bank-ignore"
              onSubmit={(e) => {
                e.preventDefault();
                run.mutate({ url: `/bank/lines/${line.id}/ignore`, body: { note: note || undefined } });
              }}
            >
              <input autoFocus placeholder="z. B. Bankgebühr, Lohn, Steuer" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Bemerkung" />
              <button type="submit" className="btn small primary" disabled={run.isPending}>
                Als „ohne Beleg“ ablegen
              </button>
            </form>
          )}
          {searching && <OpenItemSearch kind={amount > 0 ? 'in' : 'out'} free={free} date={line.bookingDate} busy={run.isPending} onPick={assign} />}
        </div>
      )}

      {done && (
        <div className="bank-tools">
          {line.state === 'matched' && (
            <button type="button" className="btn small" disabled={run.isPending} onClick={() => run.mutate({ url: `/bank/lines/${line.id}/unassign` })}>
              Zuordnung lösen
            </button>
          )}
          {line.state === 'ignored' && (
            <button type="button" className="btn small" disabled={run.isPending} onClick={() => run.mutate({ url: `/bank/lines/${line.id}/reopen` })}>
              Wieder öffnen
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Offene Belege suchen: bei Eingängen Kundenrechnungen und Erstattungen von Lieferanten, bei Abbuchungen Eingangsrechnungen und
 * Erstattungen an Kunden. Belege der Gegenrichtung („Verrechnen: …“) werden gesammelt und mit dem gewählten Beleg zusammen
 * zugeordnet – z. B. eine Überweisung über Rechnung minus Gutschrift.
 */
function OpenItemSearch(props: { kind: 'in' | 'out'; free: number; date: string; busy: boolean; onPick: (items: PickItem[]) => void }) {
  const [q, setQ] = useState('');
  const [choice, setChoice] = useState<OpenItem | null>(null);
  const [nets, setNets] = useState<OpenItem[]>([]);
  const netSum = Math.round(nets.reduce((a, n) => a + n.amount, 0) * 100) / 100;
  const netList = nets.length > 0 && (
    <ul className="bank-net">
      {nets.map((n) => (
        <li key={`${n.model}${n.id}`}>
          <span>verrechnet mit {n.label.replace(/^Verrechnen: /, '')}</span> <span className="num">−{eur(n.amount)}</span>{' '}
          <button type="button" className="btn small" onClick={() => setNets((v) => v.filter((x) => x !== n))} aria-label="Nicht verrechnen">
            ✕
          </button>
        </li>
      ))}
    </ul>
  );
  const withNets = (it: PickItem) => props.onPick([...nets.map((n) => ({ model: n.model, id: n.id, amount: n.amount })), it]);
  const [amount, setAmount] = useState('');
  const [rest, setRest] = useState<'open' | 'skonto' | 'difference' | 'construction_tax'>('open');
  const { data } = useQuery({
    queryKey: ['bank', 'open-items', props.kind, q],
    queryFn: () => api<{ items: OpenItem[] }>(`/bank/open-items?kind=${props.kind}&q=${encodeURIComponent(q)}`),
    staleTime: 5_000,
  });
  const items = useMemo(() => data?.items ?? [], [data]);

  if (choice) {
    const pay = toNumber(amount) || 0;
    const diff = Math.round((choice.amount - pay) * 100) / 100;
    const skontoOk = !!choice.skontoUntil && props.date <= choice.skontoUntil && diff > 0 && diff <= (choice.skontoAmount ?? 0) + 0.01;
    // Kunde hat 15 % Bauabzugsteuer einbehalten: Rest = 15 % von Zahlung plus Rest (die Datenbank prüft genauso)
    const taxOk = diff > 0 && Math.abs(diff - Math.round(((pay + diff) * 15)) / 100) <= 0.01;
    return (
      <form
        className="bank-pick"
        onSubmit={(e) => {
          e.preventDefault();
          if (choice.model === 'vendor_bill') return withNets({ model: choice.model, id: choice.id });
          withNets({ model: choice.model, id: choice.id, amount: pay, writeoff: rest !== 'open' && diff > 0 ? diff : 0, writeoffReason: rest !== 'open' && diff > 0 ? rest : null });
        }}
      >
        <p>
          <strong>{choice.label}</strong> <span className="muted">offen {eur(choice.amount)}</span>
        </p>
        {netList}
        {choice.model === 'invoice' && (
          <div className="bank-pick-row">
            <label>
              <span>Betrag</span>
              <input inputMode="decimal" className="num right" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
            </label>
            {diff > 0.004 && (
              <label>
                <span>Rest {eur(diff)}</span>
                <select value={rest} onChange={(e) => setRest(e.target.value as typeof rest)}>
                  <option value="open">bleibt offen</option>
                  {skontoOk && <option value="skonto">ist Skonto</option>}
                  <option value="difference">als Differenz ausbuchen</option>
                  {taxOk && <option value="construction_tax">ist Bauabzugsteuer (15 %)</option>}
                </select>
              </label>
            )}
          </div>
        )}
        <div className="bank-tools">
          <button type="submit" className="btn small primary" disabled={props.busy || (choice.model === 'invoice' && !(pay > 0))}>
            Zuordnen
          </button>
          <button type="button" className="btn small" onClick={() => setChoice(null)}>
            Andere wählen
          </button>
        </div>
      </form>
    );
  }
  return (
    <div className="bank-search">
      <input
        autoFocus
        type="search"
        placeholder={props.kind === 'in' ? 'Rechnungs- oder Gutschriftnummer, Kunde, Lieferant oder Betrag' : 'Eingangsrechnung, Lieferant, Gutschrift oder Kunde'}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label="Offene Belege suchen"
      />
      {netList}
      {nets.length > 0 && <p className="muted">Jetzt den Beleg wählen, mit dem verrechnet wird.</p>}
      <ul>
        {items.map((it) => (
          <li key={`${it.model}${it.id}`}>
            <button
              type="button"
              onClick={() => {
                if (it.net) {
                  setNets((v) => (v.some((x) => x.model === it.model && x.id === it.id) ? v : [...v, it]));
                  return;
                }
                setChoice(it);
                setAmount(Math.min(props.free + netSum, it.amount).toFixed(2).replace('.', ','));
                setRest('open');
              }}
            >
              <span>{it.label}</span>
              <span className="num">{eur(it.amount)}</span>
              {it.due && <small className="muted">fällig {date(it.due)}</small>}
            </button>
          </li>
        ))}
        {data && !items.length && <li className="muted">Nichts Offenes gefunden.</li>}
      </ul>
    </div>
  );
}
