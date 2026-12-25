import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Fuel, Gauge, Upload } from 'lucide-react';
import { api, ApiError, fileToUpload, fileUrl } from '../api';
import { FilePick, RestoredNote, useKeptForm, type Picked } from '../components/KeptForm';
import { Dropdown } from '../components/Layout';
import { PageHead } from '../components/PageHead';

/**
 * „Tanken und Kilometer“ (mobil zuerst): Tankung mit Beleg-Foto eintragen, Kilometerstand melden,
 * eigene Tankungen mit Verbrauch und Kosten je km sehen. Die Fuhrparkverwaltung sieht zusätzlich
 * die Übersicht je Fahrzeug, Auffälligkeiten und liest Kartenabrechnungen (CSV) ein.
 */
interface Card {
  id: number;
  kind: string;
  provider: string;
  number: string;
  validUntil: string | null;
}
interface Vehicle {
  id: number;
  name: string;
  licensePlate: string | null;
  type: string;
  fuelType: string | null;
  odometer: number | null;
  odometerDay: string | null;
  driverId: number | null;
  cards: Card[];
}
interface Fueling {
  id: number;
  vehicleId: number;
  vehicleName: string;
  day: string;
  liters: string;
  amount: string;
  km: number | null;
  fullTank: boolean;
  fuel: string | null;
  cardId: number | null;
  station: string | null;
  consumption: string | null;
  costPerKm: string | null;
  warning: string | null;
  source: string;
  fileIds: number[];
  editable: boolean;
}
interface Due {
  id: number;
  name: string;
  state: 'due' | 'overdue';
  nextKm: number | null;
  nextDay: string | null;
  vehicleName: string;
  odometer: number | null;
}
interface SelfData {
  employeeId: number | null;
  today: string;
  myVehicle: number | null;
  manager: boolean;
  vehicles: Vehicle[];
  fuelings: Fueling[];
  due: Due[];
}
interface OverviewRow {
  id: number;
  name: string;
  licensePlate: string | null;
  odometer: number | null;
  odometerDay: string | null;
  fuelings: number;
  liters: string | null;
  fuelCost: string | null;
  consumption: string | null;
  costPerKm: string | null;
  warnings: number;
  contractCost: string;
  overdue: number;
  due: number;
}
interface Overview {
  vehicles: OverviewRow[];
  warnings: { id: number; day: string; liters: string; amount: string; km: number | null; warning: string; vehicleName: string; employeeName: string | null }[];
  canImport: boolean;
}
interface ImportResult {
  imported: number;
  merged: number;
  duplicates: number;
  unmatched: number;
  invalid: number;
  warnings: number;
  dryRun: boolean;
  columns: Record<string, string>;
  rows: { line: number; status: string; message: string | null }[];
}
interface Form {
  id: number | null;
  vehicleId: string;
  day: string;
  liters: string;
  amount: string;
  km: string;
  fullTank: boolean;
  cardId: string;
  station: string;
  files: Picked[];
}

const num = (s: string) => {
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const de = (v: string | number | null | undefined, digits = 2) => (v === null || v === undefined || v === '' ? '–' : Number(v).toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const dateDe = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const STATUS: Record<string, string> = { imported: 'neu', merged: 'ergänzt', duplicate: 'doppelt', nomatch: 'kein Fahrzeug', invalid: 'ungültig' };

export function MyFleet() {
  const qc = useQueryClient();
  const self = useQuery({ queryKey: ['fleet-self'], queryFn: () => api<SelfData>('/fleet/self'), retry: false });
  const data = self.data;
  const overview = useQuery({ queryKey: ['fleet-overview'], queryFn: () => api<Overview>('/fleet/overview'), retry: false, enabled: !!data?.manager });
  const fueling = useKeptForm<Form>('fleet/fueling');
  const odometer = useKeptForm<{ vehicleId: string; day: string; km: string }>('fleet/odometer');
  const { form, setForm } = fueling;
  const { form: km, setForm: setKm } = odometer;
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string; fields?: Record<string, string> } | null>(null);
  const [csv, setCsv] = useState<{ name: string; text: string } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const fieldErr = (k: string) => message?.fields?.[k];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['fleet-self'] });
    qc.invalidateQueries({ queryKey: ['fleet-overview'] });
    qc.invalidateQueries({ queryKey: ['list', 'vehicle_fueling'] });
  };
  const fail = (e: unknown) => setMessage({ kind: 'error', text: (e as Error).message, fields: (e as ApiError).fields });

  const blank = (): Form => {
    const v = data?.vehicles.find((x) => x.id === data.myVehicle) ?? data?.vehicles[0];
    return { id: null, vehicleId: v ? String(v.id) : '', day: data?.today ?? '', liters: '', amount: '', km: '', fullTank: true, cardId: v?.cards.find((c) => c.kind === 'fuel')?.id ? String(v!.cards.find((c) => c.kind === 'fuel')!.id) : '', station: '', files: [] };
  };

  const save = useMutation({
    mutationFn: async (f: Form) => {
      const files = await Promise.all(f.files.map((x) => fileToUpload(x.file)));
      const body = {
        vehicleId: Number(f.vehicleId),
        day: f.day,
        liters: num(f.liters),
        amount: num(f.amount),
        km: f.km.trim() ? Math.round(num(f.km)) : null,
        fullTank: f.fullTank,
        cardId: f.cardId ? Number(f.cardId) : null,
        station: f.station.trim() || null,
      };
      return fueling.send('speichern', async (requestId) => {
        if (f.id) {
          await api(`/fleet/self/fueling/${f.id}`, { method: 'POST', body });
          for (const [i, file] of files.entries()) await api(`/fleet/self/fueling/${f.id}/attachments`, { method: 'POST', body: file, requestId: f.files[i].id });
          return { message: 'Gespeichert' };
        }
        return api<{ message: string; warning: string | null }>('/fleet/self/fueling', { method: 'POST', body: { ...body, files }, requestId });
      });
    },
    onSuccess: (r) => {
      fueling.close();
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: fail,
  });
  const saveKm = useMutation({
    mutationFn: (k: { vehicleId: string; day: string; km: string }) =>
      odometer.send('melden', (requestId) => api('/fleet/self/odometer', { method: 'POST', body: { vehicleId: Number(k.vehicleId), day: k.day, km: Math.round(num(k.km)) }, requestId })),
    onSuccess: (r) => {
      odometer.close();
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/fleet/self/fueling/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setMessage({ kind: 'ok', text: 'Gelöscht' });
      refresh();
    },
    onError: fail,
  });
  const runImport = useMutation({
    mutationFn: ({ text, dryRun }: { text: string; dryRun: boolean }) => api<ImportResult>('/fleet/import', { method: 'POST', body: { csv: text, dryRun } }),
    onSuccess: (r) => {
      setResult(r);
      if (!r.dryRun) {
        setMessage({ kind: 'ok', text: `Import abgeschlossen: ${r.imported} neu, ${r.merged} ergänzt, ${r.duplicates} doppelt übersprungen` });
        setCsv(null);
        refresh();
      }
    },
    onError: (e) => {
      setResult(null);
      fail(e);
    },
  });

  const vehicle = (id: string) => data?.vehicles.find((v) => String(v.id) === id);
  const openReceipt = async (id: number) => window.open(await fileUrl(`/fleet/files/${id}`), '_blank');
  const edit = (f: Fueling) =>
    fueling.open({ id: f.id, vehicleId: String(f.vehicleId), day: f.day, liters: String(f.liters).replace('.', ','), amount: String(f.amount).replace('.', ','), km: f.km === null ? '' : String(f.km), fullTank: f.fullTank, cardId: f.cardId ? String(f.cardId) : '', station: f.station ?? '', files: [] });

  const fv = form ? vehicle(form.vehicleId) : undefined;
  const ppl = form && num(form.liters) > 0 && num(form.amount) > 0 ? num(form.amount) / num(form.liters) : null;
  const kmHint = form && fv?.odometer && form.km.trim() && Math.round(num(form.km)) <= fv.odometer ? `Zuletzt gemeldet: ${fv.odometer.toLocaleString('de-DE')} km – bitte den Stand prüfen` : null;

  return (
    <div className="page myexp">
      <PageHead icon="truck" app="Fuhrpark" title="Tanken und Kilometer" />
      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {self.isError && <p className="banner error">{(self.error as Error).message}</p>}

      {data && data.due.length > 0 && (
        <section className="card fleet-due" aria-label="Wartung fällig">
          <h2>Wartung fällig</h2>
          <ul>
            {data.due.map((d) => (
              <li key={d.id} className={d.state === 'overdue' ? 'overdue' : ''}>
                <strong>{d.name}</strong> – {d.vehicleName}
                <span className="muted">
                  {d.nextKm !== null && ` bei ${d.nextKm.toLocaleString('de-DE')} km${d.odometer ? ` (jetzt ${d.odometer.toLocaleString('de-DE')} km)` : ''}`}
                  {d.nextDay && ` bis ${dateDe(d.nextDay)}`}
                </span>
                <span className={`fleet-badge ${d.state}`}>{d.state === 'overdue' ? 'überfällig' : 'bald fällig'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data && !form && !km && (
        <div className="exp-kinds">
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), fueling.open(blank()))}>
            <Fuel size={22} aria-hidden />
            <strong>Tankung</strong>
            <span>Menge, Betrag, Kilometerstand, Beleg</span>
          </button>
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), odometer.open({ vehicleId: String(data.myVehicle ?? data.vehicles[0]?.id ?? ''), day: data.today, km: '' }))}>
            <Gauge size={22} aria-hidden />
            <strong>Kilometerstand</strong>
            <span>ohne Tanken melden</span>
          </button>
        </div>
      )}

      {data && <RestoredNote at={fueling.restored ?? odometer.restored} onDiscard={() => (setMessage(null), void fueling.discard(), void odometer.discard())} />}

      {km && data && (
        <form
          className="leave-form card exp-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            saveKm.mutate(km);
          }}
        >
          <h2>Kilometerstand melden</h2>
          <label>
            Fahrzeug
            <select required value={km.vehicleId} onChange={(e) => setKm({ ...km, vehicleId: e.target.value })}>
              {data.vehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} {v.licensePlate ? `(${v.licensePlate})` : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="leave-dates">
            <label>
              Datum
              <input type="date" required max={data.today} value={km.day} onChange={(e) => setKm({ ...km, day: e.target.value })} />
            </label>
            <label>
              Kilometerstand
              <input required inputMode="numeric" value={km.km} placeholder={vehicle(km.vehicleId)?.odometer ? String(vehicle(km.vehicleId)!.odometer) : ''} aria-invalid={!!fieldErr('km')} onChange={(e) => setKm({ ...km, km: e.target.value })} />
              {fieldErr('km') && <span className="field-error">{fieldErr('km')}</span>}
            </label>
          </div>
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={saveKm.isPending}>
              Melden
            </button>
            <button type="button" className="btn" onClick={() => void odometer.discard()}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      {form && data && (
        <form
          className="leave-form card exp-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            save.mutate(form);
          }}
        >
          <h2>{form.id ? 'Tankung ändern' : 'Tankung eintragen'}</h2>
          <label>
            Fahrzeug
            <select
              required
              value={form.vehicleId}
              onChange={(e) => setForm({ ...form, vehicleId: e.target.value, cardId: vehicle(e.target.value)?.cards.find((c) => c.kind === 'fuel')?.id.toString() ?? '' })}
            >
              {data.vehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} {v.licensePlate ? `(${v.licensePlate})` : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="leave-dates">
            <label>
              Datum
              <input type="date" required max={data.today} value={form.day} aria-invalid={!!fieldErr('day')} onChange={(e) => setForm({ ...form, day: e.target.value })} />
              {fieldErr('day') && <span className="field-error">{fieldErr('day')}</span>}
            </label>
            <label>
              Kilometerstand
              <input inputMode="numeric" value={form.km} placeholder={fv?.odometer ? String(fv.odometer) : ''} aria-invalid={!!fieldErr('km')} onChange={(e) => setForm({ ...form, km: e.target.value })} />
              {fieldErr('km') && <span className="field-error">{fieldErr('km')}</span>}
              {kmHint && <span className="field-error">{kmHint}</span>}
            </label>
          </div>
          <div className="leave-dates">
            <label>
              {fv?.fuelType === 'electric' ? 'Menge (kWh)' : 'Menge (Liter)'}
              <input required inputMode="decimal" value={form.liters} placeholder="65,4" aria-invalid={!!fieldErr('liters')} onChange={(e) => setForm({ ...form, liters: e.target.value })} />
              {fieldErr('liters') && <span className="field-error">{fieldErr('liters')}</span>}
            </label>
            <label>
              Betrag (€)
              <input required inputMode="decimal" value={form.amount} placeholder="112,35" aria-invalid={!!fieldErr('amount')} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
              {fieldErr('amount') && <span className="field-error">{fieldErr('amount')}</span>}
            </label>
          </div>
          {ppl !== null && <p className="muted exp-preview">{de(ppl, 3)} € je {fv?.fuelType === 'electric' ? 'kWh' : 'Liter'}</p>}
          <label className="check">
            <input type="checkbox" checked={form.fullTank} onChange={(e) => setForm({ ...form, fullTank: e.target.checked })} /> Vollgetankt <span className="muted">(nur dann lässt sich der Verbrauch berechnen)</span>
          </label>
          <div className="leave-dates">
            {fv && fv.cards.length > 0 && (
              <label>
                <span>
                  Karte <span className="muted">(optional)</span>
                </span>
                <select value={form.cardId} onChange={(e) => setForm({ ...form, cardId: e.target.value })}>
                  <option value="">bar / private Karte</option>
                  {fv.cards.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.provider} …{c.number.replace(/\s/g, '').slice(-4)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <span>
                Tankstelle <span className="muted">(optional)</span>
              </span>
              <input value={form.station} maxLength={120} onChange={(e) => setForm({ ...form, station: e.target.value })} />
            </label>
          </div>
          <FilePick label="Foto vom Beleg" files={form.files} onChange={(files) => setForm({ ...form, files })} />
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={save.isPending}>
              Speichern
            </button>
            <button type="button" className="btn" onClick={() => void fueling.discard()}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      {data && (
        <section aria-label="Meine Tankungen">
          <div className="exp-list-head">
            <h2>Meine Tankungen</h2>
          </div>
          {data.fuelings.length === 0 && <p className="muted">In den letzten 120 Tagen wurde nichts eingetragen.</p>}
          <ul className="fleet-list">
            {data.fuelings.map((f) => (
              <li key={f.id} className="card">
                <div className="fleet-row">
                  <strong>
                    {dateDe(f.day)} – {f.vehicleName}
                  </strong>
                  <span className="num">{de(f.amount)} €</span>
                </div>
                <div className="muted fleet-row">
                  <span>
                    {de(f.liters, 1)} {f.fuel === 'electric' ? 'kWh' : 'l'}
                    {f.km !== null && ` · ${f.km.toLocaleString('de-DE')} km`}
                    {f.station && ` · ${f.station}`}
                    {!f.fullTank && ' · Teilbetankung'}
                  </span>
                  <span>{f.consumption ? `${de(f.consumption, 1)} je 100 km · ${de(f.costPerKm, 3)} €/km` : ''}</span>
                </div>
                {f.warning && <p className="fleet-warn">{f.warning}</p>}
                <span className="exp-row-actions">
                  {f.fileIds.map((id, i) => (
                    <button key={id} type="button" className="btn small" onClick={() => openReceipt(id)}>
                      Beleg {f.fileIds.length > 1 ? i + 1 : ''}
                    </button>
                  ))}
                  {f.source !== 'manual' && <span className="muted">aus der Kartenabrechnung</span>}
                  {f.editable && (
                    <>
                      <button type="button" className="btn small" onClick={() => (setMessage(null), edit(f))}>
                        Ändern
                      </button>
                      <Dropdown className="btn-menu small" closeOnPick label="Mehr" title="Weitere Aktionen" disabled={remove.isPending}>
                        <button type="button" className="danger" onClick={() => window.confirm('Tankung löschen?') && remove.mutate(f.id)}>
                          Löschen
                        </button>
                      </Dropdown>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data?.manager && overview.data && (
        <>
          <section aria-label="Fahrzeuge im Überblick">
            <div className="exp-list-head">
              <h2>Fahrzeuge im Überblick</h2>
              <span className="muted">letzte 12 Monate</span>
            </div>
            <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle, seitlich verschiebbar">
              <table className="fleet-table">
                <thead>
                  <tr>
                    <th>Fahrzeug</th>
                    <th className="num">km-Stand</th>
                    <th className="num">Verbrauch /100 km</th>
                    <th className="num">€ je km</th>
                    <th className="num">Kraftstoff €</th>
                    <th className="num">Verträge € / Jahr</th>
                    <th>Wartung</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.data.vehicles.map((v) => (
                    <tr key={v.id}>
                      <td>
                        {v.name} <span className="muted">{v.licensePlate}</span>
                      </td>
                      <td className="num">{v.odometer?.toLocaleString('de-DE') ?? '–'}</td>
                      <td className="num">{de(v.consumption, 1)}</td>
                      <td className="num">{de(v.costPerKm, 3)}</td>
                      <td className="num">{de(v.fuelCost)}</td>
                      <td className="num">{Number(v.contractCost) > 0 ? de(v.contractCost) : '–'}</td>
                      <td>{v.overdue > 0 ? <span className="fleet-badge overdue">{v.overdue} überfällig</span> : v.due > 0 ? <span className="fleet-badge due">{v.due} bald fällig</span> : '–'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {overview.data.warnings.length > 0 && (
            <section aria-label="Auffälligkeiten">
              <div className="exp-list-head">
                <h2>Auffälligkeiten</h2>
                <span className="muted">letzte 90 Tage</span>
              </div>
              <ul className="fleet-list">
                {overview.data.warnings.map((w) => (
                  <li key={w.id} className="card">
                    <div className="fleet-row">
                      <strong>
                        {dateDe(w.day)} – {w.vehicleName}
                      </strong>
                      <span className="muted">{w.employeeName ?? 'Kartenabrechnung'}</span>
                    </div>
                    <p className="fleet-warn">{w.warning}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {overview.data.canImport && (
            <section className="card fleet-import" aria-label="Kartenabrechnung einlesen">
              <h2>Kartenabrechnung einlesen</h2>
              <p className="muted">CSV-Datei von DKV, Shell, UTA o. ä. Die Spalten werden erkannt, Tankungen anhand von Kartennummer oder Kennzeichen zugeordnet. Schon erfasste Tankungen werden nicht doppelt angelegt, von Hand erfasste ergänzt.</p>
              <label className="exp-photo">
                <span>
                  <Upload size={18} aria-hidden /> CSV-Datei wählen
                </span>
                <input
                  type="file"
                  accept=".csv,.txt,text/csv"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    setResult(null);
                    if (!file) return setCsv(null);
                    setCsv({ name: file.name, text: await file.text() });
                    runImport.mutate({ text: await file.text(), dryRun: true });
                  }}
                />
                {csv && <span className="muted">{csv.name}</span>}
              </label>
              {result && (
                <div aria-live="polite">
                  <p>
                    <strong>{result.dryRun ? 'Vorschau:' : 'Ergebnis:'}</strong> {result.imported} neu · {result.merged} ergänzt · {result.duplicates} doppelt · {result.unmatched} ohne Fahrzeug · {result.invalid} ungültig
                  </p>
                  {result.rows.some((r) => r.status !== 'imported') && (
                    <ul className="fleet-import-rows">
                      {result.rows
                        .filter((r) => r.status !== 'imported')
                        .slice(0, 30)
                        .map((r) => (
                          <li key={r.line}>
                            Zeile {r.line}: {STATUS[r.status] ?? r.status}
                            {r.message && <span className="muted"> – {r.message}</span>}
                          </li>
                        ))}
                    </ul>
                  )}
                  {result.dryRun && csv && result.imported + result.merged > 0 && (
                    <button type="button" className="btn primary" disabled={runImport.isPending} onClick={() => runImport.mutate({ text: csv.text, dryRun: false })}>
                      {result.imported + result.merged} Tankungen übernehmen
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
