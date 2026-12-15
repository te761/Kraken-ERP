/* Nachkalkulation je Projekt (GET /api/projects/costing, src/projects/costing.ts):
   Kostensatz je Stunde am Mitarbeiter, Vorgabe am Unternehmen, Recht „project.costing“ für die Rolle Faktura
   und ein Index, über den die Kosten aus Eingangsrechnungen je Projekt gelesen werden. */
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "hourly_cost" numeric(10, 2);
--> statement-breakpoint
ALTER TABLE "employees" DROP CONSTRAINT IF EXISTS "employees_hourly_cost_check";
--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_hourly_cost_check" CHECK (hourly_cost IS NULL OR hourly_cost >= 0);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "default_hourly_cost" numeric(10, 2);
--> statement-breakpoint
ALTER TABLE "companies" DROP CONSTRAINT IF EXISTS "companies_default_hourly_cost_check";
--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_default_hourly_cost_check" CHECK (default_hourly_cost IS NULL OR default_hourly_cost >= 0);
--> statement-breakpoint
/* Bisher nur ein Teilindex für noch nicht weiterberechnete Positionen – die Nachkalkulation liest alle eines Projekts */
CREATE INDEX IF NOT EXISTS "vendor_bill_lines_project_idx" ON "vendor_bill_lines" ("project_id") WHERE project_id IS NOT NULL;
--> statement-breakpoint
/* Bestehende Installationen: die Rolle Faktura sieht Rechnungen und Eingangsrechnungen schon, jetzt auch das Ergebnis je Projekt
   (neue Installationen bekommen das Recht aus src/db/seed.ts) */
UPDATE roles SET permissions = permissions || ARRAY['project.costing']
WHERE name = 'Faktura' AND NOT permissions @> ARRAY['project.costing'];
