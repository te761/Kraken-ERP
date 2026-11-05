CREATE TABLE "attendance_days" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"day" date NOT NULL,
	"first_in" timestamp with time zone,
	"last_out" timestamp with time zone,
	"worked_minutes" integer DEFAULT 0 NOT NULL,
	"break_minutes" integer DEFAULT 0 NOT NULL,
	"deducted_minutes" integer DEFAULT 0 NOT NULL,
	"net_minutes" integer DEFAULT 0 NOT NULL,
	"target_minutes" integer DEFAULT 0 NOT NULL,
	"balance_minutes" integer DEFAULT 0 NOT NULL,
	"holiday" varchar(60),
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"reviewed" boolean DEFAULT false NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "attendances" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"check_in" timestamp with time zone NOT NULL,
	"check_out" timestamp with time zone,
	"source" varchar(20) DEFAULT 'manual' NOT NULL,
	"check_out_source" varchar(20),
	"device" varchar(100),
	"minutes" integer,
	"auto_closed" boolean DEFAULT false NOT NULL,
	"note" varchar(500),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "holiday_state" varchar(2) DEFAULT 'NW' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "attendance_early_hour" integer DEFAULT 7 NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "attendance_auto_close_hours" integer DEFAULT 12 NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "badge" varchar(64);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "weekly_hours" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "work_days" varchar(7) DEFAULT '12345' NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "overtime_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_days_uq" ON "attendance_days" USING btree ("employee_id","day");--> statement-breakpoint
CREATE INDEX "attendance_days_day_idx" ON "attendance_days" USING btree ("day");--> statement-breakpoint
CREATE INDEX "attendances_employee_idx" ON "attendances" USING btree ("employee_id","check_in");--> statement-breakpoint
CREATE UNIQUE INDEX "employees_badge_uq" ON "employees" USING btree ("badge");