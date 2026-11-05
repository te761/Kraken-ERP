CREATE TABLE "payroll_exports" (
	"id" serial PRIMARY KEY NOT NULL,
	"month" date NOT NULL,
	"hours_mode" varchar(5) NOT NULL,
	"file_name" varchar(120) NOT NULL,
	"employees" integer DEFAULT 0 NOT NULL,
	"lines" integer DEFAULT 0 NOT NULL,
	"hours" numeric(10, 2) DEFAULT '0' NOT NULL,
	"absence_days" numeric(8, 1) DEFAULT '0' NOT NULL,
	"warnings" text,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_hours_wage_type" varchar(10);--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_hours_mode" varchar(5) DEFAULT 'sum' NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "wage_type" varchar(10) DEFAULT 'hourly' NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_types" ADD COLUMN "lodas_absence_key" varchar(10);--> statement-breakpoint
ALTER TABLE "leave_types" ADD COLUMN "lodas_wage_type" varchar(10);--> statement-breakpoint
ALTER TABLE "payroll_exports" ADD CONSTRAINT "payroll_exports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payroll_exports_month_idx" ON "payroll_exports" USING btree ("company_id","month");