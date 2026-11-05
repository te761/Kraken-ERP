-- Zeiterfassung: Kommen/Gehen (RFID-Kiosk, Terminal, App), Tagesübersicht mit Pausen nach ArbZG,
-- Feiertagen je Bundesland, Hinweisen und Überstunden-Saldo. Alle Regeln hier, damit Kiosk, Terminals,
-- Node-RED und Korrekturen von Hand denselben Regeln folgen.

CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_order_ck" CHECK ("check_out" IS NULL OR "check_out" > "check_in");
--> statement-breakpoint
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_source_ck" CHECK ("source" IN ('kiosk', 'terminal', 'app', 'manual', 'auto'));
--> statement-breakpoint
-- keine Überschneidungen je Mitarbeiter (offene Anwesenheit reicht bis „unendlich“)
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_no_overlap" EXCLUDE USING gist (
  "employee_id" WITH =, tstzrange("check_in", coalesce("check_out", 'infinity'::timestamptz), '[)') WITH &&
) WHERE ("active");
--> statement-breakpoint
CREATE UNIQUE INDEX "attendances_open_uq" ON "attendances" ("employee_id") WHERE "check_out" IS NULL AND "active";
--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_work_days_ck" CHECK ("work_days" ~ '^[1-7]{0,7}$');
--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_weekly_hours_ck" CHECK ("weekly_hours" IS NULL OR ("weekly_hours" >= 0 AND "weekly_hours" <= 60));
--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_holiday_state_ck" CHECK ("holiday_state" IN ('BW','BY','BE','BB','HB','HH','HE','MV','NI','NW','RP','SL','SN','ST','SH','TH'));
--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_attendance_ck" CHECK ("attendance_early_hour" BETWEEN 0 AND 23 AND "attendance_auto_close_hours" BETWEEN 4 AND 24);
--> statement-breakpoint

/* ───────────── Ausweise ───────────── */

-- Ausweisnummer vergleichbar machen: ohne Leerzeichen/Trenner, Großbuchstaben, ohne führende Nullen
CREATE OR REPLACE FUNCTION kraken_badge(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(ltrim(upper(regexp_replace(coalesce(v, ''), '[^0-9A-Za-z]', '', 'g')), '0'), '')
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION employee_badge_normalize() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.badge := kraken_badge(NEW.badge);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER employee_badge_normalize BEFORE INSERT OR UPDATE OF badge ON employees FOR EACH ROW EXECUTE FUNCTION employee_badge_normalize();
--> statement-breakpoint
UPDATE employees SET badge = badge WHERE badge IS NOT NULL;
--> statement-breakpoint

/* ───────────── Feiertage je Bundesland ───────────── */

CREATE OR REPLACE FUNCTION kraken_easter(y int) RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  a int := y % 19; b int := y / 100; c int := y % 100; d int := b / 4; e int := b % 4;
  f int := (b + 8) / 25; g int := (b - f + 1) / 3; h int := (19 * a + b - d - g + 15) % 30;
  i int := c / 4; k int := c % 4; l int := (32 + 2 * e + 2 * i - h - k) % 7; m int := (a + 11 * h + 22 * l) / 451;
BEGIN
  RETURN make_date(y, (h + l - 7 * m + 114) / 31, ((h + l - 7 * m + 114) % 31) + 1);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_holidays(y int, st text) RETURNS TABLE(day date, name text) LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  e date := kraken_easter(y);
BEGIN
  RETURN QUERY SELECT x.d, x.n FROM (VALUES
    (make_date(y, 1, 1), 'Neujahr', true),
    (make_date(y, 1, 6), 'Heilige Drei Könige', st IN ('BW', 'BY', 'ST')),
    (make_date(y, 3, 8), 'Internationaler Frauentag', st = 'BE' OR (st = 'MV' AND y >= 2023)),
    (e - 2, 'Karfreitag', true),
    (e, 'Ostersonntag', st = 'BB'),
    (e + 1, 'Ostermontag', true),
    (make_date(y, 5, 1), 'Tag der Arbeit', true),
    (e + 39, 'Christi Himmelfahrt', true),
    (e + 49, 'Pfingstsonntag', st = 'BB'),
    (e + 50, 'Pfingstmontag', true),
    (e + 60, 'Fronleichnam', st IN ('BW', 'BY', 'HE', 'NW', 'RP', 'SL')),
    (make_date(y, 8, 15), 'Mariä Himmelfahrt', st = 'SL'),
    (make_date(y, 9, 20), 'Weltkindertag', st = 'TH'),
    (make_date(y, 10, 3), 'Tag der Deutschen Einheit', true),
    (make_date(y, 10, 31), 'Reformationstag', st IN ('BB', 'MV', 'SN', 'ST', 'TH', 'HB', 'HH', 'NI', 'SH')),
    (make_date(y, 11, 1), 'Allerheiligen', st IN ('BW', 'BY', 'NW', 'RP', 'SL')),
    -- Buß- und Bettag: Mittwoch vor dem 23. November
    (make_date(y, 11, 22) - ((extract(isodow FROM make_date(y, 11, 22))::int + 4) % 7), 'Buß- und Bettag', st = 'SN'),
    (make_date(y, 12, 25), '1. Weihnachtstag', true),
    (make_date(y, 12, 26), '2. Weihnachtstag', true)
  ) AS x(d, n, ok) WHERE x.ok;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_holiday(d date, st text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT name FROM kraken_holidays(extract(year FROM d)::int, st) WHERE day = d LIMIT 1
$$;
--> statement-breakpoint

/* ───────────── Anwesenheit ───────────── */

-- Tag einer Anwesenheit = Datum des Kommens in deutscher Zeit (Nachtschicht zählt zum Anfangstag)
CREATE OR REPLACE FUNCTION kraken_local_day(t timestamptz) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT (t AT TIME ZONE 'Europe/Berlin')::date
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION attendance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.check_in > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'Kommen liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'checkIn';
  END IF;
  IF NEW.check_out > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'Gehen liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'checkOut';
  END IF;
  IF NEW.check_out IS NOT NULL AND NEW.check_out - NEW.check_in > interval '16 hours' THEN
    RAISE EXCEPTION 'Länger als 16 Stunden am Stück – bitte die Zeiten prüfen' USING ERRCODE = 'KR400', HINT = 'checkOut';
  END IF;
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM employees WHERE id = NEW.employee_id));
  NEW.minutes := CASE WHEN NEW.check_out IS NULL THEN NULL ELSE round(extract(epoch FROM NEW.check_out - NEW.check_in) / 60)::int END;
  IF TG_OP = 'UPDATE' AND NEW.check_out IS DISTINCT FROM OLD.check_out AND NEW.source <> 'auto' AND NOT NEW.auto_closed THEN
    NEW.check_out_source := coalesce(NEW.check_out_source, 'manual');
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER attendance_guard BEFORE INSERT OR UPDATE ON attendances FOR EACH ROW EXECUTE FUNCTION attendance_guard();
--> statement-breakpoint

-- Pflichtpause nach ArbZG § 4 – gekappt, damit der Abzug nicht unter die Schwelle drückt (6:10 h → 10 min)
CREATE OR REPLACE FUNCTION kraken_required_break(worked int) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN worked <= 360 THEN 0
    WHEN worked <= 540 THEN least(30, worked - 360)
    ELSE least(45, 30 + (worked - 540))
  END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION attendance_day_refresh(p_emp int, p_day date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  emp employees;
  comp companies;
  r record;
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

  IF n = 0 AND (target = 0 OR p_day >= today) THEN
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
    IF n = 0 AND target > 0 THEN fl := fl || 'missing'::text; END IF;
    -- Ruhezeit nach ArbZG § 5: mindestens 11 Stunden zum letzten Gehen am Vortag
    SELECT max(check_out) INTO prev_last FROM attendances
    WHERE employee_id = p_emp AND active AND check_out IS NOT NULL AND kraken_local_day(check_in) < p_day AND check_out > coalesce(v_first, 'infinity') - interval '11 hours';
    IF v_first IS NOT NULL AND prev_last IS NOT NULL AND v_first - prev_last < interval '11 hours' THEN fl := fl || 'rest'::text; END IF;

    INSERT INTO attendance_days AS d (employee_id, day, first_in, last_out, worked_minutes, break_minutes, deducted_minutes, net_minutes,
                                      target_minutes, balance_minutes, holiday, flags, company_id)
    -- solange jemand angemeldet ist, ist der Tag nicht fertig: noch keine Differenz
    VALUES (p_emp, p_day, v_first, v_last, worked, brk, deducted, net, target, CASE WHEN any_open THEN 0 ELSE net - target END, hol, fl, emp.company_id)
    ON CONFLICT (employee_id, day) DO UPDATE SET
      first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, worked_minutes = EXCLUDED.worked_minutes,
      break_minutes = EXCLUDED.break_minutes, deducted_minutes = EXCLUDED.deducted_minutes, net_minutes = EXCLUDED.net_minutes,
      target_minutes = EXCLUDED.target_minutes, balance_minutes = EXCLUDED.balance_minutes, holiday = EXCLUDED.holiday,
      flags = EXCLUDED.flags, company_id = EXCLUDED.company_id,
      -- neue Hinweise müssen neu geprüft werden
      reviewed = d.reviewed AND d.flags @> EXCLUDED.flags,
      updated_at = now()
    WHERE (d.first_in, d.last_out, d.worked_minutes, d.break_minutes, d.deducted_minutes, d.net_minutes, d.target_minutes, d.balance_minutes, d.holiday, d.flags)
      IS DISTINCT FROM (EXCLUDED.first_in, EXCLUDED.last_out, EXCLUDED.worked_minutes, EXCLUDED.break_minutes, EXCLUDED.deducted_minutes,
                        EXCLUDED.net_minutes, EXCLUDED.target_minutes, EXCLUDED.balance_minutes, EXCLUDED.holiday, EXCLUDED.flags);
  END IF;

  -- Saldo: abgeschlossene Tage (heute zählt erst morgen)
  UPDATE employees SET overtime_minutes = coalesce((
    SELECT sum(balance_minutes) FROM attendance_days WHERE employee_id = p_emp AND day < today), 0)::int
  WHERE id = p_emp AND overtime_minutes IS DISTINCT FROM coalesce((
    SELECT sum(balance_minutes) FROM attendance_days WHERE employee_id = p_emp AND day < today), 0)::int;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION attendance_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d date;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    d := kraken_local_day(OLD.check_in);
    PERFORM attendance_day_refresh(OLD.employee_id, d);
    PERFORM attendance_day_refresh(OLD.employee_id, d + 1); -- Ruhezeit am Folgetag
  END IF;
  IF TG_OP <> 'DELETE' THEN
    d := kraken_local_day(NEW.check_in);
    PERFORM attendance_day_refresh(NEW.employee_id, d);
    IF EXISTS (SELECT 1 FROM attendance_days WHERE employee_id = NEW.employee_id AND day = d + 1) THEN
      PERFORM attendance_day_refresh(NEW.employee_id, d + 1);
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER attendance_changed AFTER INSERT OR UPDATE OR DELETE ON attendances FOR EACH ROW EXECUTE FUNCTION attendance_changed();
--> statement-breakpoint

-- Zeitraum neu berechnen (z. B. nach Änderung der Wochenarbeitszeit)
CREATE OR REPLACE FUNCTION attendance_recompute(p_emp int, p_from date, p_to date) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  d date;
  n int := 0;
BEGIN
  FOR d IN SELECT generate_series(p_from, least(p_to, kraken_local_day(now()) - 1), interval '1 day')::date LOOP
    PERFORM attendance_day_refresh(p_emp, d);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

/* ───────────── Kommen/Gehen ───────────── */

-- Ein Aufruf je Stempel: offen → Gehen, sonst → Kommen. Doppelt gehalten (unter 60 s) zählt nicht.
CREATE OR REPLACE FUNCTION attendance_toggle(p_emp int, p_at timestamptz, p_source text, p_device text, p_user int) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  emp employees;
  open_row attendances;
  last_evt timestamptz;
  action text;
  today_min int;
  d date := kraken_local_day(p_at);
BEGIN
  SELECT * INTO emp FROM employees WHERE id = p_emp FOR UPDATE; -- Stempel eines Mitarbeiters nacheinander
  IF NOT FOUND OR NOT emp.active THEN
    RAISE EXCEPTION 'Mitarbeiter nicht gefunden oder archiviert' USING ERRCODE = 'KR400';
  END IF;
  SELECT max(greatest(check_in, coalesce(check_out, check_in))) INTO last_evt FROM attendances WHERE employee_id = p_emp AND active;
  IF last_evt IS NOT NULL AND p_at < last_evt THEN
    RAISE EXCEPTION 'Die Buchung liegt vor der letzten Buchung (%)', to_char(last_evt AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI') USING ERRCODE = 'KR409';
  END IF;
  IF last_evt IS NOT NULL AND p_at - last_evt < interval '60 seconds' THEN
    RETURN jsonb_build_object('status', 'ignored', 'employeeId', emp.id, 'name', emp.full_name, 'at', p_at);
  END IF;
  SELECT * INTO open_row FROM attendances WHERE employee_id = p_emp AND active AND check_out IS NULL;
  IF FOUND THEN
    UPDATE attendances SET check_out = p_at, check_out_source = p_source, updated_by = p_user, updated_at = now() WHERE id = open_row.id;
    action := 'out';
  ELSE
    INSERT INTO attendances (employee_id, check_in, source, device, created_by, updated_by) VALUES (p_emp, p_at, p_source, p_device, p_user, p_user);
    action := 'in';
  END IF;
  SELECT coalesce(sum(CASE WHEN check_out IS NULL THEN round(extract(epoch FROM p_at - check_in) / 60) ELSE minutes END), 0)::int INTO today_min
  FROM attendances WHERE employee_id = p_emp AND active AND kraken_local_day(check_in) = d;
  SELECT * INTO emp FROM employees WHERE id = p_emp;
  RETURN jsonb_build_object(
    'status', action, 'employeeId', emp.id, 'name', emp.full_name, 'firstName', emp.first_name, 'at', p_at,
    'todayMinutes', today_min, 'todayNetMinutes', today_min - greatest(0, kraken_required_break(today_min) - coalesce((SELECT break_minutes FROM attendance_days WHERE employee_id = p_emp AND day = d), 0)),
    'balanceMinutes', emp.overtime_minutes);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION attendance_badge(p_badge text, p_at timestamptz, p_source text, p_device text, p_user int) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  emp_id int;
BEGIN
  SELECT id INTO emp_id FROM employees WHERE badge = kraken_badge(p_badge) AND active;
  IF emp_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unknown', 'badge', kraken_badge(p_badge));
  END IF;
  RETURN attendance_toggle(emp_id, p_at, p_source, p_device, p_user);
END $$;
--> statement-breakpoint

/* ───────────── Regelmäßig (aus der API, jede Viertelstunde) ───────────── */

-- Abmelden vergessen: nach X Stunden beenden (Sollzeit + Pause, höchstens X Stunden) und zur Prüfung markieren
CREATE OR REPLACE FUNCTION attendance_auto_close() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  mins int;
BEGIN
  FOR r IN
    SELECT a.id, a.check_in, a.employee_id, c.attendance_auto_close_hours AS hours,
           coalesce((SELECT target_minutes FROM attendance_days d WHERE d.employee_id = a.employee_id AND d.day = kraken_local_day(a.check_in)), 0) AS target
    FROM attendances a JOIN employees e ON e.id = a.employee_id
    JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
    WHERE a.active AND a.check_out IS NULL AND a.check_in < now() - make_interval(hours => c.attendance_auto_close_hours)
  LOOP
    mins := least(r.hours * 60, coalesce(nullif(r.target, 0), 480) + kraken_required_break(coalesce(nullif(r.target, 0), 480) + 45));
    UPDATE attendances SET check_out = r.check_in + make_interval(mins => mins), auto_closed = true, check_out_source = 'auto', updated_at = now()
    WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

-- Abwesenheiten entdecken: Arbeitstage ohne Anwesenheit des Vortags erscheinen in der Tagesübersicht („fehlt“)
CREATE OR REPLACE FUNCTION attendance_mark_missing(p_day date) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  e record;
  n int := 0;
BEGIN
  FOR e IN SELECT id FROM employees WHERE active AND coalesce(weekly_hours, 0) > 0 LOOP
    PERFORM attendance_day_refresh(e.id, p_day);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON attendances FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('attendance');
--> statement-breakpoint

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['attendance.read', 'attendance_day.read']) ORDER BY 1)
WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['attendance.self']) ORDER BY 1)
WHERE name IN ('Monteur', 'Disposition');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['attendance_day.read']) ORDER BY 1)
WHERE name = 'Prozesse (Node-RED)';
