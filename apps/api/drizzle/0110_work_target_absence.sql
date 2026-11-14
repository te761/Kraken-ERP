CREATE OR REPLACE FUNCTION work_output_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ename text;
  tname text;
  t_target int;
  t_rate numeric;
  u_rate numeric;
  recalc boolean := true;
  absent numeric;
BEGIN
  IF NEW.day > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.exported_in IS NOT NULL AND (OLD.quantity, OLD.state, OLD.day, OLD.employee_id, OLD.project_id, OLD.unit_type_id, OLD.bonus_amount) IS DISTINCT FROM (NEW.quantity, NEW.state, NEW.day, NEW.employee_id, NEW.project_id, NEW.unit_type_id, NEW.bonus_amount) THEN
      RAISE EXCEPTION 'Schon an die Lohnabrechnung übergeben – nicht mehr änderbar' USING ERRCODE = 'KR409', HINT = 'quantity';
    END IF;
    IF OLD.state = 'approved' AND NEW.state = 'approved' THEN
      IF (OLD.quantity, OLD.day, OLD.employee_id, OLD.project_id, OLD.unit_type_id) IS DISTINCT FROM (NEW.quantity, NEW.day, NEW.employee_id, NEW.project_id, NEW.unit_type_id) THEN
        RAISE EXCEPTION 'Freigegebene Leistung lässt sich nicht ändern – bitte erst die Freigabe zurücknehmen' USING ERRCODE = 'KR409', HINT = 'quantity';
      END IF;
      recalc := false;
    END IF;
  END IF;
  SELECT full_name, company_id INTO ename, NEW.company_id FROM employees WHERE id = NEW.employee_id;
  SELECT name, bonus_rate INTO tname, u_rate FROM work_unit_types WHERE id = NEW.unit_type_id;
  NEW.name := ename || ' – ' || tname || ' – ' || to_char(NEW.day, 'DD.MM.YYYY');
  IF recalc THEN
    SELECT per_day, bonus_rate INTO t_target, t_rate FROM work_targets t
    WHERE t.employee_id = NEW.employee_id AND t.project_id = NEW.project_id AND t.unit_type_id = NEW.unit_type_id AND t.active
      AND t.valid_from <= NEW.day AND (t.valid_to IS NULL OR t.valid_to >= NEW.day)
    ORDER BY t.valid_from DESC LIMIT 1;
    -- Abwesenheit: ganzer Tag → keine Vorgabe (kein Bonus), halber Tag → halbe Vorgabe
    IF t_target IS NOT NULL THEN
      SELECT coalesce(sum(CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END), 0) INTO absent FROM leaves l
      WHERE l.employee_id = NEW.employee_id AND l.active AND l.state = 'approved' AND NEW.day BETWEEN l.date_from AND l.date_to;
      IF absent >= 1 THEN t_target := NULL;
      ELSIF absent > 0 THEN t_target := ceil(t_target / 2.0)::int;
      END IF;
    END IF;
    NEW.target := t_target;
    NEW.bonus_rate := coalesce(t_rate, u_rate, 0);
    IF t_target IS NULL THEN
      NEW.bonus_amount := 0;
    ELSE
      NEW.bonus_amount := round(greatest(0, NEW.quantity - t_target) * NEW.bonus_rate, 2);
    END IF;
  END IF;
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state <> 'approved') AND NEW.approved_at IS NULL THEN
    NEW.approved_at := now();
  END IF;
  IF NEW.state = 'entered' THEN NEW.approved_by := NULL; NEW.approved_at := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Genehmigte (oder zurückgenommene) Abwesenheit: eingetragene, noch nicht freigegebene Tage neu bewerten
CREATE OR REPLACE FUNCTION work_output_leave_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND (OLD.state = 'approved' OR OLD.active) THEN
    UPDATE work_outputs SET quantity = quantity WHERE employee_id = OLD.employee_id AND state = 'entered' AND day BETWEEN OLD.date_from AND OLD.date_to;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE work_outputs SET quantity = quantity WHERE employee_id = NEW.employee_id AND state = 'entered' AND day BETWEEN NEW.date_from AND NEW.date_to;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_output_leave_refresh AFTER INSERT OR UPDATE OF state, active, date_from, date_to, day_part OR DELETE ON leaves FOR EACH ROW EXECUTE FUNCTION work_output_leave_refresh();
