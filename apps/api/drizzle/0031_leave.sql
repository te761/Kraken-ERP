CREATE TABLE "leave_adjustments" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"year" integer NOT NULL,
	"days" numeric(5, 1) NOT NULL,
	"reason" varchar(200) NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "leave_types" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(60) NOT NULL,
	"kind" varchar(20) DEFAULT 'other' NOT NULL,
	"effect" varchar(10) DEFAULT 'credit' NOT NULL,
	"deducts_vacation" boolean DEFAULT false NOT NULL,
	"needs_approval" boolean DEFAULT true NOT NULL,
	"self_service" boolean DEFAULT false NOT NULL,
	"certificate_after_days" integer,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "leaves" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(120),
	"employee_id" integer NOT NULL,
	"type_id" integer NOT NULL,
	"date_from" date NOT NULL,
	"date_to" date NOT NULL,
	"day_part" varchar(4) DEFAULT 'full' NOT NULL,
	"days" numeric(5, 1) DEFAULT '0' NOT NULL,
	"state" varchar(12) DEFAULT 'requested' NOT NULL,
	"approver_id" integer,
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"reject_reason" varchar(500),
	"certificate_required" boolean DEFAULT false NOT NULL,
	"certificate_received" boolean DEFAULT false NOT NULL,
	"note" varchar(500),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "attendance_days" ADD COLUMN "leave_name" varchar(80);--> statement-breakpoint
ALTER TABLE "attendance_days" ADD COLUMN "leave_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "vacation_days" numeric(4, 1) DEFAULT '30' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "vacation_carry_until" varchar(5) DEFAULT '03-31' NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "vacation_days" numeric(4, 1);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "leave_approver_id" integer;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "vacation_days_left" numeric(5, 1) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_adjustments" ADD CONSTRAINT "leave_adjustments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_adjustments" ADD CONSTRAINT "leave_adjustments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leaves" ADD CONSTRAINT "leaves_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leaves" ADD CONSTRAINT "leaves_type_id_leave_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."leave_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leaves" ADD CONSTRAINT "leaves_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leaves" ADD CONSTRAINT "leaves_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leaves" ADD CONSTRAINT "leaves_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leaves_employee_idx" ON "leaves" USING btree ("employee_id","date_from");--> statement-breakpoint
CREATE INDEX "leaves_state_idx" ON "leaves" USING btree ("state");--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_leave_approver_id_users_id_fk" FOREIGN KEY ("leave_approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;