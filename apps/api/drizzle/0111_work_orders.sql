CREATE TABLE "work_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(300),
	"project_id" integer NOT NULL,
	"unit_type_id" integer NOT NULL,
	"reference" varchar(80),
	"street" varchar(200),
	"zip" varchar(12),
	"city" varchar(120),
	"info" text,
	"units" integer DEFAULT 1 NOT NULL,
	"state" varchar(10) DEFAULT 'open' NOT NULL,
	"employee_id" integer,
	"planned_day" date,
	"done_day" date,
	"done_at" timestamp with time zone,
	"not_done_reason" varchar(300),
	"not_done_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_unit_type_id_work_unit_types_id_fk" FOREIGN KEY ("unit_type_id") REFERENCES "public"."work_unit_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_orders_project_idx" ON "work_orders" USING btree ("project_id","unit_type_id","state");--> statement-breakpoint
CREATE INDEX "work_orders_employee_idx" ON "work_orders" USING btree ("employee_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "work_orders_ref_uq" ON "work_orders" USING btree ("project_id","reference") WHERE "work_orders"."reference" IS NOT NULL AND "work_orders"."active";