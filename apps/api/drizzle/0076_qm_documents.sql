CREATE TABLE "qm_chapters" (
	"id" serial PRIMARY KEY NOT NULL,
	"standard" varchar(30) NOT NULL,
	"code" varchar(20) NOT NULL,
	"title" varchar(200) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "qm_doc_types" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"prefix" varchar(10) NOT NULL,
	"review_months" integer DEFAULT 24 NOT NULL,
	"four_eyes" boolean DEFAULT true NOT NULL,
	"read_confirm" boolean DEFAULT true NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "qm_doc_types_prefix_unique" UNIQUE("prefix")
);
--> statement-breakpoint
CREATE TABLE "qm_doc_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"document_id" integer NOT NULL,
	"revision" integer NOT NULL,
	"state" varchar(10) DEFAULT 'draft' NOT NULL,
	"content_kind" varchar(4) DEFAULT 'text' NOT NULL,
	"content" text,
	"change_reason" text,
	"reviewer_id" integer,
	"approver_id" integer,
	"file_id" integer,
	"pdf_id" integer,
	"submitted_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" integer,
	"approved_at" timestamp with time zone,
	"approved_by" integer,
	"valid_from" date,
	"content_hash" varchar(64),
	"last_comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "qm_document_chapters" (
	"document_id" integer NOT NULL,
	"chapter_id" integer NOT NULL,
	CONSTRAINT "qm_document_chapters_document_id_chapter_id_pk" PRIMARY KEY("document_id","chapter_id")
);
--> statement-breakpoint
CREATE TABLE "qm_document_departments" (
	"document_id" integer NOT NULL,
	"department_id" integer NOT NULL,
	CONSTRAINT "qm_document_departments_document_id_department_id_pk" PRIMARY KEY("document_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "qm_document_roles" (
	"document_id" integer NOT NULL,
	"role_id" integer NOT NULL,
	CONSTRAINT "qm_document_roles_document_id_role_id_pk" PRIMARY KEY("document_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "qm_documents" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(30),
	"title" varchar(300) NOT NULL,
	"type_id" integer NOT NULL,
	"state" varchar(10) DEFAULT 'draft' NOT NULL,
	"owner_id" integer,
	"department_id" integer,
	"purpose" text,
	"current_version_id" integer,
	"valid_since" date,
	"review_months" integer,
	"next_review" date,
	"review_reminded" boolean DEFAULT false NOT NULL,
	"read_confirm" boolean,
	"read_all" boolean DEFAULT false NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"custom" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "qm_documents_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "qm_read_receipts" (
	"id" serial PRIMARY KEY NOT NULL,
	"version_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_on" date,
	"confirmed_at" timestamp with time zone,
	"reminded" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_chapters" ADD CONSTRAINT "qm_document_chapters_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_chapters" ADD CONSTRAINT "qm_document_chapters_chapter_id_qm_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "public"."qm_chapters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_departments" ADD CONSTRAINT "qm_document_departments_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_departments" ADD CONSTRAINT "qm_document_departments_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_roles" ADD CONSTRAINT "qm_document_roles_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_document_roles" ADD CONSTRAINT "qm_document_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_documents" ADD CONSTRAINT "qm_documents_type_id_qm_doc_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."qm_doc_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_documents" ADD CONSTRAINT "qm_documents_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_documents" ADD CONSTRAINT "qm_documents_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_documents" ADD CONSTRAINT "qm_documents_current_version_id_qm_doc_versions_id_fk" FOREIGN KEY ("current_version_id") REFERENCES "public"."qm_doc_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_documents" ADD CONSTRAINT "qm_documents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_read_receipts" ADD CONSTRAINT "qm_read_receipts_version_id_qm_doc_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."qm_doc_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_read_receipts" ADD CONSTRAINT "qm_read_receipts_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_read_receipts" ADD CONSTRAINT "qm_read_receipts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "qm_chapters_uq" ON "qm_chapters" USING btree ("standard","code");--> statement-breakpoint
CREATE UNIQUE INDEX "qm_doc_versions_uq" ON "qm_doc_versions" USING btree ("document_id","revision");--> statement-breakpoint
CREATE INDEX "qm_documents_type_idx" ON "qm_documents" USING btree ("type_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qm_read_receipts_uq" ON "qm_read_receipts" USING btree ("version_id","user_id");--> statement-breakpoint
CREATE INDEX "qm_read_receipts_user_idx" ON "qm_read_receipts" USING btree ("user_id");