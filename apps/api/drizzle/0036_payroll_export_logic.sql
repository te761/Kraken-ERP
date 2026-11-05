/* DATEV-LODAS-Export: Prüfregeln für die Einstellungen und Rechte. Die Datei selbst baut src/attendance/lodas.ts. */

ALTER TABLE companies ADD CONSTRAINT companies_lodas_ck CHECK (
  lodas_hours_mode IN ('sum', 'daily') AND (lodas_hours_wage_type IS NULL OR lodas_hours_wage_type ~ '^[0-9]{1,4}$'));
--> statement-breakpoint
ALTER TABLE employees ADD CONSTRAINT employees_wage_type_ck CHECK (wage_type IN ('hourly', 'salary'));
--> statement-breakpoint
ALTER TABLE leave_types ADD CONSTRAINT leave_types_lodas_ck CHECK (
  (lodas_absence_key IS NULL OR lodas_absence_key ~ '^[A-Za-z0-9]{1,4}$') AND (lodas_wage_type IS NULL OR lodas_wage_type ~ '^[0-9]{1,4}$'));
--> statement-breakpoint
ALTER TABLE payroll_exports ADD CONSTRAINT payroll_exports_ck CHECK (extract(day FROM month) = 1 AND hours_mode IN ('sum', 'daily'));
--> statement-breakpoint
-- Nachweis: erzeugte Exporte bleiben unverändert
CREATE OR REPLACE FUNCTION payroll_export_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Lohnexporte sind ein Nachweis und lassen sich nicht ändern oder löschen' USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER payroll_export_locked BEFORE UPDATE OR DELETE ON payroll_exports FOR EACH ROW EXECUTE FUNCTION payroll_export_locked();
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['payroll_export.read', 'payroll_export.create']) ORDER BY 1)
WHERE name = 'Personal';
--> statement-breakpoint
-- auch die Datei am Lohnexport bleibt unverändert
CREATE OR REPLACE FUNCTION payroll_export_file_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Die Datei eines Lohnexports ist ein Nachweis und bleibt erhalten' USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER payroll_export_file_locked BEFORE UPDATE OR DELETE ON attachments
  FOR EACH ROW WHEN (OLD.model = 'payroll_export') EXECUTE FUNCTION payroll_export_file_locked();
