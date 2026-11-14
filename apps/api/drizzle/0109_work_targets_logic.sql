ALTER TABLE work_unit_types ADD CONSTRAINT work_unit_types_rate_ck CHECK (bonus_rate >= 0 AND bonus_rate <= 10000);
--> statement-breakpoint
ALTER TABLE work_quotas ADD CONSTRAINT work_quotas_ck CHECK (quantity > 0 AND quantity <= 1000000 AND date_to >= date_from);
--> statement-breakpoint
ALTER TABLE work_targets ADD CONSTRAINT work_targets_ck CHECK (per_day > 0 AND per_day <= 100000 AND (valid_to IS NULL OR valid_to >= valid_from) AND (bonus_rate IS NULL OR (bonus_rate >= 0 AND bonus_rate <= 10000)));
--> statement-breakpoint
ALTER TABLE work_outputs ADD CONSTRAINT work_outputs_ck CHECK (quantity >= 0 AND quantity <= 100000 AND state IN ('entered', 'approved'));
--> statement-breakpoint

-- Kontingent: erledigte Menge aus den Tagesleistungen im Zeitraum
CREATE OR REPLACE FUNCTION work_quota_refresh(p_project int, p_type int) RETURNS void LANGUAGE sql AS $$
  UPDATE work_quotas q SET done = coalesce((
    SELECT sum(o.quantity) FROM work_outputs o
    WHERE o.project_id = q.project_id AND o.unit_type_id = q.unit_type_id AND o.active AND o.day BETWEEN q.date_from AND q.date_to), 0)
  WHERE q.project_id = p_project AND q.unit_type_id = p_type AND q.done IS DISTINCT FROM coalesce((
    SELECT sum(o.quantity) FROM work_outputs o
    WHERE o.project_id = q.project_id AND o.unit_type_id = q.unit_type_id AND o.active AND o.day BETWEEN q.date_from AND q.date_to), 0)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_quota_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pname text;
  tname text;
  pcompany int;
BEGIN
  SELECT name, company_id INTO pname, pcompany FROM projects WHERE id = NEW.project_id;
  SELECT name INTO tname FROM work_unit_types WHERE id = NEW.unit_type_id;
  IF NEW.company_id IS NULL THEN NEW.company_id := pcompany; END IF;
  NEW.name := pname || ' – ' || tname;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_quota_guard BEFORE INSERT OR UPDATE ON work_quotas FOR EACH ROW EXECUTE FUNCTION work_quota_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_quota_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM work_quota_refresh(NEW.project_id, NEW.unit_type_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_quota_after AFTER INSERT OR UPDATE OF project_id, unit_type_id, date_from, date_to ON work_quotas FOR EACH ROW WHEN (pg_trigger_depth() < 1) EXECUTE FUNCTION work_quota_after();
--> statement-breakpoint

-- Tagesvorgabe: Name, keine Überschneidung für dieselbe Kombination
CREATE OR REPLACE FUNCTION work_target_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ename text;
  pname text;
  tname text;
  other record;
BEGIN
  SELECT full_name INTO ename FROM employees WHERE id = NEW.employee_id;
  SELECT name INTO pname FROM projects WHERE id = NEW.project_id;
  SELECT name INTO tname FROM work_unit_types WHERE id = NEW.unit_type_id;
  IF NEW.company_id IS NULL THEN NEW.company_id := (SELECT company_id FROM projects WHERE id = NEW.project_id); END IF;
  NEW.name := ename || ' – ' || tname || ' – ' || pname;
  IF NEW.active THEN
    SELECT valid_from, valid_to INTO other FROM work_targets t
    WHERE t.employee_id = NEW.employee_id AND t.project_id = NEW.project_id AND t.unit_type_id = NEW.unit_type_id AND t.active
      AND t.id IS DISTINCT FROM NEW.id
      AND t.valid_from <= coalesce(NEW.valid_to, 'infinity'::date) AND NEW.valid_from <= coalesce(t.valid_to, 'infinity'::date)
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Für diesen Mitarbeiter gibt es im selben Zeitraum schon eine Vorgabe – bitte die bisherige beenden' USING ERRCODE = 'KR409', HINT = 'validFrom';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_target_guard BEFORE INSERT OR UPDATE ON work_targets FOR EACH ROW EXECUTE FUNCTION work_target_guard();
--> statement-breakpoint

-- Tagesleistung: Vorgabe und Bonus werden beim Erfassen (und bei der Freigabe) festgehalten
CREATE OR REPLACE FUNCTION work_output_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ename text;
  tname text;
  t_target int;
  t_rate numeric;
  u_rate numeric;
  recalc boolean := true;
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
CREATE TRIGGER work_output_guard BEFORE INSERT OR UPDATE ON work_outputs FOR EACH ROW EXECUTE FUNCTION work_output_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_output_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'approved' OR OLD.exported_in IS NOT NULL THEN
    RAISE EXCEPTION 'Freigegebene Leistung bleibt – erst die Freigabe zurücknehmen' USING ERRCODE = 'KR409';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_output_no_delete BEFORE DELETE ON work_outputs FOR EACH ROW EXECUTE FUNCTION work_output_no_delete();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_output_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM work_quota_refresh(OLD.project_id, OLD.unit_type_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM work_quota_refresh(NEW.project_id, NEW.unit_type_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_output_after AFTER INSERT OR UPDATE OR DELETE ON work_outputs FOR EACH ROW WHEN (pg_trigger_depth() < 1) EXECUTE FUNCTION work_output_after();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON work_outputs FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('work_output');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON work_quotas FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('work_quota');
--> statement-breakpoint

-- Rechte: Disposition plant und gibt frei, Monteure tragen ihre Leistung selbst ein, Personal sieht und gibt frei
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['performance.self'])  ORDER BY 1) WHERE 'fleet.self' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'work_unit_type.read', 'work_unit_type.create', 'work_unit_type.write', 'work_unit_type.delete',
  'work_quota.read', 'work_quota.create', 'work_quota.write', 'work_quota.delete',
  'work_target.read', 'work_target.create', 'work_target.write', 'work_target.delete',
  'work_output.read', 'work_output.create', 'work_output.write', 'work_output.delete', 'performance.approve']) ORDER BY 1)
WHERE name IN ('Disposition', 'Personal');
