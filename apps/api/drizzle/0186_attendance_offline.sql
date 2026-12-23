/* Stempeln am eigenen Handy ohne Netz (je Unternehmen einschaltbar, Standard aus): Das Handy merkt sich die Uhrzeit und sendet sie
   nach. Quelle „offline“; der Arbeitstag trägt den Hinweis „offline“ und steht zur Prüfung, weil die Uhr des Handys verstellbar ist. Bis dahin gehen Stunden und Zuschläge nicht in den Lohnexport. */
ALTER TABLE companies ADD COLUMN attendance_offline boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE attendances DROP CONSTRAINT attendances_source_ck;
--> statement-breakpoint
ALTER TABLE attendances ADD CONSTRAINT attendances_source_ck CHECK (source IN ('kiosk', 'terminal', 'app', 'manual', 'auto', 'offline'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.attendance_day_refresh(p_emp integer, p_day date)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  emp employees;
  comp companies;
  r record;
  lv record;
  prev_out timestamptz := NULL;
  v_first timestamptz;
  v_last timestamptz;
  worked int := 0;
  brk int := 0;
  n int := 0;
  any_open boolean := false;
  any_auto boolean := false;
  any_offline boolean := false;
  deducted int;
  net int;
  target int := 0;
  credit int := 0;
  workday boolean;
  hol text;
  fl text[] := ARRAY[]::text[];
  prev_last timestamptz;
  today date := kraken_local_day(now());
BEGIN
  SELECT * INTO emp FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO comp FROM companies WHERE id = coalesce(emp.company_id, (SELECT min(id) FROM companies));

  FOR r IN SELECT * FROM attendances WHERE employee_id = p_emp AND active AND kraken_local_day(check_in) = p_day ORDER BY check_in LOOP
    n := n + 1;
    v_first := coalesce(v_first, r.check_in);
    IF r.check_out IS NULL THEN
      any_open := true;
    ELSE
      worked := worked + r.minutes;
      v_last := greatest(v_last, r.check_out);
    END IF;
    IF r.auto_closed THEN any_auto := true; END IF;
    IF 'offline' IN (r.source, r.check_out_source) THEN any_offline := true; END IF;
    -- Lücken ab 15 Minuten sind Pausen im Sinne des ArbZG
    IF prev_out IS NOT NULL AND extract(epoch FROM r.check_in - prev_out) / 60 >= 15 THEN
      brk := brk + round(extract(epoch FROM r.check_in - prev_out) / 60)::int;
    END IF;
    prev_out := r.check_out;
  END LOOP;

  hol := kraken_holiday(p_day, coalesce(emp.holiday_state, comp.holiday_state));
  IF hol IS NULL AND position(extract(isodow FROM p_day)::text IN emp.work_days) > 0
     AND (emp.entry_date IS NULL OR p_day >= emp.entry_date) AND (emp.exit_date IS NULL OR p_day <= emp.exit_date)
     AND coalesce(emp.weekly_hours, 0) > 0 AND length(emp.work_days) > 0 THEN
    target := round(emp.weekly_hours * 60 / length(emp.work_days))::int;
  END IF;

  workday := target > 0;
  -- genehmigte Abwesenheit an diesem Tag
  -- (auch zwei halbe Tage, z. B. vormittags Urlaub, nachmittags krank)
  SELECT min(lt.name) AS name,
         least(1.0, sum(CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END)) AS fraction,
         sum(CASE WHEN lt.effect = 'credit' THEN CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END ELSE 0 END) AS credit_fraction,
         sum(CASE WHEN lt.effect = 'none' THEN CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END ELSE 0 END) AS none_fraction,
         string_agg(lt.name || CASE l.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END, ' + ' ORDER BY l.day_part) AS label
    INTO lv
    FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
   WHERE l.employee_id = p_emp AND l.active AND l.state = 'approved' AND p_day BETWEEN l.date_from AND l.date_to;
  IF lv.name IS NOT NULL AND target > 0 THEN
    credit := round(target * least(1.0, lv.credit_fraction))::int;
    target := target - round(target * least(1.0, lv.none_fraction))::int;
  END IF;

  -- ohne Stempel: Zeile nur für vergangene Arbeitstage (fehlt oder abwesend), nicht für Wochenenden im Urlaub
  IF n = 0 AND (p_day >= today OR NOT workday) THEN
    DELETE FROM attendance_days WHERE employee_id = p_emp AND day = p_day;
  ELSE
    -- Pflichtpause nach der Anwesenheit (gestempelte Zeit + Pausen ab 15 Minuten), abgezogen wird nur, was fehlt
    deducted := kraken_break_deduction(worked, brk);
    net := worked - deducted;
    IF v_first IS NOT NULL AND extract(hour FROM v_first AT TIME ZONE 'Europe/Berlin') < comp.attendance_early_hour THEN fl := fl || 'early'::text; END IF;
    IF any_open THEN fl := fl || 'open'::text; END IF;
    IF any_auto THEN fl := fl || 'auto'::text; END IF;
    IF any_offline THEN fl := fl || 'offline'::text; END IF;
    IF deducted > 0 THEN fl := fl || 'break_deducted'::text; END IF;
    IF net > 600 THEN fl := fl || 'over10h'::text; END IF;
    IF n > 0 AND (extract(isodow FROM p_day) = 7 OR hol IS NOT NULL) THEN fl := fl || 'sunday_holiday'::text; END IF;
    -- „keine Anwesenheit“ nur, wenn keine (ganztägige) Abwesenheit eingetragen ist
    IF n = 0 AND target > 0 AND (lv.name IS NULL OR lv.fraction < 1) THEN fl := fl || 'missing'::text; END IF;
    -- an einem Tag mit Urlaubs-/Krankheitsgutschrift gearbeitet: Gutschrift und Arbeitszeit addieren sich (Überstunden) – Hinweis zur Prüfung
    IF n > 0 AND credit > 0 THEN fl := fl || 'leave_work'::text; END IF;
    -- Ruhezeit nach ArbZG § 5: mindestens 11 Stunden zum letzten Gehen am Vortag
    SELECT max(check_out) INTO prev_last FROM attendances
    WHERE employee_id = p_emp AND active AND check_out IS NOT NULL AND kraken_local_day(check_in) < p_day AND check_out > coalesce(v_first, 'infinity') - interval '11 hours';
    IF v_first IS NOT NULL AND prev_last IS NOT NULL AND v_first - prev_last < interval '11 hours' THEN fl := fl || 'rest'::text; END IF;

    INSERT INTO attendance_days AS d (employee_id, day, first_in, last_out, worked_minutes, break_minutes, deducted_minutes, net_minutes,
                                      target_minutes, balance_minutes, holiday, leave_name, leave_minutes, flags, company_id)
    -- solange jemand angemeldet ist, ist der Tag nicht fertig: noch keine Differenz
    VALUES (p_emp, p_day, v_first, v_last, worked, brk, deducted, net, target, CASE WHEN any_open THEN 0 ELSE net + credit - target END,
            hol, lv.label, credit, fl, emp.company_id)
    ON CONFLICT (employee_id, day) DO UPDATE SET
      first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, worked_minutes = EXCLUDED.worked_minutes,
      break_minutes = EXCLUDED.break_minutes, deducted_minutes = EXCLUDED.deducted_minutes, net_minutes = EXCLUDED.net_minutes,
      target_minutes = EXCLUDED.target_minutes, balance_minutes = EXCLUDED.balance_minutes, holiday = EXCLUDED.holiday,
      leave_name = EXCLUDED.leave_name, leave_minutes = EXCLUDED.leave_minutes,
      flags = EXCLUDED.flags, company_id = EXCLUDED.company_id,
      -- neue Hinweise müssen neu geprüft werden
      reviewed = d.reviewed AND d.flags @> EXCLUDED.flags,
      updated_at = now()
    WHERE (d.first_in, d.last_out, d.worked_minutes, d.break_minutes, d.deducted_minutes, d.net_minutes, d.target_minutes, d.balance_minutes,
           d.holiday, d.leave_name, d.leave_minutes, d.flags)
      IS DISTINCT FROM (EXCLUDED.first_in, EXCLUDED.last_out, EXCLUDED.worked_minutes, EXCLUDED.break_minutes, EXCLUDED.deducted_minutes,
                        EXCLUDED.net_minutes, EXCLUDED.target_minutes, EXCLUDED.balance_minutes, EXCLUDED.holiday, EXCLUDED.leave_name,
                        EXCLUDED.leave_minutes, EXCLUDED.flags);
  END IF;

  -- Saldo: abgeschlossene Tage (heute zählt erst morgen)
  UPDATE employees SET overtime_minutes = attendance_account(p_emp, today)
  WHERE id = p_emp AND overtime_minutes IS DISTINCT FROM attendance_account(p_emp, today);
END $function$;
--> statement-breakpoint
/* Nachgesendete Buchung. Anders als beim Umschalter steht fest, was gemeint war (p_action in/out) – so wird aus einem verspäteten
   „Gehen“ nie ein „Kommen“. Wurde inzwischen automatisch abgemeldet, ersetzt das wirkliche Gehen die angenommene Zeit. */
CREATE FUNCTION attendance_offline(p_emp integer, p_at timestamptz, p_action text, p_user integer, p_project integer, p_note text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  last_row attendances;
  r jsonb;
BEGIN
  PERFORM 1 FROM employees WHERE id = p_emp FOR UPDATE;
  SELECT * INTO last_row FROM attendances WHERE employee_id = p_emp AND active ORDER BY check_in DESC LIMIT 1;
  IF p_action = 'out' AND last_row.auto_closed AND p_at > last_row.check_in THEN
    UPDATE attendances SET check_out = p_at, auto_closed = false, check_out_source = 'offline', updated_by = p_user, updated_at = now() WHERE id = last_row.id;
    r := jsonb_build_object('status', 'out', 'employeeId', p_emp, 'at', p_at);
  ELSE
    IF p_action = 'in' AND last_row.id IS NOT NULL AND last_row.check_out IS NULL THEN
      RAISE EXCEPTION 'Schon angemeldet seit %', to_char(last_row.check_in AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI') USING ERRCODE = 'KR409';
    END IF;
    IF p_action = 'out' AND (last_row.id IS NULL OR last_row.check_out IS NOT NULL) THEN
      RAISE EXCEPTION 'Nicht angemeldet – es fehlt das Kommen dazu' USING ERRCODE = 'KR409';
    END IF;
    r := attendance_toggle(p_emp, p_at, 'offline', 'App', p_user, p_project);
    IF r->>'status' = 'ignored' THEN
      RAISE EXCEPTION 'Keine Minute nach der letzten Buchung' USING ERRCODE = 'KR409';
    END IF;
  END IF;
  SELECT * INTO last_row FROM attendances WHERE employee_id = p_emp AND active ORDER BY check_in DESC LIMIT 1;
  UPDATE attendances SET note = left(concat_ws(' · ', note, p_note), 500) WHERE id = last_row.id;
  -- auch wenn der Tag schon geprüft war: diese Zeit hat noch niemand gesehen
  UPDATE attendance_days SET reviewed = false WHERE employee_id = p_emp AND day = kraken_local_day(last_row.check_in) AND reviewed;
  RETURN r;
END $$;
--> statement-breakpoint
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
      -- ohne Netz gestempelt: erst nach der Prüfung (entscheidend ist der Tag des Kommens, auch bei Nacht über Mitternacht)
      AND NOT (coalesce('offline' = ANY(ad.flags), false) AND NOT ad.reviewed)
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
