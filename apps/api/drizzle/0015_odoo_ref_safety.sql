ALTER TABLE "body_parts" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "finding_stages" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "injury_stages" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "maintenance_tags" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "body_parts" ADD CONSTRAINT "body_parts_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
ALTER TABLE "finding_stages" ADD CONSTRAINT "finding_stages_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
ALTER TABLE "injury_stages" ADD CONSTRAINT "injury_stages_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
ALTER TABLE "maintenance_tags" ADD CONSTRAINT "maintenance_tags_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
-- Folgetermin nicht anlegen, wenn der Odoo-Import einen Termin als erledigt übernimmt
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
  IF TG_OP = 'UPDATE' AND NEW.state = 'done' AND OLD.state <> 'done' AND NEW.interval_days IS NOT NULL AND NEW.next_id IS NULL
     -- beim Odoo-Import nicht: dort legt Odoo den Folgetermin selbst an (Parallelbetrieb)
     AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.updated_by AND login = 'odoo-import@system.local') THEN
    INSERT INTO vehicle_maintenances (name, vehicle_id, maintenance_type, planned_date, interval_days, partner_id, user_id, company_id, created_by, updated_by)
    VALUES (NEW.name, NEW.vehicle_id, NEW.maintenance_type, NEW.done_date + NEW.interval_days, NEW.interval_days, NEW.partner_id, NEW.user_id, NEW.company_id, NEW.updated_by, NEW.updated_by)
    RETURNING id INTO next_id;
    INSERT INTO vehicle_maintenance_tags (maintenance_id, tag_id) SELECT next_id, tag_id FROM vehicle_maintenance_tags WHERE maintenance_id = NEW.id;
    NEW.next_id := next_id;
  END IF;
  RETURN NEW;
END $$;
