/* Dashboards: Sichtbarkeit, je App höchstens eine Standard-Übersicht (je Unternehmen) */
ALTER TABLE dashboards ADD CONSTRAINT dashboards_visibility_ck CHECK (visibility IN ('private', 'roles', 'all'));
--> statement-breakpoint
ALTER TABLE dashboards ADD CONSTRAINT dashboards_time_range_ck CHECK (time_range IN ('7d', '30d', '90d', 'mtd', 'qtd', 'ytd', '12m', 'lastyear', 'all'));
--> statement-breakpoint
CREATE UNIQUE INDEX dashboards_app_default_uq ON dashboards (app, coalesce(company_id, 0)) WHERE app_default;
