import { PageHead } from '../components/PageHead';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { formatMinutes } from '../format';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ListResult, openPdf, Rec } from '../api';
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

interface SelfStatus {
  name: string;
  openSince: string | null;
  todayMinutes: number;
  todayNetMinutes: number;
  balanceMinutes: number;
}

/** Kommen/Gehen in der App (z. B. direkt auf der Baustelle) – dieselben Regeln wie am Kiosk */
function ClockCard() {
  const qc = useQueryClient();
  // läuft die Zeit, jede Minute neu holen (Pause nach ArbZG rechnet die Datenbank)
  const status = useQuery({
    queryKey: ['attendance-self'],
    queryFn: () => api<SelfStatus>('/attendance/self'),
    retry: false,
    refetchInterval: (q) => (q.state.data?.openSince ? 60_000 : false),
  });
  const toggle = useMutation({
    mutationFn: () => api<{ status: string; autoClosedAt?: string }>('/attendance/self', { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['attendance-self'] }),
  });
  if (!status.data) return null;
  const open = status.data.openSince ? new Date(status.data.openSince) : null;
  const today = status.data.todayNetMinutes;
  return (
    <section className={`clock-card${open ? ' is-in' : ''}`} aria-label="Kommen und Gehen">
      <div>
        <p className="clock-state">{open ? `Angemeldet seit ${timeFmt.format(open)}` : 'Nicht angemeldet'}</p>
        <p className="clock-facts">
          <span>Heute <b className="num">{formatMinutes(today)} h</b></span>
          <span>Zeitkonto <b className="num">{formatMinutes(status.data.balanceMinutes, true)} h</b></span>
        </p>
        {toggle.error && <p className="clock-error" role="alert">{(toggle.error as Error).message}</p>}
        {toggle.data?.status === 'in' && toggle.data.autoClosedAt && (
          <p className="clock-error" role="alert">
            Sie wurden heute um {timeFmt.format(new Date(toggle.data.autoClosedAt))} automatisch abgemeldet – das war deshalb ein neues Kommen. Wollten Sie gehen? Dann gleich noch einmal „Gehen“ und den Tag prüfen lassen.
          </p>
        )}
        <TimesheetLinks />
      </div>
      <button type="button" className={`btn${open ? '' : ' primary'}`} disabled={toggle.isPending} onClick={() => toggle.mutate()}>
        {open ? 'Gehen' : 'Kommen'}
      </button>
    </section>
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
