import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ListResult, Rec } from '../api';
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
  const stages = useQuery({ queryKey: ['list', 'task_stage', 'myday'], queryFn: () => api<ListResult>('/models/task_stage?limit=100') });
  const closed = new Set((stages.data?.items ?? []).filter((s) => s.closed).map((s) => s.id));
  const reports = useQuery({
    queryKey: ['list', 'work_report', 'myday', iso(day)],
    queryFn: () => api<ListResult>(`/models/work_report?f.date=${iso(day)}&limit=200`),
    enabled: !!reportDef,
  });

  const person = employees.data?.items.find((e) => e.id === employeeId);

  async function openReport(task: Rec, crew: number[]) {
    const existing = reports.data?.items.find((r) => r.taskId === task.id);
    if (existing) return navigate(`/m/work_report/${existing.id}`);
    const q = new URLSearchParams({ 'default.taskId': String(task.id), 'default.date': iso(day) });
    if (crew.length) q.set('default.crewIds', crew.join(','));
    navigate(`/m/work_report/new?${q}`);
  }

  return (
    <div className="page myday">
      <header className="page-head">
        <div>
          <h1>Mein Tag</h1>
          <p className="plan-range">{dayFmt.format(day)}{person ? ` – ${person.fullName}` : ''}</p>
        </div>
        <div className="toolbar">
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
        </div>
      </header>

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
