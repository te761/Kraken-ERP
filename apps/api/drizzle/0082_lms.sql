CREATE TABLE "employee_function_links" (
	"employee_id" integer NOT NULL,
	"function_id" integer NOT NULL,
	CONSTRAINT "employee_function_links_employee_id_function_id_pk" PRIMARY KEY("employee_id","function_id")
);
--> statement-breakpoint
CREATE TABLE "employee_functions" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "employee_functions_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "lms_assignments" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"course_id" integer NOT NULL,
	"requirement_id" integer,
	"due_on" date NOT NULL,
	"state" varchar(10) DEFAULT 'open' NOT NULL,
	"completion_id" integer,
	"reminded" boolean DEFAULT false NOT NULL,
	"overdue_notified" boolean DEFAULT false NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_attempts" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"course_id" integer NOT NULL,
	"assignment_id" integer,
	"state" varchar(10) DEFAULT 'running' NOT NULL,
	"lessons_done" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"answers" jsonb,
	"score" integer,
	"cmi" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "lms_completions" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"course_id" integer NOT NULL,
	"completed_on" date NOT NULL,
	"valid_until" date,
	"method" varchar(10) NOT NULL,
	"score" integer,
	"session_id" integer,
	"attempt_id" integer,
	"verified" boolean DEFAULT true NOT NULL,
	"note" text,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_courses" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" varchar(200) NOT NULL,
	"kind" varchar(10) DEFAULT 'online' NOT NULL,
	"topic" varchar(60),
	"description" text,
	"duration_minutes" integer,
	"pass_percent" integer DEFAULT 80 NOT NULL,
	"validity_months" integer,
	"document_id" integer,
	"owner_id" integer,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_lessons" (
	"id" serial PRIMARY KEY NOT NULL,
	"course_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"title" varchar(200) NOT NULL,
	"kind" varchar(10) DEFAULT 'text' NOT NULL,
	"content" text,
	"document_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_questions" (
	"id" serial PRIMARY KEY NOT NULL,
	"lesson_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"question" text NOT NULL,
	"answers_text" text NOT NULL,
	"explanation" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_requirement_departments" (
	"requirement_id" integer NOT NULL,
	"department_id" integer NOT NULL,
	CONSTRAINT "lms_requirement_departments_requirement_id_department_id_pk" PRIMARY KEY("requirement_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "lms_requirement_employees" (
	"requirement_id" integer NOT NULL,
	"employee_id" integer NOT NULL,
	CONSTRAINT "lms_requirement_employees_requirement_id_employee_id_pk" PRIMARY KEY("requirement_id","employee_id")
);
--> statement-breakpoint
CREATE TABLE "lms_requirement_functions" (
	"requirement_id" integer NOT NULL,
	"function_id" integer NOT NULL,
	CONSTRAINT "lms_requirement_functions_requirement_id_function_id_pk" PRIMARY KEY("requirement_id","function_id")
);
--> statement-breakpoint
CREATE TABLE "lms_requirements" (
	"id" serial PRIMARY KEY NOT NULL,
	"course_id" integer NOT NULL,
	"applies_to" varchar(12) DEFAULT 'all' NOT NULL,
	"interval_months" integer,
	"first_due_days" integer DEFAULT 30 NOT NULL,
	"remind_days" integer DEFAULT 14 NOT NULL,
	"note" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_session_participants" (
	"id" serial PRIMARY KEY NOT NULL,
	"session_id" integer NOT NULL,
	"employee_id" integer NOT NULL,
	"attended" boolean DEFAULT false NOT NULL,
	"signed_at" timestamp with time zone,
	"signature_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "lms_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"course_id" integer NOT NULL,
	"name" varchar(200),
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"location" varchar(200),
	"trainer" varchar(200),
	"content" text,
	"state" varchar(10) DEFAULT 'planned' NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "employee_function_links" ADD CONSTRAINT "employee_function_links_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_function_links" ADD CONSTRAINT "employee_function_links_function_id_employee_functions_id_fk" FOREIGN KEY ("function_id") REFERENCES "public"."employee_functions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_assignments" ADD CONSTRAINT "lms_assignments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_assignments" ADD CONSTRAINT "lms_assignments_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_assignments" ADD CONSTRAINT "lms_assignments_requirement_id_lms_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."lms_requirements"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_assignments" ADD CONSTRAINT "lms_assignments_completion_id_lms_completions_id_fk" FOREIGN KEY ("completion_id") REFERENCES "public"."lms_completions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_assignments" ADD CONSTRAINT "lms_assignments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD CONSTRAINT "lms_attempts_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD CONSTRAINT "lms_attempts_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD CONSTRAINT "lms_attempts_assignment_id_lms_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."lms_assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_completions" ADD CONSTRAINT "lms_completions_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_completions" ADD CONSTRAINT "lms_completions_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_completions" ADD CONSTRAINT "lms_completions_session_id_lms_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."lms_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_completions" ADD CONSTRAINT "lms_completions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_courses" ADD CONSTRAINT "lms_courses_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_courses" ADD CONSTRAINT "lms_courses_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_courses" ADD CONSTRAINT "lms_courses_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_lessons" ADD CONSTRAINT "lms_lessons_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_lessons" ADD CONSTRAINT "lms_lessons_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_questions" ADD CONSTRAINT "lms_questions_lesson_id_lms_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lms_lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_departments" ADD CONSTRAINT "lms_requirement_departments_requirement_id_lms_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."lms_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_departments" ADD CONSTRAINT "lms_requirement_departments_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_employees" ADD CONSTRAINT "lms_requirement_employees_requirement_id_lms_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."lms_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_employees" ADD CONSTRAINT "lms_requirement_employees_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_functions" ADD CONSTRAINT "lms_requirement_functions_requirement_id_lms_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."lms_requirements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirement_functions" ADD CONSTRAINT "lms_requirement_functions_function_id_employee_functions_id_fk" FOREIGN KEY ("function_id") REFERENCES "public"."employee_functions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirements" ADD CONSTRAINT "lms_requirements_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_requirements" ADD CONSTRAINT "lms_requirements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_session_participants" ADD CONSTRAINT "lms_session_participants_session_id_lms_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."lms_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_session_participants" ADD CONSTRAINT "lms_session_participants_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_sessions" ADD CONSTRAINT "lms_sessions_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_sessions" ADD CONSTRAINT "lms_sessions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lms_assignments_emp_idx" ON "lms_assignments" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "lms_completions_emp_idx" ON "lms_completions" USING btree ("employee_id","course_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lms_session_participants_uq" ON "lms_session_participants" USING btree ("session_id","employee_id");