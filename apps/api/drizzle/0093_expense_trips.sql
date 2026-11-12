CREATE TABLE "expense_trips" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"name" varchar(160) NOT NULL,
	"destination" varchar(100),
	"start_day" date NOT NULL,
	"end_day" date NOT NULL,
	"project_id" integer,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "expense_rates" ALTER COLUMN "kind" SET DATA TYPE varchar(12);--> statement-breakpoint
ALTER TABLE "expenses" ALTER COLUMN "kind" SET DATA TYPE varchar(12);--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "trip_id" integer;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "paid_by" varchar(10) DEFAULT 'employee' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_trips" ADD CONSTRAINT "expense_trips_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_trips" ADD CONSTRAINT "expense_trips_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_trips" ADD CONSTRAINT "expense_trips_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_trips_employee_idx" ON "expense_trips" USING btree ("employee_id","start_day");--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_trip_id_expense_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."expense_trips"("id") ON DELETE no action ON UPDATE no action;