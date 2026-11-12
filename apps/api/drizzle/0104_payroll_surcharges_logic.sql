-- Lohn: Zuschläge (Nacht, Sonn-/Feiertag …), Überstundenauszahlung mit Freigabe, Kostenstellen am Projekt

ALTER TABLE payroll_surcharges ADD CONSTRAINT payroll_surcharges_holiday_ck CHECK (holiday_mode IN ('any', 'exclude', 'only'));
--> statement-breakpoint
ALTER TABLE payroll_surcharges ADD CONSTRAINT payroll_surcharges_time_ck CHECK (time_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND time_to ~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$');
--> statement-breakpoint
ALTER TABLE payroll_surcharges ADD CONSTRAINT payroll_surcharges_weekdays_ck CHECK (weekdays ~ '^[1-7]+$');
--> statement-breakpoint
ALTER TABLE payroll_surcharges ADD CONSTRAINT payroll_surcharges_monthday_ck CHECK (month_day IS NULL OR month_day ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$');
--> statement-breakpoint
ALTER TABLE overtime_payouts ADD CONSTRAINT overtime_payouts_state_ck CHECK (state IN ('requested', 'approved', 'rejected', 'cancelled'));
--> statement-breakpoint

-- Zuschlagsminuten je Tag und Zuschlagsart aus den Stempelzeiten (Ortszeit), um die gesetzliche Pause gekürzt (anteilig)
CREATE OR REPLACE FUNCTION payroll_surcharge_minutes(p_emp int, p_from date, p_to date)
RETURNS TABLE (day date, surcharge_id int, minutes int) LANGUAGE sql STABLE AS $$
  WITH emp AS (
    SELECT e.company_id, c.holiday_state FROM employees e LEFT JOIN companies c ON c.id = e.company_id WHERE e.id = p_emp
  ), stamps AS (
    SELECT (a.check_in AT TIME ZONE 'Europe/Berlin') AS s, (a.check_out AT TIME ZONE 'Europe/Berlin') AS e,
           coalesce(least(1, ad.net_minutes::numeric / nullif(ad.worked_minutes, 0)), 1) AS factor
    FROM attendances a
    LEFT JOIN attendance_days ad ON ad.employee_id = a.employee_id AND ad.day = kraken_local_day(a.check_in)
    WHERE a.employee_id = p_emp AND a.active AND a.check_out IS NOT NULL
      AND kraken_local_day(a.check_in) BETWEEN p_from - 1 AND p_to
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
$$;
--> statement-breakpoint

-- Arbeitszeit je Kostenstelle: Tagesarbeitszeit anteilig nach den Einsätzen (Einsatzplanung) des Tages; ohne Einsatz: NULL
CREATE OR REPLACE FUNCTION payroll_cost_center_minutes(p_emp int, p_from date, p_to date)
RETURNS TABLE (cost_center text, minutes numeric) LANGUAGE sql STABLE AS $$
  WITH d AS (
    SELECT ad.day, ad.net_minutes FROM attendance_days ad WHERE ad.employee_id = p_emp AND ad.day BETWEEN p_from AND p_to AND ad.net_minutes > 0
  ), w AS (
    SELECT d.day, d.net_minutes, p.cost_center,
           greatest(0, extract(epoch FROM least(a."end" AT TIME ZONE 'Europe/Berlin', d.day::timestamp + interval '1 day') - greatest(a.start AT TIME ZONE 'Europe/Berlin', d.day::timestamp))) AS secs
    FROM d JOIN assignments a ON a.employee_id = p_emp AND a.active
       AND (a.start AT TIME ZONE 'Europe/Berlin') < d.day::timestamp + interval '1 day' AND (a."end" AT TIME ZONE 'Europe/Berlin') > d.day::timestamp
    LEFT JOIN projects p ON p.id = a.project_id
  ), tot AS (
    SELECT day, sum(secs) AS s FROM w GROUP BY day
  )
  SELECT cc, sum(m) FROM (
    SELECT w.cost_center AS cc, w.net_minutes * w.secs / tot.s AS m FROM w JOIN tot USING (day) WHERE tot.s > 0
    UNION ALL
    SELECT NULL, d.net_minutes FROM d WHERE NOT EXISTS (SELECT 1 FROM tot WHERE tot.day = d.day AND tot.s > 0)
  ) x GROUP BY cc ORDER BY cc NULLS LAST
$$;
--> statement-breakpoint

-- Zeitkonto = Summe der Tagesdifferenzen bis vor „bis“ abzüglich genehmigter Überstundenauszahlungen
CREATE OR REPLACE FUNCTION attendance_account(p_emp int, p_until date) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT (coalesce((SELECT sum(balance_minutes) FROM attendance_days WHERE employee_id = p_emp AND day < p_until), 0)
        - coalesce((SELECT round(sum(hours) * 60) FROM overtime_payouts WHERE employee_id = p_emp AND active AND state = 'approved' AND month < p_until), 0))::int
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION attendance_day_refresh(p_emp int, p_day date) RETURNS void LANGUAGE plpgsql AS $$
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
    -- Lücken ab 15 Minuten sind Pausen im Sinne des ArbZG
    IF prev_out IS NOT NULL AND extract(epoch FROM r.check_in - prev_out) / 60 >= 15 THEN
      brk := brk + round(extract(epoch FROM r.check_in - prev_out) / 60)::int;
    END IF;
    prev_out := r.check_out;
  END LOOP;

  hol := kraken_holiday(p_day, comp.holiday_state);
  IF hol IS NULL AND position(extract(isodow FROM p_day)::text IN emp.work_days) > 0
     AND (emp.entry_date IS NULL OR p_day >= emp.entry_date) AND (emp.exit_date IS NULL OR p_day <= emp.exit_date)
     AND coalesce(emp.weekly_hours, 0) > 0 AND length(emp.work_days) > 0 THEN
    target := round(emp.weekly_hours * 60 / length(emp.work_days))::int;
  END IF;

  workday := target > 0;
  -- genehmigte Abwesenheit an diesem Tag
  SELECT lt.name, lt.effect, CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END AS fraction,
         lt.name || CASE l.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END AS label
    INTO lv
    FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
   WHERE l.employee_id = p_emp AND l.active AND l.state = 'approved' AND p_day BETWEEN l.date_from AND l.date_to
   LIMIT 1;
  IF lv.name IS NOT NULL AND target > 0 THEN
    IF lv.effect = 'credit' THEN
      credit := round(target * lv.fraction)::int;
    ELSIF lv.effect = 'none' THEN
      target := target - round(target * lv.fraction)::int;
    END IF;
  END IF;

  -- ohne Stempel: Zeile nur für vergangene Arbeitstage (fehlt oder abwesend), nicht für Wochenenden im Urlaub
  IF n = 0 AND (p_day >= today OR NOT workday) THEN
    DELETE FROM attendance_days WHERE employee_id = p_emp AND day = p_day;
  ELSE
    deducted := greatest(0, kraken_required_break(worked) - brk);
    net := worked - deducted;
    IF v_first IS NOT NULL AND extract(hour FROM v_first AT TIME ZONE 'Europe/Berlin') < comp.attendance_early_hour THEN fl := fl || 'early'::text; END IF;
    IF any_open THEN fl := fl || 'open'::text; END IF;
    IF any_auto THEN fl := fl || 'auto'::text; END IF;
    IF deducted > 0 THEN fl := fl || 'break_deducted'::text; END IF;
    IF net > 600 THEN fl := fl || 'over10h'::text; END IF;
    IF n > 0 AND (extract(isodow FROM p_day) = 7 OR hol IS NOT NULL) THEN fl := fl || 'sunday_holiday'::text; END IF;
    -- „keine Anwesenheit“ nur, wenn keine (ganztägige) Abwesenheit eingetragen ist
    IF n = 0 AND target > 0 AND (lv.name IS NULL OR lv.fraction < 1) THEN fl := fl || 'missing'::text; END IF;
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
END $$;
--> statement-breakpoint

-- ───────────── Überstundenauszahlung ─────────────
CREATE OR REPLACE FUNCTION overtime_payout_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  emp record;
  avail int;
BEGIN
  SELECT full_name, company_id INTO emp FROM employees WHERE id = NEW.employee_id;
  NEW.month := date_trunc('month', NEW.month)::date;
  IF NEW.hours IS NULL OR NEW.hours <= 0 OR NEW.hours > 200 THEN
    RAISE EXCEPTION 'Bitte Stunden zwischen 0,01 und 200 angeben' USING ERRCODE = 'KR400', HINT = 'hours';
  END IF;
  IF NEW.month > date_trunc('month', kraken_local_day(now()))::date THEN
    RAISE EXCEPTION 'Der Abrechnungsmonat liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'month';
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id := emp.company_id; END IF;
  NEW.name := 'Überstundenauszahlung ' || emp.full_name || ' ' || to_char(NEW.month, 'MM/YYYY');
  IF TG_OP = 'UPDATE' THEN
    IF OLD.exported_in IS NOT NULL AND (OLD.hours, OLD.state, OLD.month, OLD.employee_id) IS DISTINCT FROM (NEW.hours, NEW.state, NEW.month, NEW.employee_id) THEN
      RAISE EXCEPTION 'Schon an die Lohnabrechnung übergeben – nicht mehr änderbar' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state IN ('rejected', 'cancelled') AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'Die Auszahlung ist abgeschlossen – bitte eine neue anlegen' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state = 'approved' AND NEW.state NOT IN ('approved', 'cancelled') THEN
      RAISE EXCEPTION 'Eine genehmigte Auszahlung lässt sich nur stornieren' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state = 'approved' AND NEW.state = 'approved' AND (OLD.hours, OLD.month, OLD.employee_id) IS DISTINCT FROM (NEW.hours, NEW.month, NEW.employee_id) THEN
      RAISE EXCEPTION 'Eine genehmigte Auszahlung lässt sich nicht ändern – bitte stornieren und neu anlegen' USING ERRCODE = 'KR409', HINT = 'hours';
    END IF;
  END IF;
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state <> 'approved') THEN
    avail := attendance_account(NEW.employee_id, kraken_local_day(now()));
    IF NEW.hours * 60 > avail THEN
      RAISE EXCEPTION 'Das Zeitkonto reicht nicht: verfügbar sind % Std.', round(greatest(avail, 0) / 60.0, 2) USING ERRCODE = 'KR409', HINT = 'hours';
    END IF;
    NEW.decided_at := now();
  ELSIF NEW.state IN ('rejected', 'cancelled') AND (TG_OP = 'INSERT' OR OLD.state <> NEW.state) THEN
    NEW.decided_at := now();
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER overtime_payout_guard BEFORE INSERT OR UPDATE ON overtime_payouts FOR EACH ROW EXECUTE FUNCTION overtime_payout_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION overtime_payout_after() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  uid int;
  txt text;
BEGIN
  IF NEW.state = 'approved' OR (TG_OP = 'UPDATE' AND OLD.state = 'approved') THEN
    UPDATE employees SET overtime_minutes = attendance_account(id, kraken_local_day(now())) WHERE id = NEW.employee_id;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.state = 'requested' THEN
    PERFORM kraken_notify(kraken_users_with('payout.approve', NEW.company_id), 'Überstundenauszahlung zu prüfen', NEW.name || ': ' || replace(NEW.hours::text, '.', ',') || ' Std.',
      '/m/overtime_payout/' || NEW.id, 'payroll', 'overtime_payout', NEW.id);
  ELSIF TG_OP = 'UPDATE' AND OLD.state = 'requested' AND NEW.state IN ('approved', 'rejected') THEN
    SELECT user_id INTO uid FROM employees WHERE id = NEW.employee_id;
    IF uid IS NOT NULL THEN
      IF NEW.state = 'approved' THEN txt := 'genehmigt: wird mit der Abrechnung ' || to_char(NEW.month, 'MM/YYYY') || ' ausgezahlt'; ELSE txt := 'abgelehnt'; END IF;
      PERFORM kraken_notify(ARRAY[uid], 'Überstundenauszahlung ' || CASE NEW.state WHEN 'approved' THEN 'genehmigt' ELSE 'abgelehnt' END,
        replace(NEW.hours::text, '.', ',') || ' Std. ' || txt, '/m/overtime_payout/' || NEW.id, 'payroll', 'overtime_payout', NEW.id);
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER overtime_payout_after AFTER INSERT OR UPDATE ON overtime_payouts FOR EACH ROW EXECUTE FUNCTION overtime_payout_after();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON overtime_payouts FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('overtime_payout');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION overtime_payout_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'approved' OR OLD.exported_in IS NOT NULL THEN
    RAISE EXCEPTION 'Genehmigte Auszahlungen lassen sich nur stornieren' USING ERRCODE = 'KR409';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER overtime_payout_no_delete BEFORE DELETE ON overtime_payouts FOR EACH ROW EXECUTE FUNCTION overtime_payout_no_delete();
--> statement-breakpoint

-- ───────────── Vorgaben: übliche Zuschlagsarten (Lohnarten tragen die Mandanten selbst ein) ─────────────
INSERT INTO payroll_surcharges (name, sequence, weekdays, holiday_mode, month_day, time_from, time_to, percent) VALUES
  ('Nachtarbeit', 10, '1234567', 'any', NULL, '23:00', '06:00', 25),
  ('Sonntagsarbeit', 20, '7', 'any', NULL, '00:00', '24:00', 50),
  ('Feiertagsarbeit', 30, '1234567', 'only', NULL, '00:00', '24:00', 125),
  ('Heiligabend ab 14 Uhr', 40, '1234567', 'any', '12-24', '14:00', '24:00', 150),
  ('Silvester ab 14 Uhr', 50, '1234567', 'any', '12-31', '14:00', '24:00', 125);
--> statement-breakpoint

-- ───────────── Rechte für bestehende Datenbanken (neue Datenbanken: seed.ts) ─────────────
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'payroll_surcharge.read', 'payroll_surcharge.create', 'payroll_surcharge.write', 'payroll_surcharge.delete',
  'overtime_payout.read', 'overtime_payout.create', 'overtime_payout.write', 'payout.approve']) ORDER BY 1)
WHERE name = 'Personal';
