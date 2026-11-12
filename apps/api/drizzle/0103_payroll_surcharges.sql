CREATE TABLE "overtime_payouts" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"employee_id" integer NOT NULL,
	"month" date NOT NULL,
	"hours" numeric(6, 2) NOT NULL,
	"state" varchar(10) DEFAULT 'requested' NOT NULL,
	"note" varchar(300),
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"exported_in" integer,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "payroll_surcharges" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"weekdays" varchar(7) DEFAULT '1234567' NOT NULL,
	"holiday_mode" varchar(7) DEFAULT 'any' NOT NULL,
	"month_day" varchar(5),
	"time_from" varchar(5) DEFAULT '00:00' NOT NULL,
	"time_to" varchar(5) DEFAULT '24:00' NOT NULL,
	"percent" numeric(5, 1),
	"wage_type" varchar(10),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_overtime_wage_type" varchar(10);--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_cost_centers" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "lodas_default_cost_center" varchar(20);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "surcharge_eligible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_exports" ADD COLUMN "surcharge_hours" numeric(10, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_exports" ADD COLUMN "payout_hours" numeric(10, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "overtime_payouts" ADD CONSTRAINT "overtime_payouts_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_payouts" ADD CONSTRAINT "overtime_payouts_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_payouts" ADD CONSTRAINT "overtime_payouts_exported_in_payroll_exports_id_fk" FOREIGN KEY ("exported_in") REFERENCES "public"."payroll_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overtime_payouts" ADD CONSTRAINT "overtime_payouts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_surcharges" ADD CONSTRAINT "payroll_surcharges_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "overtime_payouts_employee_idx" ON "overtime_payouts" USING btree ("employee_id","month");