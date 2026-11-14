import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { api, ApiError } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * „Meine Leistung“ (mobil zuerst): Tagesvorgaben sehen, geschaffte Stückzahl eintragen, Bonus im Monat verfolgen.
 */
interface Target {
  id: number;
  projectId: number;
  project: string;
  unitTypeId: number;
  unitType: string;
  unitLabel: string;
  perDay: number;
  bonusRate: number;
}
interface Output {
  id: number;
  day: string;
  projectId: number;
  project: string;
  unitTypeId: number;
  unitType: string;
  unitLabel: string;
  quantity: number;
  target: number | null;
  bonus: number;
  state: 'entered' | 'approved';
  exported: boolean;
}
interface SelfData {
  employee: number | null;
  day: string;
  editDays?: number;
  targets: Target[];
  outputs: Output[];
  absences?: { day: string; part: 'full' | 'half'; type: string }[];
  month: { quantity: number; bonus: number; approved: number };
}

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const dateDe = (iso: string) => iso.split('-').reverse().join('.');
const shift = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const key = (t: { projectId: number; unitTypeId: number }) => `${t.projectId}-${t.unitTypeId}`;

export function MyPerformance() {
  const qc = useQueryClient();
  const self = useQuery({ queryKey: ['performance-self'], queryFn: () => api<SelfData>('/performance/self') });
  const data = self.data;
  const [day, setDay] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const current = day ?? data?.day ?? '';
  const days = data ? Array.from({ length: (data.editDays ?? 7) + 1 }, (_, i) => shift(data.day, -i)) : [];
  const away = data?.absences?.find((a) => a.day === current);
  const outputOf = (t: Target) => data?.outputs.find((o) => o.day === current && o.projectId === t.projectId && o.unitTypeId === t.unitTypeId);
  const valueOf = (t: Target) => values[`${current}|${key(t)}`] ?? String(outputOf(t)?.quantity ?? '');

  const save = useMutation({
    mutationFn: (v: { t: Target; quantity: number }) => api<{ message: string }>('/performance/self', { method: 'POST', body: { projectId: v.t.projectId, unitTypeId: v.t.unitTypeId, day: current, quantity: v.quantity } }),
    onSuccess: (r) => {
      setMessage({ kind: 'ok', text: r.message });
      setValues({});
      void qc.invalidateQueries({ queryKey: ['performance-self'] });
    },
    onError: (e) => setMessage({ kind: 'error', text: e instanceof ApiError ? e.message : 'Speichern ist fehlgeschlagen' }),
  });
  const step = (t: Target, by: number) => setValues((v) => ({ ...v, [`${current}|${key(t)}`]: String(Math.max(0, (Number(valueOf(t)) || 0) + by)) }));

  return (
    <div className="page myexp">
      <PageHead icon="clipboard" app="Projekte" title="Meine Leistung" />
      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {self.isError && <p className="banner error">{(self.error as Error).message}</p>}
      {data && !data.employee && <p className="banner error">Für dein Benutzerkonto ist kein Mitarbeiter hinterlegt.</p>}

      {data && data.employee && (
        <>
          <div className="perf-month card" aria-label="Bonus im Monat">
            <div>
              <span className="muted">Geschafft im Monat</span>
              <strong>{data.month.quantity.toLocaleString('de-DE')}</strong>
            </div>
            <div>
              <span className="muted">Bonus bisher</span>
              <strong>{eur(data.month.bonus)}</strong>
            </div>
            <div>
              <span className="muted">davon freigegeben</span>
              <strong>{eur(data.month.approved)}</strong>
            </div>
          </div>

          <div className="perf-days" role="group" aria-label="Tag wählen">
            {days.map((d) => (
              <button key={d} type="button" className={d === current ? 'perf-day on' : 'perf-day'} aria-pressed={d === current} onClick={() => (setDay(d), setMessage(null))}>
                {d === data.day ? 'Heute' : dateDe(d).slice(0, 5)}
              </button>
            ))}
          </div>

          {away?.part === 'full' && <p className="banner">An diesem Tag bist du abwesend ({away.type}) – es gibt keine Vorgabe.</p>}
          {away?.part === 'half' && <p className="banner">An diesem Tag bist du halbtags abwesend ({away.type}) – die Vorgabe ist halbiert.</p>}
          {data.targets.length === 0 && <p className="muted">Für dich gibt es aktuell keine Tagesvorgabe.</p>}
          <ul className="perf-list">
            {data.targets.map((t) => {
              const o = outputOf(t);
              const val = valueOf(t);
              const n = Number(val) || 0;
              const goal = away?.part === 'half' ? Math.ceil(t.perDay / 2) : t.perDay;
              const pct = Math.min(100, Math.round((n / goal) * 100));
              const over = Math.max(0, n - goal);
              const locked = o?.state === 'approved' || away?.part === 'full';
              return (
                <li key={t.id} className="card perf-card">
                  <div className="fleet-row">
                    <strong>{t.unitType}</strong>
                    <span className="muted">{t.project}</span>
                  </div>
                  <p className="muted perf-goal">
                    Vorgabe {goal.toLocaleString('de-DE')} {t.unitLabel} am Tag{away?.part === 'half' ? ' (halber Tag)' : ''} · {eur(t.bonusRate)} je Mehr-{t.unitLabel}
                  </p>
                  <div className="perf-bar" role="img" aria-label={`${pct} % der Vorgabe`}>
                    <span style={{ width: `${pct}%` }} className={n >= goal ? 'done' : ''} />
                  </div>
                  <div className="perf-entry">
                    <button type="button" className="btn" aria-label="weniger" disabled={locked} onClick={() => step(t, -1)}>
                      <Minus size={18} aria-hidden />
                    </button>
                    <input type="number" inputMode="numeric" min={0} aria-label={`${t.unitType}: geschafft`} value={val} disabled={locked} onChange={(e) => setValues((v) => ({ ...v, [`${current}|${key(t)}`]: e.target.value }))} />
                    <button type="button" className="btn" aria-label="mehr" disabled={locked} onClick={() => step(t, 1)}>
                      <Plus size={18} aria-hidden />
                    </button>
                    <button type="button" className="btn primary" disabled={locked || val === '' || save.isPending} onClick={() => save.mutate({ t, quantity: n })}>
                      Speichern
                    </button>
                  </div>
                  {val !== '' && (
                    <p className="perf-hint">
                      {n >= goal ? `Vorgabe erreicht${over ? `, ${over} darüber → ${eur(over * t.bonusRate)} Bonus` : ''}` : `Noch ${goal - n} bis zur Vorgabe`}
                    </p>
                  )}
                  {o?.state === 'approved' && <p className="muted perf-hint">Dieser Tag ist freigegeben und lässt sich nicht mehr ändern.</p>}
                </li>
              );
            })}
          </ul>

          {data.outputs.length > 0 && (
            <>
              <h2 className="perf-h">Letzte Tage</h2>
              <ul className="fleet-list">
                {data.outputs.map((o) => (
                  <li key={o.id} className="card">
                    <div className="fleet-row">
                      <strong>
                        {dateDe(o.day)} · {o.unitType}
                      </strong>
                      <span>
                        {o.quantity.toLocaleString('de-DE')} {o.unitLabel}
                        {o.target !== null && ` von ${o.target.toLocaleString('de-DE')}`}
                      </span>
                    </div>
                    <div className="fleet-row muted">
                      <span>{o.project}</span>
                      <span>
                        {o.bonus > 0 ? `Bonus ${eur(o.bonus)}` : 'kein Bonus'} · {o.exported ? 'abgerechnet' : o.state === 'approved' ? 'freigegeben' : 'eingetragen'}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
