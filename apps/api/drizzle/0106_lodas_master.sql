CREATE TABLE "payroll_master_exports" (
	"id" serial PRIMARY KEY NOT NULL,
	"scope" varchar(3) DEFAULT 'new' NOT NULL,
	"file_name" varchar(120) NOT NULL,
	"employees" integer DEFAULT 0 NOT NULL,
	"warnings" text,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "lodas_sync_hash" varchar(32);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "lodas_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payroll_master_exports" ADD CONSTRAINT "payroll_master_exports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE payroll_master_exports ADD CONSTRAINT payroll_master_exports_scope_ck CHECK (scope IN ('new', 'all'));
--> statement-breakpoint
-- Prüfsumme der Felder, die an LODAS gehen: ändert sich eines, gilt der Mitarbeiter als „geändert seit Übergabe“
CREATE OR REPLACE FUNCTION lodas_master_hash(e employees) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT md5(concat_ws('|', e.personnel_number, e.last_name, e.first_name, e.birthday, e.private_street, e.private_house_number, e.private_zip, e.private_city, e.entry_date, e.exit_date, e.weekly_hours))
$$;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['payroll_master_export.read', 'payroll_master_export.create']) ORDER BY 1)
WHERE name = 'Personal';
