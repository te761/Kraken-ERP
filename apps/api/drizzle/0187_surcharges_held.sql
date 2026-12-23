/* Lohnexport: Zuschläge für automatisch beendete und nicht abgemeldete Tage erst nach der Prüfung – die Zeit ist nur angenommen.
   Für die Stunden der Stundenlöhner und für ohne Netz Gestempeltes galt das schon. */
CREATE OR REPLACE FUNCTION public.payroll_surcharge_minutes(p_emp integer, p_from date, p_to date)
 RETURNS TABLE(day date, surcharge_id integer, minutes integer)
 LANGUAGE sql
 STABLE
AS $function$
  WITH emp AS (
    SELECT e.company_id, coalesce(e.holiday_state, c.holiday_state) AS holiday_state
    FROM employees e LEFT JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies)) WHERE e.id = p_emp
  ), stamps AS (
    SELECT (a.check_in AT TIME ZONE 'Europe/Berlin') AS s, (a.check_out AT TIME ZONE 'Europe/Berlin') AS e,
           coalesce(least(1, ad.net_minutes::numeric / nullif(ad.worked_minutes, 0)), 1) AS factor
    FROM attendances a
    LEFT JOIN attendance_days ad ON ad.employee_id = a.employee_id AND ad.day = kraken_local_day(a.check_in)
    WHERE a.employee_id = p_emp AND a.active AND a.check_out IS NOT NULL
      AND kraken_local_day(a.check_in) BETWEEN p_from - 1 AND p_to
      -- automatisch beendet, nicht abgemeldet, ohne Netz gestempelt: erst nach der Prüfung, wie die Stunden (entscheidend ist der Tag des Kommens, auch bei Nacht über Mitternacht)
      AND NOT (coalesce(ad.flags && ARRAY['open', 'auto', 'offline'], false) AND NOT ad.reviewed)
  ), cal AS (
    SELECT g::date AS d FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
  ), rules AS (
    SELECT r.id, r.weekdays, r.holiday_mode, r.month_day,
           split_part(r.time_from, ':', 1)::int * 60 + split_part(r.time_from, ':', 2)::int AS f,
           CASE WHEN r.time_to = '24:00' THEN 1440 ELSE split_part(r.time_to, ':', 1)::int * 60 + split_part(r.time_to, ':', 2)::int END AS t
    FROM payroll_surcharges r, emp WHERE r.active AND (r.company_id IS NULL OR r.company_id = emp.company_id)
  ), segs AS (
    SELECT r.id, c.d, v.a, v.b
    FROM rules r CROSS JOIN cal c
    CROSS JOIN LATERAL (VALUES (r.f, CASE WHEN r.t > r.f THEN r.t ELSE 1440 END), (0, CASE WHEN r.t > r.f THEN 0 ELSE r.t END)) v(a, b)
    WHERE v.b > v.a
      AND position(extract(isodow FROM c.d)::text IN r.weekdays) > 0
      AND (r.month_day IS NULL OR to_char(c.d, 'MM-DD') = r.month_day)
      AND CASE r.holiday_mode
            WHEN 'only' THEN kraken_holiday(c.d, (SELECT holiday_state FROM emp)) IS NOT NULL
            WHEN 'exclude' THEN kraken_holiday(c.d, (SELECT holiday_state FROM emp)) IS NULL
            ELSE true END
  )
  SELECT sg.d, sg.id,
         round(sum(greatest(0, extract(epoch FROM least(st.e, sg.d::timestamp + make_interval(mins => sg.b)) - greatest(st.s, sg.d::timestamp + make_interval(mins => sg.a))) / 60) * st.factor))::int
  FROM segs sg JOIN stamps st ON st.s < sg.d::timestamp + make_interval(mins => sg.b) AND st.e > sg.d::timestamp + make_interval(mins => sg.a)
  GROUP BY sg.d, sg.id
  HAVING round(sum(greatest(0, extract(epoch FROM least(st.e, sg.d::timestamp + make_interval(mins => sg.b)) - greatest(st.s, sg.d::timestamp + make_interval(mins => sg.a))) / 60) * st.factor))::int > 0
  ORDER BY 1, 2
$function$;
