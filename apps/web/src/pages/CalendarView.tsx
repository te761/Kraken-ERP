/**
 * Kalender für jedes Modell mit `calendar`-Beschreibung (z. B. Anwesenheiten, Tagesübersicht).
 * Monat, Woche und Liste; Feiertage des Unternehmens; Klick öffnet den Eintrag, Ziehen über freie Zeit legt neu an.
 * Kalender: FullCalendar (MIT). Wird erst beim Öffnen geladen (eigene Datei im Build).
 */
import deLocale from '@fullcalendar/core/locales/de';
import type { DatesSetArg, EventInput } from '@fullcalendar/core';
import dayGridPlugin from '@fullcalendar/daygrid';
import interactionPlugin from '@fullcalendar/interaction';
import listPlugin from '@fullcalendar/list';
import FullCalendar from '@fullcalendar/react';
import timeGridPlugin from '@fullcalendar/timegrid';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, ListResult, ModelMeta, Rec } from '../api';
import { PageHead } from '../components/PageHead';
import { SubscribeCalendar } from '../components/SubscribeCalendar';
import { AdjustLink, ViewSwitch } from '../components/ViewSwitch';
import { formatValue } from '../format';
import { useModel } from '../session';

type Mode = 'month' | 'week' | 'list';
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const narrow = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches;

export default function CalendarView({ def }: { def: ModelMeta }) {
  const cal = def.calendar!;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const ref = useRef<FullCalendar>(null);
  const mode: Mode = (['month', 'week', 'list'] as const).find((m) => m === params.get('cal')) ?? (narrow() ? 'list' : cal.initial ?? 'month');
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(params.get('d') ?? '') ? params.get('d')! : undefined;
  const [range, setRange] = useState<{ from: Date; to: Date; title: string } | null>(null);
  const [subscribing, setSubscribing] = useState(false);

  const startField = def.fields.find((f) => f.key === cal.start)!;
  const endField = cal.end ? def.fields.find((f) => f.key === cal.end) : undefined;
  const isDate = startField.type === 'date';
  const filterField = cal.filter ? def.fields.find((f) => f.key === cal.filter) : undefined;
  const filterValue = cal.filter ? params.get(`f.${cal.filter}`) ?? '' : '';
  // Woche mit Uhrzeiten nur für eine Person (oder ohne Auswahlfeld) – sonst wird es unlesbar; dann je Tag als Liste
  const fcView = mode === 'month' ? 'dayGridMonth' : mode === 'list' ? 'listMonth' : isDate || (cal.filter && !filterValue) ? 'dayGridWeek' : 'timeGridWeek';

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  }

  // Ansicht und Datum aus der Adresse übernehmen (Zurück-Taste, Lesezeichen)
  useEffect(() => {
    const api = ref.current?.getApi();
    if (!api) return;
    if (api.view.type !== fcView) api.changeView(fcView);
    if (anchor) api.gotoDate(anchor);
  }, [fcView, anchor]);

  /**
   * Abfragen für den sichtbaren Zeitraum: Beginn im Zeitraum; bei Einträgen mit Ende zusätzlich alle, die vorher
   * begonnen haben und noch hineinreichen (z. B. Projekte über Monate). Offene Enden fängt die erste Abfrage.
   */
  const queries = useMemo(() => {
    if (!range) return null;
    const base = new URLSearchParams({ limit: '2000', sort: cal.start });
    for (const [k, v] of params) if (k.startsWith('f.') || k === 'q') base.set(k, v);
    const at = (d: Date) => (isDate ? iso(d) : d.toISOString());
    const inRange = new URLSearchParams(base);
    inRange.set(`f.${cal.start}__gte`, at(range.from));
    inRange.set(`f.${cal.start}__lt`, at(range.to));
    const out = [inRange.toString()];
    if (cal.end) {
      const spanning = new URLSearchParams(base);
      spanning.set(`f.${cal.start}__lt`, at(range.from));
      spanning.set(`f.${cal.end}__gte`, isDate ? iso(range.from) : range.from.toISOString());
      out.push(spanning.toString());
    }
    return out;
  }, [range, params, cal.start, cal.end, isDate]);

  // Auswahl nur anbieten, wenn man die verknüpften Datensätze lesen darf
  const relationDef = useModel(filterField?.relation ?? '');
  const records = useQuery({
    queryKey: ['list', def.name, 'calendar', queries],
    queryFn: async () => {
      const parts = await Promise.all(queries!.map((q) => api<ListResult>(`/models/${def.name}?${q}`)));
      const seen = new Set<number>();
      const items = parts.flatMap((p) => p.items).filter((r) => !seen.has(r.id) && !!seen.add(r.id));
      return { items, total: parts.reduce((n, p) => n + p.total, 0) } as ListResult;
    },
    enabled: !!queries,
    placeholderData: (prev) => prev,
  });
  const holidays = useQuery({
    queryKey: ['holidays', range && iso(range.from), range && iso(range.to)],
    queryFn: () => api<{ items: { day: string; name: string }[] }>(`/attendance/holidays?from=${iso(range!.from)}&to=${iso(range!.to)}`),
    enabled: !!range && !!cal.holidays,
    staleTime: 3600_000,
  });
  const choices = useQuery({
    queryKey: ['list', filterField?.relation, 'calendar-filter'],
    queryFn: () => api<ListResult>(`/models/${filterField!.relation}?limit=500`),
    enabled: !!filterField?.relation && !!relationDef,
    staleTime: 60_000,
  });

  const events: EventInput[] = useMemo(() => {
    const out: EventInput[] = [];
    const now = new Date();
    for (const r of records.data?.items ?? []) {
      const start = r[cal.start] as string | null;
      if (!start) continue;
      const end = cal.end ? (r[cal.end] as string | null) : null;
      // Beschriftung: der Filterwert steht schon oben, also weglassen
      const title = cal.title
        .filter((k) => !(filterValue && k === cal.filter))
        .map((k) => {
          const f = def.fields.find((x) => x.key === k);
          const v = r[k];
          return f && v !== null && v !== undefined && v !== '' ? formatValue(f, v, r._display?.[k]) + (f.type === 'minutes' ? ' h' : '') : '';
        })
        .filter(Boolean)
        .join(' · ');
      const open = !!cal.end && !end && !isDate;
      const warn = warned(r);
      const base = title || String(r._display?.[cal.start] ?? '') || def.label;
      out.push({
        id: String(r.id),
        // in der Liste fehlt die farbige Kante als Hinweis – dort ausschreiben
        title: warn && mode === 'list' ? `${base} – ${cal.warn?.label ?? 'prüfen'}` : base,
        start,
        // Ende bei Datumsfeldern ist „bis einschließlich“, der Kalender rechnet „bis ausschließlich“
        end: open ? (new Date(start) < now ? now : undefined) : end ? (isDate ? nextDay(end) : end) : undefined,
        allDay: isDate,
        classNames: [colorClass(cal.color ? r[cal.color] : null), warn ? 'cal-warn' : '', open ? 'cal-open' : '', isMuted(r) ? 'cal-muted' : ''].filter(Boolean),
        extendedProps: { rec: r },
      });
    }
    for (const h of holidays.data?.items ?? []) {
      // Name steht an der Tageszahl bzw. im Spaltenkopf, hier nur die Farbe
      out.push({ id: `h-${h.day}`, start: h.day, allDay: true, display: 'background', classNames: ['cal-holiday'] });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [records.data, holidays.data, filterValue, mode]);

  function warned(r: Rec) {
    const w = cal.warn;
    if (!w) return false;
    if (w.unless && r[w.unless]) return false;
    if (w.overdue && !isPast(r[cal.start] as string)) return false;
    return matches(r[w.field], w.values, w.empty);
  }
  function isMuted(r: Rec) {
    return !!cal.muted && matches(r[cal.muted.field], cal.muted.values);
  }

  const canCreate = def.access.create && !startField.readonly;
  const holidayOf = (d: Date) => holidays.data?.items.find((h) => h.day === iso(d))?.name ?? null;
  const filterLabel = filterField?.label ?? '';
  const relation = relationDef;
  const chosen = choices.data?.items.find((c) => String(c.id) === filterValue);

  return (
    <div className="page calendar-page">
      <PageHead
        icon={def.icon}
        app={def.app}
        title={def.labelPlural}
        sub={chosen ? String(chosen.fullName ?? chosen.name ?? '') : undefined}
      >
        <ViewSwitch def={def} current="calendar" />
          <AdjustLink def={def} />
        <button type="button" className="btn" title="Diesen Kalender in Outlook, Google oder auf dem Handy anzeigen (ICS-Abo)" onClick={() => setSubscribing(true)}>
          Abonnieren
        </button>
        {filterField && relation && (
          <select aria-label={filterLabel} value={filterValue} onChange={(e) => update({ [`f.${cal.filter}`]: e.target.value || null })}>
            <option value="">Alle {relation?.labelPlural ?? filterLabel}</option>
            {choices.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {String(c.fullName ?? c.name ?? c.id)}
              </option>
            ))}
          </select>
        )}
      </PageHead>

      <div className="cal-bar">
        <div className="btn-group" role="group" aria-label="Zeitraum">
          <button type="button" className="btn" aria-label="Zurück" onClick={() => ref.current?.getApi().prev()}>
            ‹
          </button>
          <button type="button" className="btn" onClick={() => ref.current?.getApi().today()}>
            Heute
          </button>
          <button type="button" className="btn" aria-label="Weiter" onClick={() => ref.current?.getApi().next()}>
            ›
          </button>
        </div>
        <h2 className="cal-title">{range?.title}</h2>
        <div className="btn-group" role="group" aria-label="Darstellung">
          {(
            [
              ['month', 'Monat'],
              ['week', 'Woche'],
              ['list', 'Liste'],
            ] as const
          ).map(([m, label]) => (
            <button key={m} type="button" className={`btn${m === mode ? ' active' : ''}`} aria-pressed={m === mode} onClick={() => update({ cal: m })}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className={`cal-wrap${isDate ? ' cal-dates' : ''}${records.isFetching ? ' is-loading' : ''}`}>
        <FullCalendar
          ref={ref}
          plugins={[dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin]}
          locale={deLocale}
          initialView={fcView}
          initialDate={anchor}
          headerToolbar={false}
          height="auto"
          firstDay={1}
          weekNumbers
          weekText="KW"
          nowIndicator
          // lange Balken (z. B. Projekte) nicht hinter „+ weitere“ verstecken
          dayMaxEvents={mode === 'month' && !(isDate && cal.end) ? 5 : false}
          slotMinTime="05:00:00"
          slotMaxTime="22:00:00"
          scrollTime="06:00:00"
          allDaySlot={isDate}
          eventTimeFormat={{ hour: "2-digit", minute: "2-digit" }}
          eventDisplay="block"
          events={events}
          selectable={canCreate}
          selectMirror
          datesSet={(a: DatesSetArg) => {
            setRange({ from: a.start, to: a.end, title: a.view.title });
            // Datum nur in der Adresse merken, wenn es nicht der aktuelle Zeitraum ist
            const today = new Date();
            const wanted = a.view.currentStart <= today && today < a.view.currentEnd ? null : iso(a.view.currentStart);
            if ((params.get('d') ?? null) !== wanted) update({ d: wanted });
          }}
          eventClick={(info) => {
            if (info.event.display === 'background') return;
            info.jsEvent.preventDefault();
            navigate(`/m/${def.name}/${info.event.id}`);
          }}
          eventDidMount={(info) => {
            const r = info.event.extendedProps.rec as Rec | undefined;
            if (r) info.el.title = info.event.title;
          }}
          select={(s) => {
            const d = new URLSearchParams();
            d.set(`default.${cal.start}`, isDate ? s.startStr.slice(0, 10) : s.start.toISOString());
            if (cal.end && endField && !s.allDay) d.set(`default.${cal.end}`, s.end.toISOString());
            if (filterValue && cal.filter) d.set(`default.${cal.filter}`, filterValue);
            navigate(`/m/${def.name}/new?${d}`);
          }}
          dayCellClassNames={(a) => (holidayOf(a.date) ? ['cal-holiday-day'] : [])}
          dayCellContent={(a) => {
            const h = holidayOf(a.date);
            return h ? (
              <>
                <span className="cal-hname">{h}</span>
                {a.dayNumberText}
              </>
            ) : (
              a.dayNumberText
            );
          }}
          dayHeaderContent={(a) => {
            const h = a.view.type.startsWith('dayGridMonth') ? null : holidayOf(a.date);
            return h ? (
              <>
                {a.text}
                <span className="cal-hname cal-hname-head">{h}</span>
              </>
            ) : (
              a.text
            );
          }}
        />
      </div>
      {subscribing && <SubscribeCalendar model={def.name} label={def.labelPlural} params={params} onClose={() => setSubscribing(false)} />}
      {records.data && records.data.total > records.data.items.length && (
        <p className="muted">Es werden {records.data.items.length} von {records.data.total} Einträgen gezeigt – bitte oben eingrenzen.</p>
      )}
    </div>
  );
}

/** Feldwert passt: leer (empty), einer der Werte (auch bei Mehrfachauswahl) oder einfach gesetzt */
function matches(v: unknown, values?: string[], empty?: boolean) {
  const isEmpty = v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && !v.length);
  if (empty) return isEmpty;
  if (Array.isArray(v)) return values ? v.some((x) => values.includes(String(x))) : v.length > 0;
  return values ? values.includes(String(v)) : !isEmpty;
}

/** Termin liegt vor heute (Datum) bzw. vor jetzt (Zeitpunkt) */
function isPast(v: string | null | undefined) {
  if (!v) return false;
  return v.length === 10 ? v < iso(new Date()) : new Date(v) < new Date();
}

function nextDay(d: string) {
  const [y, m, day] = d.slice(0, 10).split('-').map(Number);
  return iso(new Date(y, m - 1, day + 1));
}

/** Gleichbleibende Farbe je Wert (z. B. je Mitarbeiter), 8 Töne */
function colorClass(v: unknown) {
  if (v === null || v === undefined || v === '') return 'cal-c-none';
  const n = typeof v === 'number' ? v : [...String(v)].reduce((a, c) => a + c.charCodeAt(0), 0);
  return `cal-c-${n % 8}`;
}
