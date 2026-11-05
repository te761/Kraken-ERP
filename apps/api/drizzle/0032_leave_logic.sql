/*
 * Abwesenheiten (Urlaub, Krankheit …): Regeln in der Datenbank.
 * - Tage = Arbeitstage des Mitarbeiters ohne Feiertage; halbe Tage nur bei einem Tag
 * - keine Überschneidung offener/genehmigter Abwesenheiten (Ausschlussbedingung)
 * - Genehmiger: fest eingetragen › Benutzer der/des Vorgesetzten › Rolle Personal (approver_id leer)
 * - niemand genehmigt den eigenen Antrag; nach der Entscheidung nur noch stornieren
 * - Urlaubskonto je Jahr: Anspruch (anteilig bei Ein-/Austritt), Korrekturen, Übertrag bis Stichtag, genommen, beantragt
 * - Tagesübersicht: Urlaub/Krankheit gelten als gearbeitet, unbezahlt = kein Soll, Überstundenabbau = Soll bleibt
 */

ALTER TABLE leaves ADD CONSTRAINT leaves_dates_ck CHECK (date_to >= date_from AND date_to - date_from <= 366);
--> statement-breakpoint
ALTER TABLE leaves ADD CONSTRAINT leaves_part_ck CHECK (day_part IN ('full', 'am', 'pm') AND (day_part = 'full' OR date_from = date_to));
--> statement-breakpoint
ALTER TABLE leaves ADD CONSTRAINT leaves_state_ck CHECK (state IN ('requested', 'approved', 'rejected', 'cancelled'));
--> statement-breakpoint
ALTER TABLE leaves ADD CONSTRAINT leaves_no_overlap EXCLUDE USING gist (employee_id WITH =, daterange(date_from, date_to, '[]') WITH &&)
  WHERE (active AND state IN ('requested', 'approved'));
--> statement-breakpoint
ALTER TABLE leave_types ADD CONSTRAINT leave_types_ck CHECK (
  kind IN ('vacation', 'sick', 'child_sick', 'special', 'overtime', 'school', 'unpaid', 'other')
  AND effect IN ('credit', 'none', 'overtime')
  AND (certificate_after_days IS NULL OR certificate_after_days BETWEEN 0 AND 365));
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_vacation_ck CHECK (
  vacation_days BETWEEN 0 AND 60 AND vacation_carry_until ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$');
--> statement-breakpoint
ALTER TABLE employees ADD CONSTRAINT employees_vacation_ck CHECK (vacation_days IS NULL OR vacation_days BETWEEN 0 AND 60);
--> statement-breakpoint
ALTER TABLE leave_adjustments ADD CONSTRAINT leave_adjustments_ck CHECK (year BETWEEN 2000 AND 2100 AND days <> 0 AND days BETWEEN -365 AND 365);
--> statement-breakpoint
CREATE INDEX leave_adjustments_emp_idx ON leave_adjustments (employee_id, year);
--> statement-breakpoint

/* ───────────── Abwesenheitsarten (änderbar unter Zeiterfassung › Abwesenheitsarten) ───────────── */

INSERT INTO leave_types (name, kind, effect, deducts_vacation, needs_approval, self_service, certificate_after_days, sequence) VALUES
  ('Urlaub', 'vacation', 'credit', true, true, true, NULL, 10),
  ('Krankheit', 'sick', 'credit', false, false, true, 3, 20),
  ('Kind krank', 'child_sick', 'none', false, false, true, 0, 30),
  ('Sonderurlaub', 'special', 'credit', false, true, true, NULL, 40),
  ('Überstundenabbau', 'overtime', 'overtime', false, true, true, NULL, 50),
  ('Berufsschule', 'school', 'credit', false, false, false, NULL, 60),
  ('Unbezahlter Urlaub', 'unpaid', 'none', false, true, false, NULL, 70);
--> statement-breakpoint

/* ───────────── Arbeitstage ───────────── */

-- Ist der Tag für diesen Mitarbeiter ein Arbeitstag? (Wochentag laut Vertrag, kein Feiertag, innerhalb Ein-/Austritt)
CREATE OR REPLACE FUNCTION kraken_is_workday(p_emp int, d date) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT position(extract(isodow FROM d)::text IN e.work_days) > 0
     AND kraken_holiday(d, c.holiday_state) IS NULL
     AND (e.entry_date IS NULL OR d >= e.entry_date)
     AND (e.exit_date IS NULL OR d <= e.exit_date)
  FROM employees e JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
  WHERE e.id = p_emp
$$;
--> statement-breakpoint

-- Abwesenheitstage einzeln mit Anteil (1 oder 0,5)
CREATE OR REPLACE FUNCTION leave_days_of(p_emp int, p_from date, p_to date, p_part text)
RETURNS TABLE(day date, fraction numeric) LANGUAGE sql STABLE AS $$
  SELECT g::date, CASE WHEN p_part = 'full' THEN 1.0 ELSE 0.5 END
  FROM generate_series(p_from, p_to, interval '1 day') g
  WHERE kraken_is_workday(p_emp, g::date)
$$;
--> statement-breakpoint

/* ───────────── Urlaubskonto ───────────── */

-- Jahresanspruch: eigener Wert oder Unternehmenswert × Arbeitstage/5; im Ein-/Austrittsjahr 1/12 je vollem Monat (BUrlG § 5),
-- Bruchteile ab einem halben Tag werden aufgerundet
CREATE OR REPLACE FUNCTION leave_entitlement(p_emp int, p_year int) RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE
  e employees;
  c companies;
  base numeric;
  s date;
  t date;
  months int;
  x numeric;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT * INTO c FROM companies WHERE id = coalesce(e.company_id, (SELECT min(id) FROM companies));
  base := coalesce(e.vacation_days, round(c.vacation_days * length(e.work_days) / 5.0, 1));
  s := greatest(make_date(p_year, 1, 1), coalesce(e.entry_date, make_date(p_year, 1, 1)));
  t := least(make_date(p_year, 12, 31), coalesce(e.exit_date, make_date(p_year, 12, 31)));
  IF t < s THEN RETURN 0; END IF;
  IF s = make_date(p_year, 1, 1) AND t = make_date(p_year, 12, 31) THEN RETURN base; END IF;
  months := (extract(year FROM age(t + 1, s)) * 12 + extract(month FROM age(t + 1, s)))::int;
  x := base * months / 12.0;
  RETURN CASE WHEN x - floor(x) >= 0.5 THEN ceil(x) ELSE round(x, 1) END;
END $$;
--> statement-breakpoint

-- Konto eines Jahres. Resturlaub geht ins Folgejahr und verfällt nach dem Stichtag, soweit bis dahin nicht genommen
-- (zuerst wird der Übertrag verbraucht). Hinweis: Verfall setzt nach BAG voraus, dass rechtzeitig darauf hingewiesen wurde.
CREATE OR REPLACE FUNCTION leave_vacation_balance(p_emp int, p_year int)
RETURNS TABLE(year int, entitlement numeric, adjusted numeric, carried numeric, expired numeric, taken numeric, planned numeric,
              remaining numeric, carry_until date) LANGUAGE plpgsql STABLE AS $$
DECLARE
  e employees;
  c companies;
  y int;
  y0 int;
  prev numeric := 0;
  today date := kraken_local_day(now());
  deadline date;
  taken_before numeric;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO c FROM companies WHERE id = coalesce(e.company_id, (SELECT min(id) FROM companies));
  -- Das Konto beginnt im ersten Jahr mit Einträgen (Abwesenheit oder Korrektur), nie vor dem Eintritt.
  -- Davor ist nichts bekannt: Resturlaub bei Einführung als Korrektur „Übertrag aus dem Vorjahr“ eintragen.
  y0 := least(
    p_year,
    coalesce((SELECT min(extract(year FROM l.date_from))::int FROM leaves l WHERE l.employee_id = p_emp AND l.active), p_year),
    coalesce((SELECT min(a.year) FROM leave_adjustments a WHERE a.employee_id = p_emp), p_year));
  y0 := greatest(y0, coalesce(extract(year FROM e.entry_date)::int, y0), p_year - 10);
  FOR y IN y0..p_year LOOP
    deadline := to_date(y || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
    leave_vacation_balance.year := y;
    entitlement := leave_entitlement(p_emp, y);
    adjusted := coalesce((SELECT sum(a.days) FROM leave_adjustments a WHERE a.employee_id = p_emp AND a.year = y), 0);
    SELECT coalesce(sum(d.fraction) FILTER (WHERE l.state = 'approved'), 0),
           coalesce(sum(d.fraction) FILTER (WHERE l.state = 'approved' AND d.day <= deadline), 0),
           coalesce(sum(d.fraction) FILTER (WHERE l.state = 'requested'), 0)
      INTO taken, taken_before, planned
      FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
      CROSS JOIN LATERAL leave_days_of(l.employee_id, greatest(l.date_from, make_date(y, 1, 1)), least(l.date_to, make_date(y, 12, 31)), l.day_part) d
     WHERE l.employee_id = p_emp AND l.active AND lt.deducts_vacation AND l.state IN ('approved', 'requested')
       AND l.date_from <= make_date(y, 12, 31) AND l.date_to >= make_date(y, 1, 1);
    carried := prev;
    expired := CASE WHEN today > deadline AND carried > 0 THEN greatest(0, carried - taken_before) ELSE 0 END;
    remaining := entitlement + adjusted + carried - expired - taken;
    carry_until := deadline;
    prev := remaining;
  END LOOP;
  RETURN NEXT;
END $$;
--> statement-breakpoint

-- Resturlaub im laufenden Jahr am Mitarbeiter pflegen (Anzeige, Liste, Export)
CREATE OR REPLACE FUNCTION leave_refresh_left(p_emp int) RETURNS void LANGUAGE sql AS $$
  UPDATE employees SET vacation_days_left = b.remaining
  FROM leave_vacation_balance(p_emp, extract(year FROM kraken_local_day(now()))::int) b
  WHERE id = p_emp AND vacation_days_left IS DISTINCT FROM b.remaining
$$;
--> statement-breakpoint

/* ───────────── Prüfen und vorbelegen ───────────── */

CREATE OR REPLACE FUNCTION leave_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  lt leave_types;
  emp_user int;
  y int;
  need numeric;
  b record;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  SELECT * INTO lt FROM leave_types WHERE id = NEW.type_id;
  emp_user := e.user_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Entscheidung bleiben Zeitraum und Art fest – stornieren und neu beantragen
    IF OLD.state <> 'requested' AND (NEW.employee_id, NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part)
                                     IS DISTINCT FROM (OLD.employee_id, OLD.type_id, OLD.date_from, OLD.date_to, OLD.day_part) THEN
      RAISE EXCEPTION 'Entschiedene Abwesenheiten lassen sich nicht mehr ändern – bitte stornieren und neu eintragen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'requested' AND NEW.state IN ('approved', 'rejected', 'cancelled'))
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Eigene Anträge kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
  ELSE
    -- neu: Arten ohne Freigabe (z. B. Krankmeldung) gelten sofort
    IF lt.needs_approval THEN
      NEW.state := 'requested';
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
    ELSE
      NEW.state := 'approved';
      NEW.decided_by := NEW.created_by;
      NEW.decided_at := now();
    END IF;
    IF NEW.approver_id IS NULL THEN
      NEW.approver_id := coalesce(e.leave_approver_id, (SELECT m.user_id FROM employees m WHERE m.id = e.manager_id AND m.active));
    END IF;
    IF NEW.approver_id = emp_user THEN
      NEW.approver_id := NULL;
    END IF;
  END IF;

  IF NOT lt.active AND (TG_OP = 'INSERT' OR NEW.type_id <> OLD.type_id) THEN
    RAISE EXCEPTION 'Diese Abwesenheitsart ist archiviert' USING ERRCODE = 'KR400', HINT = 'typeId';
  END IF;

  NEW.company_id := e.company_id;
  NEW.days := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, NEW.date_from, NEW.date_to, NEW.day_part)), 0);
  IF NEW.days = 0 THEN
    RAISE EXCEPTION 'Im gewählten Zeitraum liegt kein Arbeitstag (Wochenende, Feiertag oder außerhalb der Beschäftigung)'
      USING ERRCODE = 'KR400', HINT = 'dateTo';
  END IF;
  NEW.certificate_required := lt.certificate_after_days IS NOT NULL AND (NEW.date_to - NEW.date_from + 1) > lt.certificate_after_days;
  NEW.name := lt.name || ' ' || CASE
    WHEN NEW.date_from = NEW.date_to THEN to_char(NEW.date_from, 'DD.MM.YYYY')
      || CASE NEW.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END
    WHEN extract(year FROM NEW.date_from) = extract(year FROM NEW.date_to) THEN to_char(NEW.date_from, 'DD.MM.') || '–' || to_char(NEW.date_to, 'DD.MM.YYYY')
    ELSE to_char(NEW.date_from, 'DD.MM.YYYY') || '–' || to_char(NEW.date_to, 'DD.MM.YYYY') END;

  -- Neuer Urlaub: reicht der Resturlaub (beantragte zählen schon mit)? Je Kalenderjahr geprüft.
  IF TG_OP = 'INSERT' AND lt.deducts_vacation THEN
    FOR y IN extract(year FROM NEW.date_from)::int .. extract(year FROM NEW.date_to)::int LOOP
      need := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, greatest(NEW.date_from, make_date(y, 1, 1)),
                                                                least(NEW.date_to, make_date(y, 12, 31)), NEW.day_part)), 0);
      SELECT * INTO b FROM leave_vacation_balance(NEW.employee_id, y);
      IF need > 0 AND b.remaining - b.planned < need THEN
        RAISE EXCEPTION 'Nicht genug Resturlaub % (frei: % Tage, beantragt: % Tage)', y,
          replace(trim(to_char(b.remaining - b.planned, 'FM9990.0')), '.', ','), replace(trim(to_char(need, 'FM9990.0')), '.', ',')
          USING ERRCODE = 'KR400', HINT = 'dateTo';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_guard BEFORE INSERT OR UPDATE ON leaves FOR EACH ROW EXECUTE FUNCTION leave_guard();
--> statement-breakpoint

-- Nach jeder Änderung: Tagesübersicht der betroffenen (vergangenen) Tage und Resturlaub neu
CREATE OR REPLACE FUNCTION leave_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d date;
  today date := kraken_local_day(now());
BEGIN
  IF TG_OP <> 'INSERT' THEN
    FOR d IN SELECT generate_series(OLD.date_from, least(OLD.date_to, today), interval '1 day')::date LOOP
      PERFORM attendance_day_refresh(OLD.employee_id, d);
    END LOOP;
    PERFORM leave_refresh_left(OLD.employee_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    FOR d IN SELECT generate_series(NEW.date_from, least(NEW.date_to, today), interval '1 day')::date LOOP
      PERFORM attendance_day_refresh(NEW.employee_id, d);
    END LOOP;
    PERFORM leave_refresh_left(NEW.employee_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_changed AFTER INSERT OR UPDATE OR DELETE ON leaves FOR EACH ROW EXECUTE FUNCTION leave_changed();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON leaves FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('leave');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION leave_adjustment_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    NEW.company_id := (SELECT company_id FROM employees WHERE id = NEW.employee_id);
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_adjustment_company BEFORE INSERT OR UPDATE ON leave_adjustments FOR EACH ROW EXECUTE FUNCTION leave_adjustment_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_adjustment_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM leave_refresh_left(CASE WHEN TG_OP = 'DELETE' THEN OLD.employee_id ELSE NEW.employee_id END);
  IF TG_OP = 'UPDATE' AND OLD.employee_id <> NEW.employee_id THEN PERFORM leave_refresh_left(OLD.employee_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_adjustment_after AFTER INSERT OR UPDATE OR DELETE ON leave_adjustments FOR EACH ROW EXECUTE FUNCTION leave_adjustment_after();
--> statement-breakpoint

-- Anspruch geändert (Urlaubstage, Arbeitstage, Ein-/Austritt) → Resturlaub neu
CREATE OR REPLACE FUNCTION employee_vacation_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM leave_refresh_left(NEW.id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER employee_vacation_changed AFTER INSERT OR UPDATE OF vacation_days, work_days, entry_date, exit_date, company_id ON employees
  FOR EACH ROW EXECUTE FUNCTION employee_vacation_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION company_vacation_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM leave_refresh_left(e.id) FROM employees e WHERE e.company_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER company_vacation_changed AFTER UPDATE OF vacation_days, vacation_carry_until, holiday_state ON companies
  FOR EACH ROW EXECUTE FUNCTION company_vacation_changed();
--> statement-breakpoint

-- Alle Mitarbeiter (täglich aus der API: Jahreswechsel, Verfall am Stichtag)
CREATE OR REPLACE FUNCTION leave_refresh_all() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  n int := 0;
  e int;
BEGIN
  FOR e IN SELECT id FROM employees WHERE active LOOP
    PERFORM leave_refresh_left(e);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

/* ───────────── Tagesübersicht mit Abwesenheiten ───────────── */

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
  UPDATE employees SET overtime_minutes = coalesce((
    SELECT sum(balance_minutes) FROM attendance_days WHERE employee_id = p_emp AND day < today), 0)::int
  WHERE id = p_emp AND overtime_minutes IS DISTINCT FROM coalesce((
    SELECT sum(balance_minutes) FROM attendance_days WHERE employee_id = p_emp AND day < today), 0)::int;
END $$;
--> statement-breakpoint

/* ───────────── Rechte für bestehende Datenbanken (neue Datenbanken: seed.ts) ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'leave.read', 'leave.create', 'leave.write', 'leave.approve', 'leave.self', 'leave_type.read', 'leave_type.create', 'leave_type.write',
  'leave_adjustment.read', 'leave_adjustment.create', 'leave_adjustment.write', 'leave_adjustment.delete']) ORDER BY 1)
WHERE name = 'Personal';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['leave.read', 'leave_type.read', 'leave.self']) ORDER BY 1)
WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['leave.self']) ORDER BY 1)
WHERE name = 'Monteur';
--> statement-breakpoint
SELECT leave_refresh_all();
