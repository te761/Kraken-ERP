/**
 * Wächter über die regelmäßigen Aufgaben: Eine Aufgabe, die fehlschlägt, fällt auf – eine, die gar nicht erst beginnt, sonst nicht.
 * Läuft in eigenem Takt neben den Aufgaben und meldet den Administratoren, was länger als einen Tag nicht gelaufen ist oder zuletzt
 * fehlgeschlagen ist. Je Aufgabe höchstens eine Meldung am Tag, bei anhaltender Störung eine je Woche.
 *
 * `expected_since` = ab wann die Aufgabe laufen müsste: seit dem Update, dem Einschalten des Moduls oder dem Ende einer Pause des Servers –
 * nach einem Wochenende ohne Strom soll nicht alles als ausgeblieben gelten.
 */
import { sql } from 'drizzle-orm';
import { db, type Tx } from '../db/client';

export interface WatchedJob {
  job: string;
  label: string;
  /** gehört zu eingeschalteten Modulen */
  on: () => boolean;
}
export interface JobState {
  job: string;
  label: string;
  /** late = länger als einen Tag nicht gelaufen, waiting = noch kein Lauf, aber noch nicht überfällig */
  state: 'ok' | 'waiting' | 'late' | 'failed';
  okAt: string | null;
  failedAt: string | null;
  error: string | null;
  notifiedAt: string | null;
}

const LOCK = 7_310_002;
/** Lebenszeichen des Wächters in job_runs */
const SELF = 'jobwatch';
/** Eine Aufgabe je Tag läuft nach spätestens 24:15 Std. wieder (Zeitumstellung: 25:15) */
const LATE = sql`interval '26 hours'`;

const names = (jobs: { job: string }[]) => `{${jobs.map((j) => j.job).join(',')}}`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' }) : null);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** Stand aller eingeschalteten Aufgaben, in der Reihenfolge der Liste */
export async function jobStates(tx: Pick<Tx, 'execute'>, all: WatchedJob[]): Promise<JobState[]> {
  const jobs = all.filter((j) => j.on());
  const rows = (
    await tx.execute(sql`
      SELECT job, ok_at, failed_at, error, notified_at,
             CASE WHEN failed_at > coalesce(ok_at, '-infinity') THEN 'failed'
                  WHEN expected_since IS NOT NULL AND greatest(ok_at, expected_since) < now() - ${LATE} THEN 'late'
                  WHEN ok_at IS NULL THEN 'waiting' ELSE 'ok' END AS state
      FROM job_runs WHERE job = ANY (${names(jobs)}::text[])`)
  ).rows as Record<string, unknown>[];
  return jobs.map((j) => {
    const r = rows.find((x) => x.job === j.job);
    return { job: j.job, label: j.label, state: (r?.state as JobState['state']) ?? 'waiting', okAt: iso(r?.ok_at), failedAt: iso(r?.failed_at), error: (r?.error as string) ?? null, notifiedAt: iso(r?.notified_at) };
  });
}

/** Hat sich der Wächter in der letzten Stunde gemeldet? Wenn nicht, laufen auch die Aufgaben nicht. */
export async function watchAlive(tx: Pick<Tx, 'execute'>) {
  return !!(await tx.execute(sql`SELECT 1 FROM job_runs WHERE job = ${SELF} AND ok_at > now() - interval '1 hour'`)).rows.length;
}

export const jobProblem = (j: JobState) =>
  j.state === 'failed' ? `${j.label}: zuletzt fehlgeschlagen (${when(j.failedAt)})` : `${j.label}: ${j.okAt ? `zuletzt gelaufen am ${when(j.okAt)}` : 'noch nie gelaufen'}`;

/** Ein Durchgang; liefert die gemeldeten Aufgaben */
export async function watchJobs(all: WatchedJob[]): Promise<string[]> {
  return db.transaction(async (tx) => {
    const [lock] = (await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${LOCK}) AS ok`)).rows as { ok: boolean }[];
    if (!lock.ok) return [];
    // war der Server aus, zählt die Zeit für alle neu
    if (!(await watchAlive(tx))) await tx.execute(sql`UPDATE job_runs SET expected_since = NULL`);
    const on = names(all.filter((j) => j.on()));
    await tx.execute(sql`UPDATE job_runs SET expected_since = NULL WHERE job <> ALL (${on}::text[])`);
    await tx.execute(sql`
      INSERT INTO job_runs (job, expected_since) SELECT unnest(${on}::text[]), now()
      ON CONFLICT (job) DO UPDATE SET expected_since = coalesce(job_runs.expected_since, now())`);
    await tx.execute(sql`INSERT INTO job_runs (job, ok_at) VALUES (${SELF}, now()) ON CONFLICT (job) DO UPDATE SET ok_at = now()`);

    const day = 86_400_000;
    const due = (await jobStates(tx, all)).filter((j) => {
      if (j.state !== 'late' && j.state !== 'failed') return false;
      if (!j.notifiedAt) return true;
      const age = Date.now() - Date.parse(j.notifiedAt);
      return age > 7 * day || (age > day && !!j.okAt && j.okAt > j.notifiedAt);
    });
    if (!due.length) return [];
    await tx.execute(sql`
      SELECT kraken_notify(kraken_users_with('*', NULL), ${due.length === 1 ? `Regelmäßige Aufgabe gestört: ${due[0].label}` : `${due.length} regelmäßige Aufgaben gestört`},
        ${`${due.map(jobProblem).join('\n')}\nEinzelheiten unter Einstellungen › System.`}, '/einstellungen/system', 'system.jobs', NULL, NULL)`);
    await tx.execute(sql`UPDATE job_runs SET notified_at = now() WHERE job = ANY (${names(due)}::text[])`);
    return due.map((j) => j.job);
  });
}
