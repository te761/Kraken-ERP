import { PageHead } from '../components/PageHead';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { formatMinutes } from '../format';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, newRequestId, ListResult, openPdf, Rec, transferNow } from '../api';
import { enqueue, isUnreachable, waitingFor } from '../offline';
import { useModel, useSession } from '../session';

/**
 * „Mein Tag“ für Monteure (mobil zuerst): die eigenen Einsätze eines Tages mit Baustelle, Route, Kolonne,
 * Fahrzeug und dem Weg zum Bautagesbericht. Disposition kann jeden Mitarbeiter auswählen.
 */
const DAY = 24 * 3600 * 1000;
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const timeFmt = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });

export function MyDay() {
  const { me } = useSession();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const reportDef = useModel('work_report');
  const day = params.get('d') ? new Date(`${params.get('d')}T00:00:00`) : new Date(new Date().setHours(0, 0, 0, 0));
  const next = new Date(day.getTime() + DAY + 3600 * 1000);
  next.setHours(0, 0, 0, 0);
  const empParam = params.get('emp');
  const employeeId = empParam ? Number(empParam) : me?.employeeId ?? null;

  const set = (k: string, v: string | null) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    setParams(p, { replace: true });
  };

  const employees = useQuery({
    queryKey: ['list', 'employee', 'myday'],
    queryFn: () => api<ListResult>('/models/employee?limit=500'),
    enabled: !me?.employeeId || !!empParam || true,
  });
  const range = `f.start__lt=${next.toISOString()}&f.end__gt=${day.toISOString()}`;
  const dayAssignments = useQuery({
    queryKey: ['list', 'assignment', 'myday', range],
    queryFn: () => api<ListResult>(`/models/assignment?limit=1000&sort=start&${range}`),
  });
  const mine = (dayAssignments.data?.items ?? []).filter((a) => a.employeeId === employeeId);
  const taskIds = [...new Set(mine.map((a) => a.taskId).filter(Boolean))] as number[];
  const projectIds = [...new Set(mine.map((a) => a.projectId).filter(Boolean))] as number[];
  // Aufgaben: direkt verknüpfte, sonst offene Aufgaben des Projekts mit diesem Mitarbeiter als Ausführendem
  const tasks = useQuery({
    queryKey: ['list', 'task', 'myday', taskIds.join(','), projectIds.join(','), employeeId],
    queryFn: async () => {
      const out: Rec[] = [];
      if (taskIds.length) out.push(...(await api<ListResult>(`/models/task?f.id=${taskIds.join(',')}&include=assigneeIds`)).items);
      if (projectIds.length) {
        const proj = await api<ListResult>(`/models/task?f.projectId=${projectIds.join(',')}&include=assigneeIds&limit=200`);
        out.push(...proj.items.filter((t) => (t.assigneeIds as number[] | undefined)?.includes(employeeId!) && !out.some((o) => o.id === t.id)));
      }
      return out;
    },
    enabled: mine.length > 0 && !!employeeId,
  });
  // Phasen nur mit Leserecht (Monteure sehen dann auch erledigte Aufgaben)
  const stageDef = useModel('task_stage');
  const stages = useQuery({ queryKey: ['list', 'task_stage', 'myday'], queryFn: () => api<ListResult>('/models/task_stage?limit=100'), enabled: !!stageDef });
  const closed = new Set((stages.data?.items ?? []).filter((s) => s.closed).map((s) => s.id));
  const reports = useQuery({
    queryKey: ['list', 'work_report', 'myday', iso(day)],
    queryFn: () => api<ListResult>(`/models/work_report?f.date=${iso(day)}&limit=200`),
    enabled: !!reportDef,
  });

  const person = employees.data?.items.find((e) => e.id === employeeId);
  const formDef = useModel('form_entry');
  const templates = useQuery({
    queryKey: ['form-templates'],
    queryFn: () => api<{ id: number; name: string; appliesTo: string }[]>('/forms/templates'),
    enabled: !!formDef,
    staleTime: 5 * 60_000,
  });
  const visibleTaskIds = (tasks.data ?? []).map((t) => t.id);
  const forms = useQuery({
    queryKey: ['list', 'form_entry', 'myday', visibleTaskIds.join(',')],
    queryFn: () => api<ListResult>(`/models/form_entry?f.taskId=${visibleTaskIds.join(',')}&limit=500`),
    enabled: !!formDef && visibleTaskIds.length > 0,
  });

  async function openForm(task: Rec, templateId: number) {
    const existing = forms.data?.items.find((f) => f.taskId === task.id && f.templateId === templateId);
    if (existing) return navigate(`/m/form_entry/${existing.id}`);
    const created = await api<Rec>('/models/form_entry', { method: 'POST', body: { templateId, taskId: task.id, date: iso(day), data: {} } });
    navigate(`/m/form_entry/${created.id}`);
  }

  async function openReport(task: Rec, crew: number[]) {
    const existing = reports.data?.items.find((r) => r.taskId === task.id);
    if (existing) return navigate(`/m/work_report/${existing.id}`);
    const q = new URLSearchParams({ 'default.taskId': String(task.id), 'default.date': iso(day) });
    if (crew.length) q.set('default.crewIds', crew.join(','));
    navigate(`/m/work_report/new?${q}`);
  }

  return (
    <div className="page myday">
      <PageHead icon="sun" app="Außendienst" title="Mein Tag" sub={`${dayFmt.format(day)}${person ? ` – ${person.fullName}` : ''}`}>
          <div className="btn-group" role="group" aria-label="Tag">
            <button type="button" className="btn" aria-label="Vortag" onClick={() => set('d', iso(new Date(day.getTime() - DAY / 2 - DAY / 2)))}>‹</button>
            <button type="button" className="btn" onClick={() => set('d', null)}>Heute</button>
            <button type="button" className="btn" aria-label="Nächster Tag" onClick={() => set('d', iso(new Date(day.getTime() + DAY + 3600 * 1000)))}>›</button>
          </div>
          {(!me?.employeeId || empParam) && (
            <select aria-label="Mitarbeiter" value={employeeId ?? ''} onChange={(e) => set('emp', e.target.value || null)}>
              <option value="">Mitarbeiter wählen …</option>
              {employees.data?.items.map((e) => (
                <option key={e.id} value={e.id}>{String(e.fullName)}</option>
              ))}
            </select>
          )}
      </PageHead>

      {!empParam && me?.employeeId && me.modules?.includes('attendance') && (me.permissions.includes('attendance.self') || me.permissions.includes('*')) && iso(day) === iso(new Date()) && <ClockCard />}
      {!empParam && me?.employeeId && me.modules?.includes('leave') && (me.permissions.includes('leave.self') || me.permissions.includes('*')) && <LeaveStrip />}

      {!employeeId && <p className="banner">Ihr Benutzer ist keinem Mitarbeiter zugeordnet. Wählen Sie oben, wessen Tag angezeigt werden soll.</p>}
      {employeeId && dayAssignments.data && !mine.length && <p className="empty">Für diesen Tag ist nichts eingeplant.</p>}

      <ol className="day-list">
        {mine.map((a) => {
          const sameJob = (dayAssignments.data?.items ?? []).filter(
            (b) => b.id !== a.id && b.projectId && b.projectId === a.projectId && new Date(b.start as string) < new Date(a.end as string) && new Date(a.start as string) < new Date(b.end as string),
          );
          const crewIds = [a.employeeId as number, ...sameJob.map((b) => b.employeeId as number)];
          const jobTasks = (tasks.data ?? []).filter((t) => (a.taskId ? t.id === a.taskId : t.projectId === a.projectId) && !closed.has(t.stageId as number));
          return (
            <li key={a.id} className="day-card">
              <div className="day-time num">
                {timeFmt.format(new Date(a.start as string))}
                <span>bis {timeFmt.format(new Date(a.end as string))}</span>
              </div>
              <div className="day-body">
                <h2>{String(a.label ?? a._display?.projectId ?? 'Einsatz')}</h2>
                {a.label && a._display?.projectId ? <p className="muted">{String(a._display.projectId)}</p> : null}
                <dl className="day-facts">
                  {a._display?.vehicleId ? (<div><dt>Fahrzeug</dt><dd>{String(a._display.vehicleId)}</dd></div>) : null}
                  {sameJob.length > 0 && (<div><dt>Kolonne</dt><dd>{sameJob.map((b) => String(b._display?.employeeId)).join(', ')}</dd></div>)}
                  {a.note ? (<div><dt>Hinweis</dt><dd>{String(a.note)}</dd></div>) : null}
                </dl>
                {jobTasks.length > 0 && (
                  <ul className="day-tasks">
                    {jobTasks.map((t) => {
                      const address = [t.siteStreet, [t.siteZip, t.siteCity].filter(Boolean).join(' ')].filter(Boolean).join(', ');
                      const report = reports.data?.items.find((r) => r.taskId === t.id);
                      return (
                        <li key={t.id}>
                          <div className="day-task-head">
                            <Link to={`/m/task/${t.id}`}>{String(t.name)}</Link>
                            {t.priority === '1' && <span className="kb-urgent">Dringend</span>}
                          </div>
                          {address && <p className="day-addr">{address}</p>}
                          <div className="day-actions">
                            {address && (
                              <a className="btn small" href={`https://www.openstreetmap.org/search?query=${encodeURIComponent(address)}`} target="_blank" rel="noreferrer">
                                Route
                              </a>
                            )}
                            {reportDef && (
                              <button type="button" className={`btn small${report ? '' : ' primary'}`} onClick={() => openReport(t, crewIds)}>
                                {report ? (report.state === 'signed' ? 'Bericht ansehen (unterschrieben)' : 'Bericht fortsetzen') : 'Bautagesbericht'}
                              </button>
                            )}
                          </div>
                          {formDef && (templates.data ?? []).some((x) => x.appliesTo === 'task') && (
                            <div className="day-forms" aria-label="Formulare">
                              {(templates.data ?? [])
                                .filter((x) => x.appliesTo === 'task')
                                // vorgesehenes Formular (aus Vorlage oder Vertrag) zuerst
                                .sort((a, b) => Number(b.id === t.formTemplateId) - Number(a.id === t.formTemplateId))
                                .map((tpl) => {
                                  const entry = forms.data?.items.find((f) => f.taskId === t.id && f.templateId === tpl.id);
                                  const planned = tpl.id === t.formTemplateId;
                                  return (
                                    <button
                                      key={tpl.id}
                                      type="button"
                                      title={planned ? 'Für diese Aufgabe vorgesehen' : undefined}
                                      className={`btn small${planned && !entry ? ' primary' : ''}${entry?.state === 'done' ? ' done' : ''}`}
                                      onClick={() => openForm(t, tpl.id).catch((e) => alert((e as Error).message))}
                                    >
                                      {tpl.name}
                                      {entry ? (entry.state === 'done' ? ' ✓' : ' – in Arbeit') : ''}
                                    </button>
                                  );
                                })}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

interface ProjectChoice {
  id: number;
  name: string;
  code: string | null;
  /** heute eingeplant */
  today?: boolean;
  partner?: string | null;
}
interface SelfStatus {
  name: string;
  openSince: string | null;
  openProject: ProjectChoice | null;
  todayMinutes: number;
  todayNetMinutes: number;
  balanceMinutes: number;
  /** Unternehmen erlaubt Stempeln ohne Netz (Zeit vom Handy, wird nachgesendet und geprüft) */
  offlineClock?: boolean;
  projects: ProjectChoice[];
}
const CLOCK = '/attendance/self';
interface WaitingClock {
  action: 'in' | 'out';
  at: string;
  projectId?: number;
}
const waitingClocks = async () => (await waitingFor(CLOCK)).map((c) => c.body as WaitingClock);
const projectLabel = (p: ProjectChoice) => (p.code ? `${p.code} – ${p.name}` : p.name);
/** Auswahl im Feld: '' = ohne Projekt (nach Einsatzplan), sonst die Projekt-ID */
const SEARCH = 'search';

/**
 * Kommen/Gehen in der App (z. B. direkt auf der Baustelle) – dieselben Regeln wie am Kiosk.
 * Projektzeit: beim Kommen ein Projekt wählen und unterwegs wechseln. Ohne Auswahl verteilt sich die Zeit wie bisher nach
 * dem Einsatzplan (Lohnexport je Kostenstelle, Nachkalkulation).
 * Ohne Netz: nur wenn am Unternehmen eingeschaltet, merkt sich das Handy Kommen/Gehen mit Uhrzeit und sendet es nach.
 */
function ClockCard() {
  const qc = useQueryClient();
  // läuft die Zeit, jede Minute neu holen (Pause nach ArbZG rechnet die Datenbank)
  const status = useQuery({
    queryKey: ['attendance-self'],
    queryFn: () => api<SelfStatus>('/attendance/self'),
    retry: false,
    refetchInterval: (q) => (q.state.data?.openSince ? 60_000 : false),
  });
  /** gewählt, aber noch nicht gebucht; null = unverändert (beim Gehen: laufendes Projekt) */
  const [choice, setChoice] = useState<string | null>(null);
  const [found, setFound] = useState<ProjectChoice[]>([]);
  /** ohne Netz gestempelt, noch nicht gesendet (älteste zuerst) */
  const [waiting, setWaiting] = useState<WaitingClock[]>([]);
  const waitingCount = useRef(0);
  const readWaiting = async () => {
    let list = await waitingClocks();
    if (list.length < waitingCount.current) {
      // gesendet: erst den neuen Stand holen, sonst stünde dazwischen kurz der alte da
      await qc.invalidateQueries({ queryKey: ['attendance-self'] });
      list = await waitingClocks();
    }
    waitingCount.current = list.length;
    setWaiting(list);
  };
  useEffect(() => {
    const read = () => void readWaiting();
    read();
    window.addEventListener('kraken:queue', read);
    return () => window.removeEventListener('kraken:queue', read);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const last = waiting[waiting.length - 1];
  const openSince = last ? (last.action === 'in' ? last.at : null) : (status.data?.openSince ?? null);
  const done = () => {
    setChoice(null);
    return qc.invalidateQueries({ queryKey: ['attendance-self'] });
  };
  // Kam auf „Kommen“ keine Antwort, trägt das nächste „Kommen“ dieselbe Nummer: gebucht wird nur einmal. „Gehen“ ist etwas Neues.
  const attempt = useRef<{ going: boolean; id: string; at: number } | null>(null);
  const toggle = useMutation({
    mutationFn: async (projectId: number | null): Promise<{ status: string; autoClosedAt?: string }> => {
      const going = !!openSince;
      const at = Date.now();
      const before = attempt.current;
      const id = before && before.going === going && at - before.at < 2 * 60_000 ? before.id : newRequestId();
      const later = async () => {
        // wie am Server: zweimal in einer Minute ist ein Versehen
        if (at - Date.parse(last?.at ?? openSince ?? '') < 60_000) return { status: 'ignored' };
        const body: WaitingClock = { action: going ? 'out' : 'in', at: new Date(at).toISOString(), ...(projectId && !going ? { projectId } : {}) };
        await enqueue('POST', CLOCK, body, CLOCK, id);
        attempt.current = null;
        await readWaiting();
        return { status: 'waiting' };
      };
      // früher Gestempeltes wartet noch: hinten anstellen, sonst überholt diese Buchung sie
      if (last) {
        const res = await later();
        void transferNow();
        return res;
      }
      attempt.current = { going, id, at };
      try {
        const res = await api<{ status: string; autoClosedAt?: string }>(CLOCK, { method: 'POST', body: projectId ? { projectId } : {}, requestId: id });
        attempt.current = null;
        return res;
      } catch (err) {
        if (!status.data?.offlineClock || !isUnreachable(err)) throw err;
        return later().catch(() => {
          throw err; // Gerät kann nichts ablegen (privates Fenster): nicht gebucht
        });
      }
    },
    onSuccess: done,
    onError: done,
  });
  const change = useMutation({
    mutationFn: (projectId: number | null) => api<{ status: string }>('/attendance/self/project', { method: 'POST', body: { projectId } }),
    onSuccess: done,
  });
  if (!status.data) return null;
  const s = status.data;
  const open = openSince ? new Date(openSince) : null;
  const options = [...s.projects, ...found.filter((f) => !s.projects.some((p) => p.id === f.id))];
  if (s.openProject && !options.some((p) => p.id === s.openProject!.id)) options.unshift(s.openProject);
  const openProject = last ? (options.find((p) => p.id === last.projectId) ?? null) : s.openProject;
  const current = openProject ? String(openProject.id) : '';
  const value = choice ?? (open ? current : '');
  const picked = value && value !== SEARCH ? Number(value) : null;
  const today = options.filter((p) => p.today);
  const other = options.filter((p) => !p.today);
  const switching = !!open && !last && value !== SEARCH && value !== current;
  const busy = toggle.isPending || change.isPending;
  const error = (toggle.error ?? change.error) as Error | null;
  return (
    <section className={`clock-card${open ? ' is-in' : ''}`} aria-label="Kommen und Gehen">
      <div className="clock-main">
        <p className="clock-state">{open ? `Angemeldet seit ${timeFmt.format(open)}` : 'Nicht angemeldet'}</p>
        {open && <p className="clock-project">{openProject ? `Auf ${projectLabel(openProject)}` : 'Ohne Projekt – nach Einsatzplan'}</p>}
        <p className="clock-facts">
          <span>Heute <b className="num">{formatMinutes(s.todayNetMinutes)} h</b></span>
          <span>Zeitkonto <b className="num">{formatMinutes(s.balanceMinutes, true)} h</b></span>
        </p>
      </div>
      <button
        type="button"
        className={`btn clock-toggle${open ? '' : ' primary'}`}
        disabled={busy || (!open && value === SEARCH)}
        onClick={() => toggle.mutate(open ? null : picked)}
      >
        {open ? 'Gehen' : 'Kommen'}
      </button>
      <div className="clock-more">
        <div className="clock-pick">
          <label htmlFor="clock-project">{open ? 'Projekt wechseln' : 'Projekt'}</label>
          <div className="clock-pick-row">
            <select id="clock-project" value={value} disabled={busy || (!!open && !!last)} onChange={(e) => setChoice(e.target.value)}>
              <option value="">Ohne Projekt – nach Einsatzplan</option>
              {today.length > 0 && (
                <optgroup label="Heute eingeplant">
                  {today.map((p) => (
                    <option key={p.id} value={p.id}>
                      {projectLabel(p)}
                    </option>
                  ))}
                </optgroup>
              )}
              {other.length > 0 && (
                <optgroup label={today.length ? 'Weitere' : 'Zuletzt gebucht'}>
                  {other.map((p) => (
                    <option key={p.id} value={p.id}>
                      {projectLabel(p)}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value={SEARCH}>Anderes Projekt suchen …</option>
            </select>
            {switching && (
              <button type="button" className="btn" disabled={busy} onClick={() => change.mutate(picked)}>
                Wechseln
              </button>
            )}
          </div>
        </div>
        {value === SEARCH && (
          <ProjectSearch
            onPick={(p) => {
              setFound((xs) => [p, ...xs.filter((x) => x.id !== p.id)]);
              setChoice(String(p.id));
            }}
          />
        )}
        {last && (
          <p className="clock-wait" role="status">
            Ohne Netz gestempelt: {waiting.map((w) => `${w.action === 'in' ? 'Kommen' : 'Gehen'} ${timeFmt.format(new Date(w.at))}`).join(', ')}. Wird gesendet, sobald wieder Netz da ist, und danach geprüft.
          </p>
        )}
        {error && (
          <p className="clock-error" role="alert">
            {!(error instanceof ApiError && error.status === 0)
              ? error.message
              : navigator.onLine
                ? 'Keine Antwort vom Server – bitte noch einmal tippen. Doppelt gebucht wird dabei nichts.'
                : 'Nicht gebucht – keine Verbindung. Bitte noch einmal tippen, sobald wieder Netz da ist.'}
          </p>
        )}
        {toggle.data?.status === 'ignored' && (
          <p className="clock-error" role="alert">
            Nicht gebucht – die letzte Buchung ist noch keine Minute her. Sie sind weiter {open ? 'angemeldet' : 'abgemeldet'}. Bitte in einer Minute noch einmal tippen.
          </p>
        )}
        {toggle.data?.status === 'in' && toggle.data.autoClosedAt && (
          <p className="clock-error" role="alert">
            Sie wurden heute um {timeFmt.format(new Date(toggle.data.autoClosedAt))} automatisch abgemeldet – das war deshalb ein neues Kommen. Wollten Sie gehen? Dann gleich noch einmal „Gehen“ und den Tag prüfen lassen.
          </p>
        )}
        <TimesheetLinks />
      </div>
    </section>
  );
}

/** Laufendes Projekt ohne heutigen Einsatz finden (Name, Kürzel oder Auftraggeber) */
function ProjectSearch({ onPick }: { onPick: (p: ProjectChoice) => void }) {
  const [q, setQ] = useState('');
  const term = q.trim();
  const res = useQuery({
    queryKey: ['attendance-projects', term],
    queryFn: () => api<{ items: ProjectChoice[] }>(`/attendance/self/projects?q=${encodeURIComponent(term)}`),
    enabled: term.length >= 2,
    staleTime: 30_000,
  });
  return (
    <div className="clock-search">
      <input type="search" autoFocus placeholder="Projekt, Kürzel oder Auftraggeber" aria-label="Projekt suchen" value={q} onChange={(e) => setQ(e.target.value)} />
      {term.length >= 2 && res.data && (
        <ul>
          {res.data.items.length === 0 && <li className="muted">Kein laufendes Projekt gefunden</li>}
          {res.data.items.map((p) => (
            <li key={p.id}>
              <button type="button" className="link-btn" onClick={() => onPick(p)}>
                {projectLabel(p)}
              </button>
              {p.partner && <small className="muted"> {p.partner}</small>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Resturlaub und schnelle Wege zu „Urlaub beantragen“ / „Krank melden“ */
function LeaveStrip() {
  const q = useQuery({
    queryKey: ['leave-self'],
    queryFn: () => api<{ balance: { remaining: number; planned: number } | null; types: { kind: string }[]; approvalsPending: number }>('/leave/self'),
    retry: false,
    staleTime: 60_000,
  });
  if (!q.data) return null;
  const left = q.data.balance?.remaining ?? 0;
  return (
    <p className="leave-strip">
      <span>
        Resturlaub <span className="num">{left.toLocaleString('de-DE', { maximumFractionDigits: 1 })} Tage</span>
      </span>
      {q.data.types.some((t) => t.kind === 'vacation') && <Link to="/urlaub?neu=vacation">Urlaub beantragen</Link>}
      {q.data.types.some((t) => t.kind === 'sick') && <Link to="/urlaub?neu=sick">Krank melden</Link>}
      {q.data.approvalsPending > 0 && (
        <Link to="/urlaub" className="leave-pending">
          {q.data.approvalsPending === 1 ? '1 Antrag' : `${q.data.approvalsPending} Anträge`} zu genehmigen
        </Link>
      )}
    </p>
  );
}

/** Eigene Monatsliste (Arbeitszeitnachweis) als PDF – dieser und letzter Monat */
function TimesheetLinks() {
  const [err, setErr] = useState('');
  const now = new Date();
  const months = [new Date(now.getFullYear(), now.getMonth(), 1), new Date(now.getFullYear(), now.getMonth() - 1, 1)];
  const label = new Intl.DateTimeFormat('de-DE', { month: 'long' });
  const key = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  return (
    <p className="clock-sheets">
      <span>Monatsliste:</span>
      {months.map((d) => (
        <button key={key(d)} type="button" className="link-btn" onClick={() => openPdf(`/attendance/self/timesheet?month=${key(d)}`).catch((e) => setErr((e as Error).message))}>
          {label.format(d)}
        </button>
      ))}
      {err && <span className="clock-error">{err}</span>}
    </p>
  );
}
