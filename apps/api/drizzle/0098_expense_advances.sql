CREATE TABLE "expense_advances" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"employee_id" integer NOT NULL,
	"trip_id" integer NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"reason" varchar(300),
	"state" varchar(12) DEFAULT 'requested' NOT NULL,
	"approver_id" integer,
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"reject_reason" varchar(500),
	"exported_in" integer,
	"settled_in" integer,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "expense_trips" ADD COLUMN "planned" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_trip_id_expense_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."expense_trips"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_exported_in_payroll_exports_id_fk" FOREIGN KEY ("exported_in") REFERENCES "public"."payroll_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_settled_in_payroll_exports_id_fk" FOREIGN KEY ("settled_in") REFERENCES "public"."payroll_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_advances" ADD CONSTRAINT "expense_advances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_advances_employee_idx" ON "expense_advances" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_advances_trip_uq" ON "expense_advances" USING btree ("trip_id") WHERE "expense_advances"."state" IN ('requested', 'approved') AND "expense_advances"."active";