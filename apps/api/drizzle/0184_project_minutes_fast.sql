/* Arbeitszeit je Tag und Projekt (0161) in einem Durchgang je Mitarbeiter statt „jeder Tag gegen jeden Einsatz“:
   Nachkalkulation und Lohnexport je Kostenstelle brauchten nach einigen Jahren Stempelungen Minuten statt Millisekunden.
   Regel und Ergebnis unverändert:
   - Anteil je gebuchtem Projekt = Arbeitszeit × Minuten der Abschnitte auf dem Projekt / alle abgeschlossenen Minuten des Tages
   - der Anteil ohne Projekt verteilt sich auf die Einsätze des Tages nach deren Dauer
   - ohne Einsatz: Projekt NULL (keine Kostenstelle)
   booked = true für gebuchte Zeit, false für nach Einsatzplan verteilte. */
CREATE OR REPLACE FUNCTION attendance_project_minutes(p_emp int, p_from date, p_to date)
RETURNS TABLE (day date, project_id int, minutes numeric, booked boolean) LANGUAGE sql STABLE AS $$
  WITH src AS (
    -- d = Arbeitszeit des Tages, i = gestempelte Minuten je Projekt, a = Sekunden je Einsatz am Tag
    SELECT 'd' AS kind, ad.day, NULL::int AS project_id, ad.net_minutes::numeric AS v
    FROM attendance_days ad
    WHERE ad.employee_id = p_emp AND ad.day BETWEEN p_from AND p_to AND ad.net_minutes > 0
    UNION ALL
    SELECT 'i', kraken_local_day(t.check_in), t.project_id, sum(t.minutes)::numeric
    FROM attendances t
    WHERE t.employee_id = p_emp AND t.active AND t.check_out IS NOT NULL AND t.minutes > 0
      AND t.check_in >= (p_from::timestamp AT TIME ZONE 'Europe/Berlin') AND t.check_in < ((p_to + 1)::timestamp AT TIME ZONE 'Europe/Berlin')
    GROUP BY 2, 3
    UNION ALL
    SELECT 'a', x.day, x.project_id, x.secs
    FROM (
      SELECT g.day, s.project_id,
             extract(epoch FROM least(s.e, g.day::timestamp + interval '1 day') - greatest(s.s, g.day::timestamp)) AS secs
      FROM (
        SELECT a.project_id, a.start AT TIME ZONE 'Europe/Berlin' AS s, a."end" AT TIME ZONE 'Europe/Berlin' AS e
        FROM assignments a
        WHERE a.employee_id = p_emp AND a.active AND a."end" > a.start
          AND a.start < ((p_to + 1)::timestamp AT TIME ZONE 'Europe/Berlin') AND a."end" > (p_from::timestamp AT TIME ZONE 'Europe/Berlin')
      ) s
      CROSS JOIN LATERAL (
        SELECT greatest(s.s::date, p_from) + n AS day
        FROM generate_series(0, least(s.e::date, p_to) - greatest(s.s::date, p_from)) n
      ) g
    ) x
    WHERE x.secs > 0
  ), tot AS (
    SELECT src.*,
           max(v) FILTER (WHERE kind = 'd') OVER w AS net,
           sum(v) FILTER (WHERE kind = 'i') OVER w AS clocked,
           sum(v) FILTER (WHERE kind = 'i' AND src.project_id IS NULL) OVER w AS unbooked,
           sum(v) FILTER (WHERE kind = 'a') OVER w AS planned
    FROM src
    WINDOW w AS (PARTITION BY src.day)
  ), free AS (
    SELECT tot.*, CASE WHEN clocked > 0 THEN net * coalesce(unbooked, 0) / clocked ELSE net END AS rest FROM tot WHERE net > 0
  )
  SELECT f.day, f.project_id,
         CASE f.kind WHEN 'i' THEN f.net * f.v / f.clocked WHEN 'a' THEN f.rest * f.v / f.planned ELSE f.rest END,
         f.kind = 'i'
  FROM free f
  WHERE (f.kind = 'i' AND f.project_id IS NOT NULL)
     OR (f.kind = 'a' AND f.rest > 0)
     OR (f.kind = 'd' AND f.rest > 0 AND f.planned IS NULL)
$$;
