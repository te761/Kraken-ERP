CREATE TABLE "attachments" (
	"id" serial PRIMARY KEY NOT NULL,
	"model" varchar(50) NOT NULL,
	"record_id" integer NOT NULL,
	"name" varchar(255) NOT NULL,
	"mime_type" varchar(100) NOT NULL,
	"size" integer NOT NULL,
	"purpose" varchar(30),
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"model" varchar(50) NOT NULL,
	"record_id" integer NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer
);
--> statement-breakpoint
CREATE TABLE "work_report_crew" (
	"report_id" integer NOT NULL,
	"employee_id" integer NOT NULL,
	CONSTRAINT "work_report_crew_report_id_employee_id_pk" PRIMARY KEY("report_id","employee_id")
);
--> statement-breakpoint
CREATE TABLE "work_report_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"report_id" integer NOT NULL,
	"product_id" integer,
	"description" varchar(250),
	"quantity" numeric(12, 2) NOT NULL,
	"uom_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "work_reports" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"task_id" integer NOT NULL,
	"project_id" integer,
	"date" date NOT NULL,
	"work_start" varchar(5),
	"work_end" varchar(5),
	"break_minutes" integer,
	"weather" varchar(20),
	"temperature" integer,
	"activities" text,
	"obstacles" text,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"signed_by" varchar(120),
	"signed_at" timestamp with time zone,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "work_report_crew" ADD CONSTRAINT "work_report_crew_report_id_work_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."work_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_report_crew" ADD CONSTRAINT "work_report_crew_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_report_lines" ADD CONSTRAINT "work_report_lines_report_id_work_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."work_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_report_lines" ADD CONSTRAINT "work_report_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_report_lines" ADD CONSTRAINT "work_report_lines_uom_id_uoms_id_fk" FOREIGN KEY ("uom_id") REFERENCES "public"."uoms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_reports" ADD CONSTRAINT "work_reports_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_reports" ADD CONSTRAINT "work_reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_reports" ADD CONSTRAINT "work_reports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_record_idx" ON "attachments" USING btree ("model","record_id");--> statement-breakpoint
CREATE INDEX "messages_record_idx" ON "messages" USING btree ("model","record_id");--> statement-breakpoint
CREATE INDEX "work_report_lines_report_idx" ON "work_report_lines" USING btree ("report_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_reports_number_uq" ON "work_reports" USING btree ("number");--> statement-breakpoint
CREATE INDEX "work_reports_task_idx" ON "work_reports" USING btree ("task_id");