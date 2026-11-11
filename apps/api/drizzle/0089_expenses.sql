CREATE TABLE "expense_rates" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(100) NOT NULL,
	"kind" varchar(10) NOT NULL,
	"unit" varchar(4) DEFAULT 'day' NOT NULL,
	"amount" numeric(10, 4) DEFAULT '0' NOT NULL,
	"taxfree_amount" numeric(10, 4),
	"wage_type" varchar(4),
	"wage_type_taxable" varchar(4),
	"valid_from" date DEFAULT '2000-01-01' NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "expenses" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(160),
	"employee_id" integer NOT NULL,
	"kind" varchar(10) NOT NULL,
	"day" date NOT NULL,
	"project_id" integer,
	"description" varchar(300),
	"state" varchar(12) DEFAULT 'draft' NOT NULL,
	"approver_id" integer,
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"reject_reason" varchar(500),
	"trip" varchar(10),
	"time_from" varchar(5),
	"time_to" varchar(5),
	"hours" numeric(4, 1),
	"breakfast" boolean DEFAULT false NOT NULL,
	"lunch" boolean DEFAULT false NOT NULL,
	"dinner" boolean DEFAULT false NOT NULL,
	"rate_id" integer,
	"quantity" numeric(8, 2),
	"from_place" varchar(100),
	"to_place" varchar(100),
	"category" varchar(10),
	"merchant" varchar(100),
	"receipt_amount" numeric(10, 2),
	"amount" numeric(10, 2) DEFAULT '0' NOT NULL,
	"taxfree_amount" numeric(10, 2) DEFAULT '0' NOT NULL,
	"exported_in" integer,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "payroll_exports" ADD COLUMN "expense_lines" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_exports" ADD COLUMN "expense_amount" numeric(10, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_rates" ADD CONSTRAINT "expense_rates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_rate_id_expense_rates_id_fk" FOREIGN KEY ("rate_id") REFERENCES "public"."expense_rates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_exported_in_payroll_exports_id_fk" FOREIGN KEY ("exported_in") REFERENCES "public"."payroll_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_rates_code_idx" ON "expense_rates" USING btree ("code","valid_from");--> statement-breakpoint
CREATE INDEX "expenses_employee_idx" ON "expenses" USING btree ("employee_id","day");--> statement-breakpoint
CREATE INDEX "expenses_state_idx" ON "expenses" USING btree ("state");--> statement-breakpoint
CREATE UNIQUE INDEX "expenses_meal_day_uq" ON "expenses" USING btree ("employee_id","day") WHERE "expenses"."kind" = 'meal' AND "expenses"."state" IN ('draft', 'submitted', 'approved') AND "expenses"."active";