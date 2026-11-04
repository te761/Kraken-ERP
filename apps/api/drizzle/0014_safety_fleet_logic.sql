-- Fuhrpark (Wartung, Unfälle) und Arbeitssicherheit (Begehungen, Feststellungen, Personenschäden, Vorsorge):
-- Regeln, Zähler und Folgetermine in der Datenbank.

ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_state_ck" CHECK ("state" IN ('planned', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_type_ck" CHECK ("maintenance_type" IN ('inspection', 'hu', 'uvv', 'tires', 'oil', 'tacho', 'other'));
--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_interval_ck" CHECK ("interval_days" IS NULL OR "interval_days" BETWEEN 1 AND 3650);
--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_done_ck" CHECK ("state" <> 'done' OR "done_date" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_state_ck" CHECK ("state" IN ('reported', 'insurance', 'repair', 'closed'));
--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_value_ck" CHECK ("damage_value" IS NULL OR "damage_value" >= 0);
--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_priority_ck" CHECK ("priority" IN ('0', '1'));
--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_type_ck" CHECK ("incident_type" IN ('work', 'commute', 'business_trip', 'near_miss', 'first_aid'));
--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_days_ck" CHECK ("days_off" IS NULL OR "days_off" >= 0);
--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_priority_ck" CHECK ("priority" IN ('0', '1'));
--> statement-breakpoint
ALTER TABLE "health_checks" ADD CONSTRAINT "health_checks_kind_ck" CHECK ("kind" IN ('mandatory', 'offer', 'request'));
--> statement-breakpoint
ALTER TABLE "health_checks" ADD CONSTRAINT "health_checks_accepted_ck" CHECK ("accepted_on" IS NULL OR "accepted");
--> statement-breakpoint
ALTER TABLE "health_checks" ADD CONSTRAINT "health_checks_dates_ck" CHECK ("next_due" IS NULL OR "done_on" IS NULL OR "next_due" > "done_on");
--> statement-breakpoint

-- Unternehmen folgt dem Fahrzeug bzw. dem Mitarbeiter
CREATE OR REPLACE FUNCTION kraken_company_from_vehicle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.company_id IS NULL OR TG_OP = 'INSERT' OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id THEN
    SELECT coalesce(company_id, NEW.company_id) INTO NEW.company_id FROM vehicles WHERE id = NEW.vehicle_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_accident_company BEFORE INSERT OR UPDATE OF vehicle_id ON vehicle_accidents FOR EACH ROW EXECUTE FUNCTION kraken_company_from_vehicle();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_company_from_employee() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.employee_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id) THEN
    SELECT coalesce(company_id, NEW.company_id) INTO NEW.company_id FROM employees WHERE id = NEW.employee_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER health_check_company BEFORE INSERT OR UPDATE OF employee_id ON health_checks FOR EACH ROW EXECUTE FUNCTION kraken_company_from_employee();
--> statement-breakpoint

-- Wartung: erledigt = Datum setzen und (bei Intervall) den Folgetermin anlegen – ersetzt die Odoo-Automatisierung
-- „Nächsten Wartungstermin automatisch erzeugen“. Überfällig ist ein geplanter Termin mit Datum in der Vergangenheit;
-- das wird beim Lesen gefiltert, ein Cron wie in Odoo („Wartung überfällig markieren“) ist nicht nötig.
CREATE OR REPLACE FUNCTION vehicle_maintenance_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  next_id integer;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id THEN
    SELECT coalesce(company_id, NEW.company_id) INTO NEW.company_id FROM vehicles WHERE id = NEW.vehicle_id;
  END IF;
  IF NEW.state = 'done' AND NEW.done_date IS NULL THEN
    NEW.done_date := current_date;
  END IF;
  IF NEW.state <> 'done' AND (TG_OP = 'INSERT' OR OLD.state = 'done') THEN
    NEW.done_date := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state = 'done' AND OLD.state <> 'done' AND NEW.interval_days IS NOT NULL AND NEW.next_id IS NULL THEN
    INSERT INTO vehicle_maintenances (name, vehicle_id, maintenance_type, planned_date, interval_days, partner_id, user_id, company_id, created_by, updated_by)
    VALUES (NEW.name, NEW.vehicle_id, NEW.maintenance_type, NEW.done_date + NEW.interval_days, NEW.interval_days, NEW.partner_id, NEW.user_id, NEW.company_id, NEW.updated_by, NEW.updated_by)
    RETURNING id INTO next_id;
    INSERT INTO vehicle_maintenance_tags (maintenance_id, tag_id) SELECT next_id, tag_id FROM vehicle_maintenance_tags WHERE maintenance_id = NEW.id;
    NEW.next_id := next_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_maintenance_logic BEFORE INSERT OR UPDATE ON vehicle_maintenances FOR EACH ROW EXECUTE FUNCTION vehicle_maintenance_logic();
--> statement-breakpoint

-- Feststellungen: Unternehmen aus der Begehung, erste Phase als Vorgabe, Abschluss nur mit umgesetzter Maßnahme
CREATE OR REPLACE FUNCTION finding_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  is_closed boolean;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id THEN
    SELECT company_id INTO NEW.company_id FROM inspections WHERE id = NEW.inspection_id;
  END IF;
  IF NEW.stage_id IS NULL THEN
    SELECT id INTO NEW.stage_id FROM finding_stages WHERE active ORDER BY sequence, id LIMIT 1;
  END IF;
  SELECT closed INTO is_closed FROM finding_stages WHERE id = NEW.stage_id;
  IF coalesce(is_closed, false) THEN
    IF NEW.rating IN ('defect', 'danger') AND nullif(btrim(NEW.implemented_measures), '') IS NULL THEN
      RAISE EXCEPTION 'Bitte zuerst die umgesetzten Maßnahmen eintragen' USING ERRCODE = 'KR400', HINT = 'implementedMeasures';
    END IF;
    IF NEW.rating = 'danger' AND NEW.effectiveness_checked_at IS NULL THEN
      RAISE EXCEPTION 'Bei einem gefährlichen Mangel muss die Wirksamkeit kontrolliert sein' USING ERRCODE = 'KR400', HINT = 'effectivenessCheckedAt';
    END IF;
    NEW.closed_at := coalesce(NEW.closed_at, current_date);
  ELSE
    NEW.closed_at := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER finding_logic BEFORE INSERT OR UPDATE ON findings FOR EACH ROW EXECUTE FUNCTION finding_logic();
--> statement-breakpoint

-- Zähler an der Begehung
CREATE OR REPLACE FUNCTION inspection_refresh_counts(p_inspection integer) RETURNS void LANGUAGE sql AS $$
  UPDATE inspections i
  SET finding_count = c.total, open_findings = c.open
  FROM (
    SELECT count(*) FILTER (WHERE active)::int AS total, count(*) FILTER (WHERE active AND closed_at IS NULL)::int AS open
    FROM findings WHERE inspection_id = p_inspection
  ) c
  WHERE i.id = p_inspection AND (i.finding_count, i.open_findings) IS DISTINCT FROM (c.total, c.open);
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION finding_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM inspection_refresh_counts(OLD.inspection_id); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id OR NEW.closed_at IS DISTINCT FROM OLD.closed_at OR NEW.active IS DISTINCT FROM OLD.active) THEN
    PERFORM inspection_refresh_counts(NEW.inspection_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER finding_counts AFTER INSERT OR UPDATE OR DELETE ON findings FOR EACH ROW EXECUTE FUNCTION finding_counts();
--> statement-breakpoint

-- Wird eine Phase nachträglich (nicht) abschließend, ziehen die Feststellungen mit
CREATE OR REPLACE FUNCTION finding_stage_closed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE findings SET closed_at = CASE WHEN NEW.closed THEN coalesce(closed_at, current_date) END WHERE stage_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER finding_stage_closed AFTER UPDATE OF closed ON finding_stages FOR EACH ROW WHEN (OLD.closed IS DISTINCT FROM NEW.closed) EXECUTE FUNCTION finding_stage_closed();
--> statement-breakpoint

-- Personenschäden: Unternehmen und Abteilung aus dem Mitarbeiter, erste Phase als Vorgabe
CREATE OR REPLACE FUNCTION injury_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.employee_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id) THEN
    SELECT coalesce(e.company_id, NEW.company_id), coalesce(NEW.department_id, e.department_id)
      INTO NEW.company_id, NEW.department_id FROM employees e WHERE e.id = NEW.employee_id;
  END IF;
  IF NEW.stage_id IS NULL THEN
    SELECT id INTO NEW.stage_id FROM injury_stages WHERE active ORDER BY sequence, id LIMIT 1;
  END IF;
  IF NEW.occurred_at > now() + interval '1 hour' THEN
    RAISE EXCEPTION 'Der Unfallzeitpunkt liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'occurredAt';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER injury_defaults BEFORE INSERT OR UPDATE ON injuries FOR EACH ROW EXECUTE FUNCTION injury_defaults();
--> statement-breakpoint

-- Bestehende Standardrollen um die neuen Bereiche ergänzen (einmalig; spätere Änderungen in der Oberfläche bleiben)
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'vehicle_maintenance.read', 'vehicle_maintenance.create', 'vehicle_maintenance.write',
  'vehicle_accident.read', 'vehicle_accident.create', 'vehicle_accident.write',
  'inspection.read', 'inspection.create', 'inspection.write',
  'finding.read', 'finding.create', 'finding.write',
  'maintenance_tag.read', 'maintenance_tag.create', 'finding_stage.read']) ORDER BY 1)
WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['vehicle_accident.read', 'vehicle_accident.create', 'vehicle_accident.write']) ORDER BY 1)
WHERE name = 'Monteur';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['vehicle_maintenance.read', 'maintenance_tag.read', 'inspection.read', 'finding.read', 'finding_stage.read']) ORDER BY 1)
WHERE name = 'Nur Lesen';
