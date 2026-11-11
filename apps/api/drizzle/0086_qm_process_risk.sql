CREATE TABLE "qm_assessments" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(30),
	"kind" varchar(10) DEFAULT 'hazard' NOT NULL,
	"title" varchar(300) NOT NULL,
	"scope" text,
	"department_id" integer,
	"process_id" integer,
	"responsible_id" integer,
	"participants" text,
	"state" varchar(10) DEFAULT 'draft' NOT NULL,
	"assessed_on" date,
	"review_months" integer DEFAULT 12 NOT NULL,
	"next_review" date,
	"review_reminded" boolean DEFAULT false NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"custom" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "qm_assessments_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "qm_hazards" (
	"id" serial PRIMARY KEY NOT NULL,
	"assessment_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"factor" varchar(30) NOT NULL,
	"description" text NOT NULL,
	"affected" varchar(200),
	"probability" varchar(1) NOT NULL,
	"severity" varchar(1) NOT NULL,
	"risk" integer GENERATED ALWAYS AS (probability::int * severity::int) STORED,
	"residual_probability" varchar(1),
	"residual_severity" varchar(1),
	"residual_risk" integer GENERATED ALWAYS AS (residual_probability::int * residual_severity::int) STORED,
	"opportunity" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "qm_measures" (
	"id" serial PRIMARY KEY NOT NULL,
	"hazard_id" integer NOT NULL,
	"stop" varchar(1) NOT NULL,
	"description" text NOT NULL,
	"responsible_id" integer,
	"due_on" date,
	"state" varchar(12) DEFAULT 'open' NOT NULL,
	"done_on" date,
	"check_on" date,
	"checked_on" date,
	"check_note" text,
	"document_id" integer,
	"course_id" integer,
	"reminded" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "qm_process_courses" (
	"process_id" integer NOT NULL,
	"course_id" integer NOT NULL,
	CONSTRAINT "qm_process_courses_process_id_course_id_pk" PRIMARY KEY("process_id","course_id")
);
--> statement-breakpoint
CREATE TABLE "qm_process_documents" (
	"process_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	CONSTRAINT "qm_process_documents_process_id_document_id_pk" PRIMARY KEY("process_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "qm_processes" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200) NOT NULL,
	"kind" varchar(12) DEFAULT 'core' NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"parent_id" integer,
	"owner_id" integer,
	"department_id" integer,
	"purpose" text,
	"description" text,
	"inputs" text,
	"outputs" text,
	"kpis" text,
	"flow_ref" varchar(300),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"custom" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "qm_assessments" ADD CONSTRAINT "qm_assessments_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_assessments" ADD CONSTRAINT "qm_assessments_process_id_qm_processes_id_fk" FOREIGN KEY ("process_id") REFERENCES "public"."qm_processes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_assessments" ADD CONSTRAINT "qm_assessments_responsible_id_users_id_fk" FOREIGN KEY ("responsible_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_assessments" ADD CONSTRAINT "qm_assessments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_hazards" ADD CONSTRAINT "qm_hazards_assessment_id_qm_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."qm_assessments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_measures" ADD CONSTRAINT "qm_measures_hazard_id_qm_hazards_id_fk" FOREIGN KEY ("hazard_id") REFERENCES "public"."qm_hazards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_measures" ADD CONSTRAINT "qm_measures_responsible_id_users_id_fk" FOREIGN KEY ("responsible_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_measures" ADD CONSTRAINT "qm_measures_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_measures" ADD CONSTRAINT "qm_measures_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_process_courses" ADD CONSTRAINT "qm_process_courses_process_id_qm_processes_id_fk" FOREIGN KEY ("process_id") REFERENCES "public"."qm_processes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_process_courses" ADD CONSTRAINT "qm_process_courses_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_process_documents" ADD CONSTRAINT "qm_process_documents_process_id_qm_processes_id_fk" FOREIGN KEY ("process_id") REFERENCES "public"."qm_processes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_process_documents" ADD CONSTRAINT "qm_process_documents_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_parent_id_qm_processes_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."qm_processes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "qm_hazards_assessment_idx" ON "qm_hazards" USING btree ("assessment_id");--> statement-breakpoint
CREATE INDEX "qm_measures_hazard_idx" ON "qm_measures" USING btree ("hazard_id");