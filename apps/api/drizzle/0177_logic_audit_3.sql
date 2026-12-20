/* Logikprüfung 3
   1. Pausenabzug nach ArbZG § 4: Die Pflichtpause richtet sich nach der Arbeitszeit nach Abzug der Pause. Bisher wurde sie aus den
      gestempelten Minuten bestimmt und nur um gestempelte Pausen gemindert: Zwischen 9:00 und 9:45 Std. Anwesenheit ohne Pause
      ergab das zu wenig Arbeitszeit (9:15 → 8:30 statt 8:45, 9:30 → 8:45 statt 9:00), 6:20 Std. gestempelt mit 15 Min. Pause
      dazwischen nur 5 statt 15 Min. Abzug (6:15 Std. Arbeit ohne die vorgeschriebenen 30 Min. Pause).
      kraken_required_break rechnet jetzt mit der Anwesenheit (gestempelt + Pausen), kraken_break_deduction zieht nur ab, was fehlt.
   4. Halber Tag krank in einem ganzen Urlaubstag: nur diese Hälfte geht aufs Urlaubskonto zurück, die andere bleibt Urlaub
      (bisher ging der ganze Tag zurück und der Tag stand mit halbem Soll offen).
   5. Aufmaß: Der Rabatt der Auftragsposition zählt im Wert des Aufmaßes wie auf der Rechnung (bisher Menge × Preis ohne Rabatt).
   Punkte 2 und 3 (Vertragsrechnungen) stehen in src/contracts/contracts.ts. */

-- 1. Pflichtpause aus der Anwesenheit: über 6 Std. 30 Min., über 9 Std. 45 Min. – im Übergang nur so viel,
--    dass die Arbeitszeit nicht unter 6 bzw. 9 Std. fällt (6:20 Std. anwesend → 20 Min., 9:40 Std. → 40 Min.)
DROP FUNCTION IF EXISTS kraken_required_break(int)
--> statement-breakpoint
CREATE FUNCTION kraken_required_break(presence int) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN presence <= 360 THEN 0
    WHEN presence <= 390 THEN presence - 360
    WHEN presence <= 570 THEN 30
    WHEN presence <= 585 THEN presence - 540
    ELSE 45
  END
$$
--> statement-breakpoint
-- Abzug von der gestempelten Zeit: Pflichtpause der Anwesenheit abzüglich der gestempelten Pausen (Lücken ab 15 Min.)
CREATE OR REPLACE FUNCTION kraken_break_deduction(worked int, brk int) RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT greatest(0, kraken_required_break(worked + greatest(brk, 0)) - greatest(brk, 0))
$$
--> statement-breakpoint
CREATE OR REPLACE FUNCTION attendance_day_refresh(p_emp integer, p_day date)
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
CREATE OR REPLACE FUNCTION attendance_auto_close() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  d record;
  n int := 0;
  mins int;
  goal int;
  total int;
BEGIN
  FOR r IN
    SELECT a.id, a.check_in, a.employee_id, c.attendance_auto_close_hours AS hours
    FROM attendances a JOIN employees e ON e.id = a.employee_id
    JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
    WHERE a.active AND a.check_out IS NULL AND a.check_in < now() - make_interval(hours => c.attendance_auto_close_hours)
    ORDER BY a.check_in
  LOOP
    -- Tageszeile: Soll, Gutschrift, Minuten der schon beendeten Stempel und Pausen dazwischen (je Stempel neu gelesen)
    SELECT coalesce(max(x.target_minutes), 0) AS target, coalesce(max(x.leave_minutes), 0) AS credit,
           coalesce(max(x.worked_minutes), 0) AS worked, coalesce(max(x.break_minutes), 0) AS brk
      INTO d FROM attendance_days x WHERE x.employee_id = r.employee_id AND x.day = kraken_local_day(r.check_in);
    goal := greatest(0, d.target - d.credit);
    IF goal = 0 THEN
      -- Tag ohne (restliches) Soll: keine Stunden annehmen, der Tag steht ohnehin zur Prüfung
      mins := 1;
    ELSE
      -- Anwesenheit des ganzen Tages, die nach Abzug der Pflichtpause (ArbZG § 4, abzüglich genommener Pausen) das Soll ergibt
      -- (Soll über 6 Std.: 30 Min. Pause insgesamt, über 9 Std.: 45 Min.)
      total := goal + CASE WHEN goal <= 360 THEN 0 WHEN goal <= 540 THEN greatest(0, 30 - d.brk) ELSE greatest(0, 45 - d.brk) END;
      mins := greatest(1, least(r.hours * 60, total - d.worked));
    END IF;
    UPDATE attendances SET check_out = r.check_in + make_interval(mins => mins), auto_closed = true, check_out_source = 'auto', updated_at = now()
    WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION attendance_toggle(p_emp int, p_at timestamptz, p_source text, p_device text, p_user int, p_project int DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  emp employees;
  open_row attendances;
  last_evt timestamptz;
  action text;
  today_min int;
  proj int := NULL;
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
    INSERT INTO attendances (employee_id, check_in, source, device, project_id, created_by, updated_by)
    VALUES (p_emp, p_at, p_source, p_device, p_project, p_user, p_user);
    action := 'in';
    proj := p_project;
  END IF;
  SELECT coalesce(sum(CASE WHEN check_out IS NULL THEN round(extract(epoch FROM p_at - check_in) / 60) ELSE minutes END), 0)::int INTO today_min
  FROM attendances WHERE employee_id = p_emp AND active AND kraken_local_day(check_in) = d;
  SELECT * INTO emp FROM employees WHERE id = p_emp;
  RETURN jsonb_build_object(
    'status', action, 'employeeId', emp.id, 'name', emp.full_name, 'firstName', emp.first_name, 'at', p_at, 'projectId', proj,
    'todayMinutes', today_min, 'todayNetMinutes', today_min - kraken_break_deduction(today_min, coalesce((SELECT break_minutes FROM attendance_days WHERE employee_id = p_emp AND day = d), 0)),
    'balanceMinutes', emp.overtime_minutes);
END $$;
--> statement-breakpoint
-- 4. Halber Tag krank in einem ganzen Urlaubstag
CREATE OR REPLACE FUNCTION leave_sick_cuts_vacation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  k text;
  v record;
  span text;
  head_days numeric;
  tail_days numeric;
  tail_id int;
  half_id int;
  keep_part text;
  cut_part text;
  what text;
  cut_from date;
  cut_to date;
  cuts int := 0;
BEGIN
  SELECT kind INTO k FROM leave_types WHERE id = NEW.type_id;
  IF k IS DISTINCT FROM 'sick' OR NOT NEW.active THEN RETURN NEW; END IF;
  span := to_char(NEW.date_from, 'DD.MM.YYYY') || CASE WHEN NEW.date_to <> NEW.date_from THEN '–' || to_char(NEW.date_to, 'DD.MM.YYYY') ELSE '' END
          || CASE NEW.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END;
  PERFORM set_config('kraken.leave_adjust', 'on', true);
  FOR v IN SELECT l.* FROM leaves l JOIN leave_types t ON t.id = l.type_id
           WHERE l.employee_id = NEW.employee_id AND l.active AND l.state IN ('requested', 'approved') AND t.deducts_vacation
             AND l.date_from <= NEW.date_to AND l.date_to >= NEW.date_from
             -- halber Urlaubstag in der anderen Tageshälfte bleibt
             AND NOT (NEW.day_part <> 'full' AND l.day_part <> 'full' AND NEW.day_part <> l.day_part)
           ORDER BY l.date_from FOR UPDATE OF l LOOP
    -- halber Tag krank in einem ganzen Urlaubstag: nur diese Hälfte geht zurück, die andere bleibt Urlaub
    keep_part := CASE WHEN NEW.day_part <> 'full' AND v.day_part = 'full' AND NEW.date_from = NEW.date_to
                      THEN CASE NEW.day_part WHEN 'am' THEN 'pm' ELSE 'am' END END;
    cut_part := CASE WHEN keep_part IS NOT NULL THEN NEW.day_part ELSE v.day_part END;
    -- Arbeitstage vor und nach der Krankheit (Wochenenden und Feiertage zählen nicht)
    head_days := CASE WHEN v.date_from < NEW.date_from
      THEN coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, v.date_from, NEW.date_from - 1, v.day_part)), 0) ELSE 0 END;
    tail_days := CASE WHEN v.date_to > NEW.date_to
      THEN coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, NEW.date_to + 1, v.date_to, v.day_part)), 0) ELSE 0 END;
    -- erst den bisherigen Eintrag kürzen bzw. stornieren (sonst überschneidet sich der neue Abschnitt mit ihm)
    IF head_days > 0 THEN
      UPDATE leaves SET date_to = NEW.date_from - 1, updated_at = now() WHERE id = v.id;
    ELSE
      UPDATE leaves SET state = 'cancelled', updated_at = now() WHERE id = v.id;
    END IF;
    tail_id := NULL;
    IF tail_days > 0 THEN
      -- Rest nach der Krankheit als eigener Abschnitt (gleicher Status, gleiche Entscheidung)
      INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, state, approver_id, decided_by, decided_at, note,
                          created_by, updated_by)
      VALUES (v.employee_id, v.type_id, NEW.date_to + 1, v.date_to, v.day_part, v.state, v.approver_id, v.decided_by, v.decided_at,
              left(coalesce(v.note || ' · ', '') || 'Fortsetzung nach Krankmeldung ' || span, 500), NEW.created_by, NEW.created_by)
      RETURNING id INTO tail_id;
    END IF;
    half_id := NULL;
    IF keep_part IS NOT NULL AND coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, NEW.date_from, NEW.date_from, keep_part)), 0) > 0 THEN
      -- die gesunde Hälfte des Tages bleibt Urlaub (gleicher Status, gleiche Entscheidung)
      INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, state, approver_id, decided_by, decided_at, note,
                          created_by, updated_by)
      VALUES (v.employee_id, v.type_id, NEW.date_from, NEW.date_from, keep_part, v.state, v.approver_id, v.decided_by, v.decided_at,
              left(coalesce(v.note || ' · ', '') || 'Rest des Tages neben der Krankmeldung ' || span, 500), NEW.created_by, NEW.created_by)
      RETURNING id INTO half_id;
    END IF;
    -- herausgenommene Urlaubstage festhalten (nur wenn Arbeitstage darin liegen)
    cut_from := greatest(v.date_from, NEW.date_from);
    cut_to := least(v.date_to, NEW.date_to);
    IF coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, cut_from, cut_to, cut_part)), 0) > 0 THEN
      INSERT INTO leave_sick_cuts (sick_leave_id, vacation_leave_id, tail_leave_id, employee_id, type_id, date_from, date_to, day_part, state,
                                   approver_id, decided_by, decided_at, shortened, company_id)
      VALUES (NEW.id, v.id, tail_id, v.employee_id, v.type_id, cut_from, cut_to, cut_part, v.state,
              v.approver_id, v.decided_by, v.decided_at, head_days > 0, v.company_id);
      cuts := cuts + 1;
    END IF;
    what := CASE WHEN head_days > 0 THEN 'gekürzt' WHEN tail_id IS NOT NULL THEN 'storniert, der Urlaub danach steht als eigener Eintrag'
                 ELSE 'storniert' END;
    INSERT INTO messages (model, record_id, body, created_by)
    VALUES ('leave', v.id, 'Wegen Krankmeldung ' || span || ' ' || what || ' – die Krankheitstage gehen zurück aufs Urlaubskonto (BUrlG § 9)'
            || CASE WHEN head_days > 0 AND tail_id IS NOT NULL THEN '; der Urlaub danach steht als eigener Eintrag.' ELSE '.' END
            || CASE WHEN half_id IS NOT NULL THEN ' Der ' || CASE keep_part WHEN 'am' THEN 'Vormittag' ELSE 'Nachmittag' END
                    || ' am ' || to_char(NEW.date_from, 'DD.MM.YYYY') || ' bleibt Urlaub (eigener Eintrag).' ELSE '' END
            || ' Wird die Krankmeldung storniert (z. B. weil keine AU kommt), steht der Urlaub wieder.', NEW.created_by);
  END LOOP;
  PERFORM set_config('kraken.leave_adjust', '', true);
  IF cuts > 0 THEN
    -- Gutschrift nur mit ärztlichem Attest (BUrlG § 9) – auch für den ersten Krankheitstag
    NEW.certificate_required := true;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_sick_restore()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  r leave_sick_cuts;
  v leaves;
  tl leaves;
  actor int;
  span text;
  why text;
  new_id int;
  was_adjusting text := coalesce(current_setting('kraken.leave_adjust', true), '');
BEGIN
  IF NOT (OLD.active AND OLD.state IN ('requested', 'approved')) THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.active AND NEW.state IN ('requested', 'approved') THEN RETURN NULL; END IF;
    actor := coalesce(NEW.updated_by, NEW.created_by);
  ELSE
    actor := coalesce(OLD.updated_by, OLD.created_by);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM leave_sick_cuts WHERE sick_leave_id = OLD.id AND restored_at IS NULL) THEN RETURN NULL; END IF;
  span := to_char(OLD.date_from, 'DD.MM.YYYY') || CASE WHEN OLD.date_to <> OLD.date_from THEN '–' || to_char(OLD.date_to, 'DD.MM.YYYY') ELSE '' END;
  PERFORM set_config('kraken.leave_adjust', 'on', true);
  FOR r IN SELECT * FROM leave_sick_cuts WHERE sick_leave_id = OLD.id AND restored_at IS NULL ORDER BY date_from FOR UPDATE LOOP
    SELECT * INTO v FROM leaves WHERE id = r.vacation_leave_id;
    SELECT * INTO tl FROM leaves WHERE id = r.tail_leave_id;
    why := CASE
      WHEN r.shortened AND NOT (v.active AND v.state IN ('requested', 'approved')) THEN 'der Urlaub davor inzwischen storniert ist'
      WHEN r.tail_leave_id IS NOT NULL AND NOT (tl.active AND tl.state IN ('requested', 'approved')) THEN 'der Urlaub danach inzwischen storniert ist'
      WHEN EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = r.employee_id AND l.id <> OLD.id AND l.active
                     AND l.state IN ('requested', 'approved') AND l.date_from <= r.date_to AND l.date_to >= r.date_from
                     -- die andere Hälfte des Tages (z. B. vormittags Urlaub neben nachmittags krank) steht nicht im Weg
                     AND NOT (r.day_part <> 'full' AND l.day_part <> 'full' AND l.day_part <> r.day_part))
        THEN 'in dem Zeitraum inzwischen eine andere Abwesenheit steht'
      END;
    IF why IS NULL THEN
      INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, state, approver_id, decided_by, decided_at, note,
                          created_by, updated_by)
      VALUES (r.employee_id, r.type_id, r.date_from, r.date_to, r.day_part, r.state, r.approver_id, r.decided_by, r.decided_at,
              left(coalesce(v.note || ' · ', '') || 'wiederhergestellt nach Storno der Krankmeldung ' || span, 500), actor, actor)
      RETURNING id INTO new_id;
      UPDATE leave_sick_cuts SET restored_leave_id = new_id, restored_at = now() WHERE id = r.id;
      INSERT INTO messages (model, record_id, body, created_by)
      VALUES ('leave', new_id, 'Wiederhergestellt: Die Krankmeldung ' || span || ' ist nicht mehr gültig, die Tage zählen wieder als Urlaub.', actor);
    ELSE
      UPDATE leave_sick_cuts SET restored_at = now(), note = left('nicht wiederhergestellt, weil ' || why, 300) WHERE id = r.id;
      INSERT INTO messages (model, record_id, body, created_by)
      VALUES ('leave', r.vacation_leave_id, 'Die Krankmeldung ' || span || ' ist nicht mehr gültig. Der Urlaub '
              || to_char(r.date_from, 'DD.MM.YYYY') || CASE WHEN r.date_to <> r.date_from THEN '–' || to_char(r.date_to, 'DD.MM.YYYY') ELSE '' END
              || ' wurde nicht wiederhergestellt, weil ' || why || ' – bitte bei Bedarf neu eintragen.', actor);
    END IF;
  END LOOP;
  PERFORM set_config('kraken.leave_adjust', was_adjusting, true);
  RETURN NULL;
END $function$;
--> statement-breakpoint
-- 5. Aufmaß mit dem Rabatt der Auftragsposition
ALTER TABLE measurement_lines ADD COLUMN discount numeric(5, 2) NOT NULL DEFAULT 0
--> statement-breakpoint
ALTER TABLE measurement_lines DROP COLUMN subtotal
--> statement-breakpoint
ALTER TABLE measurement_lines ADD COLUMN subtotal numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price * (1 - discount / 100), 2)) STORED
--> statement-breakpoint
CREATE OR REPLACE FUNCTION measurement_line_discount() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- wie die Rechnung aus dem Aufmaß: Rabatt der Auftragsposition; Nachtrag ohne Position: kein Rabatt
  NEW.discount := coalesce((SELECT discount FROM sale_order_lines WHERE id = NEW.order_line_id), 0);
  RETURN NEW;
END $$
--> statement-breakpoint
CREATE TRIGGER measurement_line_discount BEFORE INSERT OR UPDATE OF order_line_id ON measurement_lines
  FOR EACH ROW EXECUTE FUNCTION measurement_line_discount()
--> statement-breakpoint
DROP TRIGGER measurement_amounts ON measurement_lines
--> statement-breakpoint
CREATE TRIGGER measurement_amounts AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, discount, order_line_id, include, active ON measurement_lines
  FOR EACH ROW EXECUTE FUNCTION measurement_amounts()
--> statement-breakpoint
-- bestehende Aufmaße: Rabatt nachtragen (auch freigegebene und abgerechnete – die Rechnung hatte den Rabatt schon)
ALTER TABLE measurement_lines DISABLE TRIGGER USER
--> statement-breakpoint
UPDATE measurement_lines ml SET discount = ol.discount
  FROM sale_order_lines ol WHERE ol.id = ml.order_line_id AND ol.discount <> 0
--> statement-breakpoint
ALTER TABLE measurement_lines ENABLE TRIGGER USER
--> statement-breakpoint
ALTER TABLE measurements DISABLE TRIGGER USER
--> statement-breakpoint
UPDATE measurements m SET amount_untaxed = coalesce((SELECT sum(subtotal) FROM measurement_lines WHERE measurement_id = m.id AND include AND active), 0)
  WHERE EXISTS (SELECT 1 FROM measurement_lines WHERE measurement_id = m.id AND discount <> 0)
--> statement-breakpoint
ALTER TABLE measurements ENABLE TRIGGER USER
