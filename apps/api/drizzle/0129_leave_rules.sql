/* Urlaub (Issue #15):
   1. Resturlaub auch beim Ändern eines offenen Antrags und beim Genehmigen prüfen
   2. Krankmeldung im Urlaub gibt die Urlaubstage zurück (Urlaub gekürzt/geteilt/storniert) statt abgelehnt zu werden
   3. Austritt nach dem 30.6.: mindestens der volle gesetzliche Jahresurlaub (Einstellung am Unternehmen) */

ALTER TABLE "companies" ADD COLUMN "vacation_exit_rule" varchar(10) DEFAULT 'statutory' NOT NULL;
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_vacation_exit_rule_ck CHECK (vacation_exit_rule IN ('statutory', 'prorata'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  lt leave_types;
  emp_user int;
  y int;
  need numeric;
  own numeric;
  b record;
  ot leave_types;
  -- Urlaub wird durch eine Krankmeldung gekürzt (leave_sick_cuts_vacation): Zeitraum und Status bleiben wie gesetzt
  adjusting boolean := coalesce(current_setting('kraken.leave_adjust', true), '') = 'on';
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  SELECT * INTO lt FROM leave_types WHERE id = NEW.type_id;
  emp_user := e.user_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Entscheidung bleiben Zeitraum und Art fest – stornieren und neu beantragen
    IF OLD.state <> 'requested' AND NOT adjusting AND (NEW.employee_id, NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part)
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
  ELSIF adjusting THEN
    NULL; -- abgespaltener Teil eines Urlaubs: Status und Entscheidung wie beim ursprünglichen Antrag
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

  -- Reicht der Resturlaub (beantragte zählen schon mit)? Je Kalenderjahr geprüft – beim Anlegen, beim Ändern von Zeitraum,
  -- Art oder Tagesanteil eines offenen Antrags und beim Genehmigen (Issue #15). Die eigenen bisherigen Tage zählen dabei
  -- nicht doppelt: Sie stecken schon in „beantragt“ bzw. „genommen“ und werden wieder gutgeschrieben.
  IF lt.deducts_vacation AND NEW.active AND NEW.state IN ('requested', 'approved') AND NOT adjusting AND (
       TG_OP = 'INSERT'
    OR (NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part, NEW.employee_id) IS DISTINCT FROM (OLD.type_id, OLD.date_from, OLD.date_to, OLD.day_part, OLD.employee_id)
    OR (NEW.state = 'approved' AND OLD.state = 'requested')
    OR (NEW.active AND NOT OLD.active)) THEN
    IF TG_OP = 'UPDATE' THEN SELECT * INTO ot FROM leave_types WHERE id = OLD.type_id; END IF;
    FOR y IN extract(year FROM NEW.date_from)::int .. extract(year FROM NEW.date_to)::int LOOP
      need := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, greatest(NEW.date_from, make_date(y, 1, 1)),
                                                                least(NEW.date_to, make_date(y, 12, 31)), NEW.day_part)), 0);
      own := 0;
      IF TG_OP = 'UPDATE' AND OLD.active AND OLD.state IN ('requested', 'approved') AND ot.deducts_vacation AND OLD.employee_id = NEW.employee_id THEN
        own := coalesce((SELECT sum(fraction) FROM leave_days_of(OLD.employee_id, greatest(OLD.date_from, make_date(y, 1, 1)),
                                                                 least(OLD.date_to, make_date(y, 12, 31)), OLD.day_part)), 0);
      END IF;
      SELECT * INTO b FROM leave_vacation_balance(NEW.employee_id, y);
      IF need > 0 AND b.remaining - b.planned + own < need THEN
        RAISE EXCEPTION 'Nicht genug Resturlaub % (frei: % Tage, beantragt: % Tage)', y,
          replace(trim(to_char(b.remaining - b.planned + own, 'FM9990.0')), '.', ','), replace(trim(to_char(need, 'FM9990.0')), '.', ',')
          USING ERRCODE = 'KR400', HINT = 'dateTo';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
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
  x := CASE WHEN x - floor(x) >= 0.5 THEN ceil(x) ELSE round(x, 1) END;
  -- Austritt in der zweiten Jahreshälfte nach erfüllter Wartezeit (BUrlG § 5 Abs. 1 c, § 4): mindestens der volle gesetzliche
  -- Jahresurlaub (4 Wochen = 4 × Arbeitstage je Woche); der vertragliche Mehrurlaub bleibt gezwölftelt. Gilt nicht im
  -- Eintrittsjahr. Einstellung am Unternehmen („statutory“ = so, „prorata“ = immer 1/12 je Monat wie früher).
  IF c.vacation_exit_rule = 'statutory' AND e.exit_date IS NOT NULL AND extract(year FROM e.exit_date) = p_year
     AND e.exit_date > make_date(p_year, 6, 30) AND (e.entry_date IS NULL OR e.entry_date < make_date(p_year, 1, 1))
     AND (e.entry_date IS NULL OR e.exit_date >= (e.entry_date + interval '6 months')::date) THEN
    x := greatest(x, least(base, 4 * length(e.work_days)));
  END IF;
  RETURN x;
END $$;
--> statement-breakpoint
/* Krankheit im Urlaub (BUrlG § 9): Eine Krankmeldung, die einen beantragten oder genehmigten Urlaub überschneidet, gibt die
   Urlaubstage zurück – der Urlaub wird gekürzt, geteilt oder (ganz überdeckt) storniert, mit Vermerk am Antrag. Andere
   Abwesenheiten (Sonderurlaub, Überstundenabbau …) bleiben eine Überschneidung und werden abgelehnt. */
CREATE OR REPLACE FUNCTION leave_sick_cuts_vacation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  k text;
  v record;
  span text;
  head_days numeric;
  tail_days numeric;
  tail_id int;
  what text;
BEGIN
  SELECT kind INTO k FROM leave_types WHERE id = NEW.type_id;
  IF k IS DISTINCT FROM 'sick' OR NOT NEW.active THEN RETURN NEW; END IF;
  span := to_char(NEW.date_from, 'DD.MM.YYYY') || CASE WHEN NEW.date_to <> NEW.date_from THEN '–' || to_char(NEW.date_to, 'DD.MM.YYYY') ELSE '' END;
  PERFORM set_config('kraken.leave_adjust', 'on', true);
  FOR v IN SELECT l.* FROM leaves l JOIN leave_types t ON t.id = l.type_id
           WHERE l.employee_id = NEW.employee_id AND l.active AND l.state IN ('requested', 'approved') AND t.deducts_vacation
             AND l.date_from <= NEW.date_to AND l.date_to >= NEW.date_from
           ORDER BY l.date_from FOR UPDATE OF l LOOP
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
    what := CASE WHEN head_days > 0 THEN 'gekürzt' WHEN tail_id IS NOT NULL THEN 'storniert, der Urlaub danach steht als eigener Eintrag'
                 ELSE 'storniert' END;
    INSERT INTO messages (model, record_id, body, created_by)
    VALUES ('leave', v.id, 'Wegen Krankmeldung ' || span || ' ' || what || ' – die Krankheitstage gehen zurück aufs Urlaubskonto (BUrlG § 9)'
            || CASE WHEN head_days > 0 AND tail_id IS NOT NULL THEN '; der Urlaub danach steht als eigener Eintrag.' ELSE '.' END, NEW.created_by);
  END LOOP;
  PERFORM set_config('kraken.leave_adjust', '', true);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_sick_cuts_vacation BEFORE INSERT ON leaves FOR EACH ROW EXECUTE FUNCTION leave_sick_cuts_vacation();
--> statement-breakpoint
DROP TRIGGER company_vacation_changed ON companies;
--> statement-breakpoint
CREATE TRIGGER company_vacation_changed AFTER UPDATE OF vacation_days, vacation_carry_until, holiday_state, vacation_exit_rule ON companies
  FOR EACH ROW EXECUTE FUNCTION company_vacation_changed();
--> statement-breakpoint
SELECT leave_refresh_all();
