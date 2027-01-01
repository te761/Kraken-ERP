/**
 * Plantafel (Einsatzplanung): Zeilen = Mitarbeiter, Balken = Einsätze.
 * Zeitachse: vis-timeline (Apache-2.0/MIT). Wird erst beim Öffnen geladen (eigene Datei im Build).
 *
 * Bedienung: Balken ziehen = verschieben (auch zu anderem Mitarbeiter), Rand ziehen = Dauer ändern,
 * Doppelklick auf freie Fläche = neuer Einsatz an diesem Tag, Doppelklick auf Balken = Einsatz öffnen,
 * Entf auf ausgewähltem Balken = löschen. Überschneidungen (Mitarbeiter oder Fahrzeug doppelt) werden rot markiert.
 */
import { PageHead } from '../components/PageHead';
import 'vis-timeline/styles/vis-timeline-graph2d.min.css';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import * as vis from 'vis-timeline/standalone';
import type { TimelineItem, TimelineOptions } from 'vis-timeline/standalone';
import { api, ListResult, ModelMeta, Rec } from '../api';
import { AdjustLink, ViewSwitch } from '../components/ViewSwitch';
import { useModel } from '../session';

// DataSet ist im Standalone-Paket enthalten, aber nicht in dessen Typdefinitionen – hier minimal beschrieben.
interface DataSetLike<T> {
  add(data: T[]): void;
  clear(): void;
}
const DataSet = (vis as unknown as { DataSet: new <T>() => DataSetLike<T> }).DataSet;
const Timeline = vis.Timeline;
type Timeline = vis.Timeline;

const DAY = 24 * 3600 * 1000;
const ZOOMS = { day: 1, week: 7, twoweeks: 14, month: 28 } as const;
type Zoom = keyof typeof ZOOMS;
/** Standard-Arbeitszeit für neue Einsätze */
const WORK_START = 7;
const WORK_END = 16;

function startOfWeek(d: Date) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function parseDay(s: string | null) {
  const m = s && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
function isoWeek(d: Date) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
}
const fmtDay = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
const fmtShort = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'numeric' });
const fmtTime = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });

/** Gleichbleibende Farbe je Projekt (8 Töne, alle mit lesbarem Kontrast zu dunkler Schrift). */
const projectClass = (projectId: unknown) => (projectId ? `proj-${Number(projectId) % 8}` : 'proj-none');

export default function PlanningView({ def }: { def: ModelMeta }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const zoom: Zoom = (params.get('zoom') as Zoom) in ZOOMS ? (params.get('zoom') as Zoom) : 'week';
  const anchor = parseDay(params.get('from')) ?? (zoom === 'day' ? new Date(new Date().setHours(0, 0, 0, 0)) : startOfWeek(new Date()));
  const from = zoom === 'day' ? anchor : startOfWeek(anchor);
  const to = new Date(from.getTime() + ZOOMS[zoom] * DAY);
  const dept = params.get('dept') ?? '';
  const weekends = params.get('we') === '1';
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const timeline = useRef<Timeline | null>(null);
  const items = useRef(new DataSet<TimelineItem>());
  const groups = useRef(new DataSet<{ id: number; content: HTMLElement; order: number }>());

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  }

  const mayDepartments = !!useModel('department');
  const departments = useQuery({
    queryKey: ['list', 'department', 'planning'],
    queryFn: () => api<ListResult>('/models/department?limit=500'),
    enabled: mayDepartments,
  });
  const employees = useQuery({
    queryKey: ['list', 'employee', 'planning', dept],
    queryFn: () => api<ListResult>(`/models/employee?limit=1000${dept ? `&f.departmentId=${dept}` : ''}`),
  });
  const rangeQuery = `limit=2000&f.start__lt=${to.toISOString()}&f.end__gt=${from.toISOString()}`;
  const assignments = useQuery({
    queryKey: ['list', def.name, 'planning', rangeQuery],
    queryFn: () => api<ListResult>(`/models/${def.name}?${rangeQuery}`),
  });

  // Abwesenheiten (Urlaub, Krankheit …) als Hintergrund in der Zeile des Mitarbeiters – nur mit Leserecht
  const leaveDef = useModel('leave');
  const leaveQuery = `limit=2000&f.state=approved,requested&f.dateFrom__lte=${iso(new Date(to.getTime() - DAY))}&f.dateTo__gte=${iso(from)}`;
  const leaves = useQuery({
    queryKey: ['list', 'leave', 'planning', leaveQuery],
    queryFn: () => api<ListResult>(`/models/leave?${leaveQuery}`),
    enabled: !!leaveDef,
  });
  /** Zeitraum einer Abwesenheit (halbe Tage: vormittags bis 12 Uhr, nachmittags ab 12 Uhr) */
  const leaveSpan = (l: Rec) => {
    const start = parseDay(l.dateFrom as string)!;
    const end = new Date(parseDay(l.dateTo as string)!.getTime() + DAY + 2 * 3600 * 1000);
    end.setHours(0, 0, 0, 0);
    if (l.dayPart === 'am') end.setTime(start.getTime() + 12 * 3600 * 1000);
    if (l.dayPart === 'pm') start.setHours(12);
    return { start, end };
  };

  const onlyPlanned = params.get('nur') === '1';
  const planned = useMemo(() => new Set((assignments.data?.items ?? []).map((a) => a.employeeId as number)), [assignments.data]);
  const allEmps = employees.data?.items ?? [];
  const emps = useMemo(() => (onlyPlanned ? allEmps.filter((e) => planned.has(e.id)) : allEmps), [allEmps, onlyPlanned, planned]);
  const empIds = useMemo(() => new Set(allEmps.map((e) => e.id)), [allEmps]);
  const visible = useMemo(() => (assignments.data?.items ?? []).filter((a) => empIds.has(a.employeeId as number)), [assignments.data, empIds]);

  // Überschneidungen: gleicher Mitarbeiter oder gleiches Fahrzeug zur selben Zeit
  const conflicts = useMemo(() => {
    const out = new Map<number, string[]>();
    const all = assignments.data?.items ?? [];
    const overlap = (a: Rec, b: Rec) => new Date(a.start as string) < new Date(b.end as string) && new Date(b.start as string) < new Date(a.end as string);
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const a = all[i];
        const b = all[j];
        if (!overlap(a, b)) continue;
        const why: string[] = [];
        if (a.employeeId === b.employeeId) why.push(`${a._display?.employeeId} doppelt eingeplant`);
        // Eine Kolonne teilt sich ein Fahrzeug – Konflikt nur, wenn es gleichzeitig auf verschiedenen Projekten ist
        if (a.vehicleId && a.vehicleId === b.vehicleId && a.projectId !== b.projectId) {
          why.push(`Fahrzeug ${a._display?.vehicleId} gleichzeitig bei ${a._display?.projectId ?? 'ohne Projekt'} und ${b._display?.projectId ?? 'ohne Projekt'}`);
        }
        for (const w of why) {
          out.set(a.id as number, [...(out.get(a.id as number) ?? []), w]);
          out.set(b.id as number, [...(out.get(b.id as number) ?? []), w]);
        }
      }
    }
    // eingeplant, obwohl genehmigt abwesend
    for (const l of leaves.data?.items ?? []) {
      if (l.state !== 'approved') continue;
      const { start, end } = leaveSpan(l);
      for (const a of all) {
        if (a.employeeId !== l.employeeId || !(new Date(a.start as string) < end && start < new Date(a.end as string))) continue;
        out.set(a.id as number, [...(out.get(a.id as number) ?? []), `${a._display?.employeeId} ist abwesend (${l._display?.typeId ?? 'Abwesenheit'})`]);
      }
    }
    // vor Arbeitsbeginn nötige Genehmigung des Projekts fehlt oder deckt den Einsatz nicht ab (rechnet die Datenbank)
    for (const a of all) {
      if (a.permitWarning) out.set(a.id as number, [...(out.get(a.id as number) ?? []), `Genehmigung: ${String(a.permitWarning)}`]);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignments.data, leaves.data]);

  // angetippter Einsatz: seine Konflikte stehen unter dem Hinweis (am Handy gibt es keinen Mauszeiger)
  const [picked, setPicked] = useState<number | null>(null);
  const pickedWhy = (picked !== null && conflicts.get(picked)) || [];

  // Zeitachse einmal anlegen
  useEffect(() => {
    if (!container.current) return;
    const tl = new Timeline(container.current, items.current as never, groups.current as never, {});
    timeline.current = tl;
    tl.on('doubleClick', (props) => {
      // Abwesenheit (Hintergrund) → Abwesenheit öffnen
      if (typeof props.item === 'string' && props.item.startsWith('leave-')) return navigate(`/m/leave/${props.item.slice(6)}`);
      if (props.item) navigate(`/m/${def.name}/${props.item}`);
    });
    tl.on('select', (props) => setPicked((props.items[0] as number | undefined) ?? null));
    return () => {
      tl.destroy();
      timeline.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Optionen und sichtbarer Zeitraum
  useEffect(() => {
    const tl = timeline.current;
    if (!tl) return;
    const options: TimelineOptions = {
      locale: 'de',
      orientation: { axis: 'top', item: 'top' },
      stack: true,
      zoomable: false,
      moveable: false,
      selectable: true,
      multiselect: false,
      // Balken sofort ziehbar, ohne sie vorher anklicken zu müssen
      itemsAlwaysDraggable: { item: def.access.write, range: def.access.write },
      showCurrentTime: true,
      groupHeightMode: 'auto',
      margin: { item: { horizontal: 2, vertical: 4 }, axis: 4 },
      start: from,
      end: to,
      min: from,
      max: to,
      hiddenDates: [
        { start: '2020-01-01 19:00:00', end: '2020-01-02 06:00:00', repeat: 'daily' },
        ...(weekends ? [] : [{ start: '2020-01-04 00:00:00', end: '2020-01-06 00:00:00', repeat: 'weekly' as const }]),
      ],
      // Tag: Stunden; Woche: Tage mit Uhrzeiten; ab 2 Wochen nur Tage
      timeAxis:
        zoom === 'day'
          ? { scale: 'hour', step: window.innerWidth < 700 ? 3 : 1 }
          : zoom === 'week'
            ? undefined
            : { scale: 'day', step: 1 },
      format: {
        minorLabels: { hour: 'HH', weekday: 'dd D.', day: 'dd D.' },
        majorLabels: { hour: 'dddd, D. MMMM', weekday: 'MMMM YYYY', day: 'MMMM YYYY' },
      },
      snap: (date: Date) => new Date(Math.round(date.getTime() / (15 * 60 * 1000)) * 15 * 60 * 1000),
      editable: {
        add: def.access.create,
        updateTime: def.access.write,
        updateGroup: def.access.write,
        remove: def.access.delete,
        overrideItems: false,
      },
      tooltip: { followMouse: true, overflowMethod: 'cap' },
      onAdd: (item, callback) => {
        callback(null);
        const day = new Date(item.start as Date);
        const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), WORK_START);
        const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), WORK_END);
        const qs = new URLSearchParams({
          'default.employeeId': String(item.group),
          'default.start': start.toISOString(),
          'default.end': end.toISOString(),
        });
        navigate(`/m/${def.name}/new?${qs}`);
      },
      onMove: async (item, callback) => {
        try {
          await api(`/models/${def.name}/${item.id}`, {
            method: 'PATCH',
            body: { start: new Date(item.start as Date).toISOString(), end: new Date(item.end as Date).toISOString(), employeeId: item.group },
          });
          callback(item);
          setMessage(null);
          qc.invalidateQueries({ queryKey: ['list', def.name] });
          qc.invalidateQueries({ queryKey: ['record', def.name, Number(item.id)] });
        } catch (err) {
          callback(null);
          setMessage({ kind: 'error', text: (err as Error).message });
        }
      },
      onRemove: async (item, callback) => {
        if (!confirm('Diesen Einsatz löschen?')) return callback(null);
        try {
          await api(`/models/${def.name}/${item.id}`, { method: 'DELETE' });
          callback(item);
          setMessage({ kind: 'ok', text: 'Einsatz gelöscht' });
          qc.invalidateQueries({ queryKey: ['list', def.name] });
        } catch (err) {
          callback(null);
          setMessage({ kind: 'error', text: (err as Error).message });
        }
      },
    };
    tl.setOptions(options);
    tl.setWindow(from, to, { animation: false });
  }, [from.getTime(), to.getTime(), weekends, zoom, def]); // eslint-disable-line react-hooks/exhaustive-deps

  // Zeilen = Mitarbeiter (als DOM-Elemente, kein HTML aus Daten)
  useEffect(() => {
    const rows = emps.map((e, i) => {
      const el = document.createElement('div');
      el.className = 'plan-person';
      const name = document.createElement('strong');
      name.textContent = String(e.fullName ?? `#${e.id}`);
      const job = document.createElement('small');
      job.textContent = String(e.jobTitle ?? '');
      el.append(name, job);
      // Abwesenheiten im sichtbaren Zeitraum unter dem Namen (die Schraffur steht hinter den Balken)
      const away = (leaves.data?.items ?? []).filter((l) => l.employeeId === e.id);
      if (away.length) {
        const tag = document.createElement('small');
        tag.className = `plan-away${away.every((l) => l.state === 'requested') ? ' requested' : ''}`;
        tag.textContent = away
          .map((l) => {
            const a = parseDay(l.dateFrom as string)!;
            const b = parseDay(l.dateTo as string)!;
            const when = l.dateFrom === l.dateTo ? fmtShort.format(a) : `${fmtShort.format(a)}–${fmtShort.format(b)}`;
            return `${l._display?.typeId ?? 'Abwesend'} ${when}${l.state === 'requested' ? ' (beantragt)' : ''}`;
          })
          .join(', ');
        el.append(tag);
      }
      return { id: e.id, content: el, order: i };
    });
    groups.current.clear();
    groups.current.add(rows);
  }, [emps, leaves.data]);

  // Balken = Einsätze
  useEffect(() => {
    const list: TimelineItem[] = visible.map((a) => {
      const el = document.createElement('div');
      el.className = 'plan-item';
      const title = document.createElement('strong');
      const head = String(a.label ?? a._display?.projectId ?? a.number ?? 'Einsatz');
      title.textContent = head;
      el.append(title);
      // Unterzeile: Projekt (falls das Label etwas anderes zeigt), Aufgabe oder Hinweis, Fahrzeug
      const sub = [a.label && a._display?.projectId !== head ? a._display?.projectId : null, a._display?.taskId ?? a.note, a._display?.vehicleId]
        .filter(Boolean)
        .join(' – ');
      if (sub) {
        const s = document.createElement('span');
        s.textContent = sub;
        el.append(s);
      }
      const why = conflicts.get(a.id as number);
      const tip = [
        `${fmtTime.format(new Date(a.start as string))}–${fmtTime.format(new Date(a.end as string))} ${a._display?.employeeId ?? ''}`,
        a._display?.projectId && `Projekt: ${a._display.projectId}`,
        a._display?.taskId && `Aufgabe: ${a._display.taskId}`,
        a._display?.vehicleId && `Fahrzeug: ${a._display.vehicleId}`,
        ...(why ?? []).map((w) => `⚠ ${w}`),
      ]
        .filter(Boolean)
        .join('\n');
      return {
        id: a.id,
        group: a.employeeId as number,
        start: new Date(a.start as string),
        end: new Date(a.end as string),
        content: el,
        title: tip.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>'),
        className: `${projectClass(a.projectId)}${why ? ' conflict' : ''}`,
      };
    });
    for (const l of leaves.data?.items ?? []) {
      if (!empIds.has(l.employeeId as number)) continue;
      const { start, end } = leaveSpan(l);
      const requested = l.state === 'requested';
      list.push({
        id: `leave-${l.id}`,
        group: l.employeeId as number,
        start,
        end,
        type: 'background',
        content: `${l._display?.typeId ?? 'Abwesend'}${requested ? ' (beantragt)' : ''}`,
        className: `leave-bg${requested ? ' leave-requested' : ''}`,
      } as TimelineItem);
    }
    items.current.clear();
    items.current.add(list);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, conflicts, leaves.data, empIds]);

  const shift = (dir: -1 | 1) => update({ from: iso(new Date(from.getTime() + dir * ZOOMS[zoom] * DAY)) });
  const lastDay = new Date(to.getTime() - DAY);
  const rangeLabel =
    zoom === 'day'
      ? new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(from)
      : `KW ${isoWeek(from)}${ZOOMS[zoom] > 7 ? `–${isoWeek(lastDay)}` : ''}: ${fmtShort.format(from)} bis ${fmtDay.format(lastDay)}`;
  const conflictCount = [...conflicts.keys()].filter((id) => visible.some((a) => a.id === id)).length;
  const loading = employees.isLoading || assignments.isLoading;

  return (
    <div className="page page-wide">
      <PageHead icon={def.icon} app={def.app} title="Plantafel" sub={rangeLabel}>
          <ViewSwitch def={def} current="planning" />
          <AdjustLink def={def} />
          <div className="btn-group" role="group" aria-label="Zeitraum">
            <button type="button" className="btn" onClick={() => shift(-1)} aria-label="Zurück">‹</button>
            <button type="button" className="btn" onClick={() => update({ from: null })}>Heute</button>
            <button type="button" className="btn" onClick={() => shift(1)} aria-label="Weiter">›</button>
          </div>
          <select aria-label="Zeitraum" value={zoom} onChange={(e) => update({ zoom: e.target.value === 'week' ? null : e.target.value, from: null })}>
            <option value="day">Tag</option>
            <option value="week">Woche</option>
            <option value="twoweeks">2 Wochen</option>
            <option value="month">4 Wochen</option>
          </select>
          {mayDepartments && (
            <select aria-label="Abteilung" value={dept} onChange={(e) => update({ dept: e.target.value || null })}>
              <option value="">Alle Abteilungen</option>
              {departments.data?.items.map((d) => (
                <option key={d.id} value={d.id}>{String(d.name)}</option>
              ))}
            </select>
          )}
          <label className="check-label">
            <input type="checkbox" checked={onlyPlanned} onChange={(e) => update({ nur: e.target.checked ? '1' : null })} />
            Nur Eingeplante
          </label>
          <label className="check-label">
            <input type="checkbox" checked={weekends} onChange={(e) => update({ we: e.target.checked ? '1' : null })} />
            Wochenende
          </label>
          {def.access.create && (
            <Link className="btn primary" to={`/m/${def.name}/new`}>
              Neu
            </Link>
          )}
      </PageHead>
      {message && (
        <p className={`banner ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {conflictCount > 0 && (
        <div className="banner error" role="status">
          {conflictCount === 1 ? '1 Einsatz hat einen Konflikt' : `${conflictCount} Einsätze haben Konflikte`} (Überschneidung, Abwesenheit oder fehlende Genehmigung) – rot markiert. Den Balken antippen zeigt den Grund.
          {pickedWhy.map((w) => (
            <strong key={w} className="plan-why">
              {w}
            </strong>
          ))}
        </div>
      )}
      <div className={`plan${loading ? ' busy' : ''}`} ref={container} role="region" aria-label="Plantafel" />
      {!loading && employees.data && emps.length === 0 && <p className="empty">Keine Mitarbeiter in dieser Auswahl.</p>}
      <p className="kb-hint">
        Doppelklick auf eine freie Fläche legt einen Einsatz an ({WORK_START}–{WORK_END} Uhr). Balken ziehen verschiebt – auch zu einem anderen Mitarbeiter; am Rand ziehen ändert die Dauer.
        Doppelklick auf einen Balken öffnet ihn, Entf löscht den ausgewählten.
      </p>
    </div>
  );
}
