import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { Link } from 'react-router-dom';
import { PageHead } from '../components/PageHead';
import { useSession } from '../session';

/** Karte: Projekte und Aufträge mit Standort; Aufträge anklicken oder mit einem Rechteck auswählen und einem Monteur zuteilen. */
type OrderState = 'open' | 'assigned' | 'done';
interface ProjectPoint {
  id: number;
  name: string;
  code: string | null;
  state: string;
  lat: number;
  lng: number;
  partner: string | null;
  address: string;
  ordersOpen: number;
  ordersAssigned: number;
  ordersDone: number;
}
interface OrderPoint {
  id: number;
  name: string;
  reference: string | null;
  state: OrderState;
  lat: number;
  lng: number;
  projectId: number;
  project: string;
  employee: string | null;
  plannedDay: string | null;
  notDoneReason: string | null;
}
interface Missing {
  todo: number;
  failed: number;
  noAddress: number;
}
interface Data {
  config: { tileUrl: string; attribution: string };
  projects: ProjectPoint[];
  orders: OrderPoint[];
  missing: { projects: Missing; orders: Missing };
  employees: { id: number; name: string }[];
  projectList: { id: number; name: string }[];
  mayAssign: boolean;
  mayGeocode: boolean;
}
const COLOR: Record<OrderState, string> = { open: '#d9730d', assigned: '#2563eb', done: '#1a7f4b' };
const LABEL: Record<OrderState, string> = { open: 'Offen', assigned: 'Zugeteilt', done: 'Erledigt' };
const dateDe = (iso: string) => iso.split('-').reverse().join('.');
const line = (text: string, cls?: string) => {
  const d = document.createElement('div');
  d.textContent = text;
  if (cls) d.className = cls;
  return d;
};

export default function MapView() {
  const qc = useQueryClient();
  const [project, setProject] = useState('');
  // alter Link oder Lesezeichen, obwohl das Modul aus ist
  const { me } = useSession();
  const off = !!me && !me.modules?.includes('map');
  const mayTurnOn = !!me?.permissions.includes('*');
  const q = useQuery({ queryKey: ['map', project], queryFn: () => api<Data>(`/map/points${project ? `?projectId=${project}` : ''}`), enabled: !off });
  const d = q.data;
  const [shown, setShown] = useState<Record<OrderState | 'projects', boolean>>({ open: true, assigned: true, done: false, projects: true });
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [target, setTarget] = useState('');
  const [day, setDay] = useState('');
  const [boxMode, setBoxMode] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef('');
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const boxRef = useRef(boxMode);
  boxRef.current = boxMode;
  const ordersRef = useRef<OrderPoint[]>([]);

  const toggle = (id: number) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  // Karte einmal aufbauen
  useEffect(() => {
    if (!el.current || !d || map.current) return;
    const m = L.map(el.current, { zoomControl: true }).setView([51.1, 10.4], 6);
    L.tileLayer(d.config.tileUrl, { attribution: d.config.attribution, maxZoom: 19 }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    map.current = m;
    // Rechteck ziehen = Aufträge darin auswählen
    let start: L.LatLng | null = null;
    let rect: L.Rectangle | null = null;
    m.on('mousedown', (e: L.LeafletMouseEvent) => {
      if (!boxRef.current) return;
      start = e.latlng;
      m.dragging.disable();
    });
    m.on('mousemove', (e: L.LeafletMouseEvent) => {
      if (!start) return;
      const b = L.latLngBounds(start, e.latlng);
      if (rect) rect.setBounds(b);
      else rect = L.rectangle(b, { color: '#7c3aed', weight: 1, dashArray: '4' }).addTo(m);
    });
    m.on('mouseup', (e: L.LeafletMouseEvent) => {
      if (!start) return;
      const b = L.latLngBounds(start, e.latlng);
      start = null;
      m.dragging.enable();
      if (rect) {
        rect.remove();
        rect = null;
      }
      const inside = ordersRef.current.filter((o) => o.state !== 'done' && b.contains([o.lat, o.lng])).map((o) => o.id);
      if (inside.length) setPicked((s) => new Set([...s, ...inside]));
    });
    return () => {
      m.remove();
      map.current = null;
    };
  }, [!!d]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (map.current) map.current.getContainer().style.cursor = boxMode ? 'crosshair' : '';
  }, [boxMode]);

  // Punkte zeichnen
  useEffect(() => {
    const g = layer.current;
    if (!g || !d) return;
    g.clearLayers();
    const pts: L.LatLngExpression[] = [];
    ordersRef.current = d.orders.filter((o) => shown[o.state]);
    if (shown.projects) {
      for (const p of d.projects) {
        const mk = L.circleMarker([p.lat, p.lng], { radius: 10, color: '#0f172a', weight: 3, fillColor: '#fff', fillOpacity: 1 });
        const box = document.createElement('div');
        const t = line(p.name, 'map-pop-title');
        box.append(t, line(p.address || p.partner || ''));
        if (p.ordersOpen + p.ordersAssigned + p.ordersDone) box.append(line(`${p.ordersOpen} offen · ${p.ordersAssigned} zugeteilt · ${p.ordersDone} erledigt`, 'map-pop-sub'));
        mk.bindPopup(box).addTo(g);
        pts.push([p.lat, p.lng]);
      }
    }
    for (const o of ordersRef.current) {
      const on = pickedRef.current.has(o.id);
      const mk = L.circleMarker([o.lat, o.lng], { radius: on ? 9 : 7, color: on ? '#7c3aed' : '#fff', weight: on ? 3 : 1.5, fillColor: COLOR[o.state], fillOpacity: 0.95 });
      const box = document.createElement('div');
      box.append(line(o.reference ?? o.name, 'map-pop-title'), line(o.name), line(`${LABEL[o.state]}${o.employee ? ` · ${o.employee}` : ''}${o.plannedDay ? ` · ${dateDe(o.plannedDay)}` : ''}`, 'map-pop-sub'), line(o.project, 'map-pop-sub'));
      if (o.notDoneReason && o.state === 'open') box.append(line(`Nicht erledigt: ${o.notDoneReason}`, 'map-pop-warn'));
      if (d.mayAssign && o.state !== 'done') {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn';
        b.textContent = on ? 'Abwählen' : 'Auswählen';
        b.onclick = () => {
          toggle(o.id);
          mk.closePopup();
        };
        box.append(b);
      }
      mk.bindPopup(box).addTo(g);
      pts.push([o.lat, o.lng]);
    }
    const key = `${project}|${d.projects.length}|${d.orders.length}`;
    if (map.current && pts.length && fitted.current !== key) {
      fitted.current = key;
      map.current.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 15 });
    }
  }, [d, shown, picked, project]); // eslint-disable-line react-hooks/exhaustive-deps

  const fail = (e: unknown) => setMessage({ kind: 'error', text: e instanceof ApiError ? e.message : 'Das hat nicht geklappt' });
  const assign = useMutation({
    mutationFn: (employeeId: number | null) => api<{ message: string }>('/performance/orders/assign', { method: 'POST', body: { ids: [...picked], employeeId, day: employeeId && day ? day : null } }),
    onSuccess: (r) => {
      setMessage({ kind: 'ok', text: r.message });
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: ['map'] });
    },
    onError: fail,
  });

  async function geocode(retryFailed: boolean) {
    setBusy(true);
    setMessage(null);
    let ok = 0;
    let failed = 0;
    try {
      for (let i = 0; i < 400; i++) {
        const r = await api<{ ok: number; failed: number; remaining: number }>('/map/geocode', { method: 'POST', body: { retryFailed: retryFailed && i === 0 } });
        ok += r.ok;
        failed += r.failed;
        setMessage({ kind: 'ok', text: `Adressen werden abgeglichen … ${ok} gefunden${r.remaining ? `, noch ${r.remaining} offen` : ''}` });
        void qc.invalidateQueries({ queryKey: ['map'] });
        if (!r.remaining || r.ok + r.failed === 0) break;
      }
      setMessage({ kind: 'ok', text: `${ok} Adressen gefunden${failed ? `, ${failed} nicht gefunden – bitte Adresse prüfen oder Koordinaten von Hand eintragen` : ''}` });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['map'] });
    }
  }

  const todo = d ? d.missing.projects.todo + d.missing.orders.todo : 0;
  const failed = d ? d.missing.projects.failed + d.missing.orders.failed : 0;
  const noAddress = d ? d.missing.projects.noAddress + d.missing.orders.noAddress : 0;
  const counts = (s: OrderState) => d?.orders.filter((o) => o.state === s).length ?? 0;

  return (
    <div className="page mapview">
      <PageHead icon="map" app="Projekte" title="Karte" />
      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {off ? (
        <div className="empty">
          <p>Das Modul Karte ist ausgeschaltet.</p>
          {mayTurnOn && <Link to="/einstellungen/module">Module öffnen</Link>}
        </div>
      ) : (
        q.isError && <p className="banner error">{(q.error as Error).message}</p>
      )}
      {q.isPending && !off && <p className="muted">Karte wird geladen …</p>}
      {d && (
        <>
          <div className="map-filter">
            <select aria-label="Projekt" value={project} onChange={(e) => (setProject(e.target.value), setPicked(new Set()))}>
              <option value="">Alle Projekte</option>
              {d.projectList.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <div className="map-toggles" role="group" aria-label="Anzeigen">
              <label>
                <input type="checkbox" checked={shown.projects} onChange={(e) => setShown({ ...shown, projects: e.target.checked })} />
                <span className="map-dot map-dot-project" aria-hidden /> Projekte ({d.projects.length})
              </label>
              {(['open', 'assigned', 'done'] as OrderState[]).map((s) => (
                <label key={s}>
                  <input type="checkbox" checked={shown[s]} onChange={(e) => setShown({ ...shown, [s]: e.target.checked })} />
                  <span className="map-dot" style={{ background: COLOR[s] }} aria-hidden /> {LABEL[s]} ({counts(s)})
                </label>
              ))}
            </div>
          </div>
          {(todo > 0 || failed > 0 || noAddress > 0) && (
            <p className="muted map-missing">
              {todo > 0 && `${todo} Adressen noch ohne Standort. `}
              {failed > 0 && `${failed} Adressen nicht gefunden. `}
              {noAddress > 0 && `${noAddress} Einträge ohne Adresse. `}
              {d.mayGeocode && todo > 0 && (
                <button type="button" className="btn" disabled={busy} onClick={() => geocode(false)}>
                  Adressen abgleichen
                </button>
              )}{' '}
              {d.mayGeocode && failed > 0 && (
                <button type="button" className="btn" disabled={busy} onClick={() => geocode(true)}>
                  Nicht gefundene erneut versuchen
                </button>
              )}
            </p>
          )}
          {d.mayAssign && (
            <div className="card ordplan-bar" role="group" aria-label="Auswahl zuteilen">
              <strong>{picked.size} ausgewählt</strong>
              <button type="button" className={boxMode ? 'btn primary' : 'btn'} aria-pressed={boxMode} onClick={() => setBoxMode(!boxMode)}>
                Rechteck ziehen
              </button>
              <select aria-label="Monteur" value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">Monteur wählen …</option>
                {d.employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
              <input type="date" aria-label="Geplanter Tag (optional)" value={day} onChange={(e) => setDay(e.target.value)} />
              <button type="button" className="btn primary" disabled={!picked.size || !target || assign.isPending} onClick={() => assign.mutate(Number(target))}>
                Zuteilen
              </button>
              <button type="button" className="btn" disabled={!picked.size || assign.isPending} onClick={() => assign.mutate(null)}>
                In den Pool zurück
              </button>
              {picked.size > 0 && (
                <button type="button" className="link-btn" onClick={() => setPicked(new Set())}>
                  Auswahl aufheben
                </button>
              )}
            </div>
          )}
        </>
      )}
      <div ref={el} hidden={off || (q.isError && !d)} className="map-canvas" role="region" aria-label="Karte mit Projekten und Aufträgen" />
      {d && d.projects.length + d.orders.length === 0 && <p className="muted">Noch keine Standorte. Adresse am Projekt oder an den Aufträgen eintragen und die Adressen abgleichen.</p>}
    </div>
  );
}
