CREATE TABLE "work_outputs" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"employee_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"unit_type_id" integer NOT NULL,
	"day" date NOT NULL,
	"quantity" integer NOT NULL,
	"target" integer,
	"bonus_rate" numeric(10, 2) DEFAULT '0' NOT NULL,
	"bonus_amount" numeric(10, 2) DEFAULT '0' NOT NULL,
	"state" varchar(10) DEFAULT 'entered' NOT NULL,
	"approved_by" integer,
	"approved_at" timestamp with time zone,
	"exported_in" integer,
	"note" varchar(300),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "work_quotas" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"project_id" integer NOT NULL,
	"unit_type_id" integer NOT NULL,
	"quantity" integer NOT NULL,
	"date_from" date NOT NULL,
	"date_to" date NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "work_targets" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"employee_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"unit_type_id" integer NOT NULL,
	"per_day" integer NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"bonus_rate" numeric(10, 2),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "work_unit_types" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"unit_label" varchar(20) DEFAULT 'Stück' NOT NULL,
	"bonus_rate" numeric(10, 2) DEFAULT '0' NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_bonus_wage_type" varchar(10);--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_unit_type_id_work_unit_types_id_fk" FOREIGN KEY ("unit_type_id") REFERENCES "public"."work_unit_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_exported_in_payroll_exports_id_fk" FOREIGN KEY ("exported_in") REFERENCES "public"."payroll_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_outputs" ADD CONSTRAINT "work_outputs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_quotas" ADD CONSTRAINT "work_quotas_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_quotas" ADD CONSTRAINT "work_quotas_unit_type_id_work_unit_types_id_fk" FOREIGN KEY ("unit_type_id") REFERENCES "public"."work_unit_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_quotas" ADD CONSTRAINT "work_quotas_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_targets" ADD CONSTRAINT "work_targets_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_targets" ADD CONSTRAINT "work_targets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_targets" ADD CONSTRAINT "work_targets_unit_type_id_work_unit_types_id_fk" FOREIGN KEY ("unit_type_id") REFERENCES "public"."work_unit_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_targets" ADD CONSTRAINT "work_targets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_unit_types" ADD CONSTRAINT "work_unit_types_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "work_outputs_uq" ON "work_outputs" USING btree ("employee_id","project_id","unit_type_id","day");--> statement-breakpoint
CREATE INDEX "work_outputs_day_idx" ON "work_outputs" USING btree ("day");--> statement-breakpoint
CREATE INDEX "work_quotas_project_idx" ON "work_quotas" USING btree ("project_id","unit_type_id");--> statement-breakpoint
CREATE INDEX "work_targets_employee_idx" ON "work_targets" USING btree ("employee_id","project_id","unit_type_id");