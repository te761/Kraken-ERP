CREATE TABLE "bank_statement_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"statement_id" integer NOT NULL,
	"booking_date" date NOT NULL,
	"value_date" date,
	"amount" numeric(14, 2) NOT NULL,
	"currency" varchar(3) DEFAULT 'EUR' NOT NULL,
	"counterparty_name" varchar(200),
	"counterparty_iban" varchar(34),
	"remittance" text,
	"end_to_end_id" varchar(100),
	"bank_ref" varchar(100),
	"dedupe_key" varchar(64) NOT NULL,
	"state" varchar(20) DEFAULT 'open' NOT NULL,
	"matched_amount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"partner_id" integer,
	"suggestions" jsonb,
	"note" varchar(300),
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "bank_statements" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"format" varchar(20) NOT NULL,
	"iban" varchar(34) NOT NULL,
	"statement_ref" varchar(100) NOT NULL,
	"date_from" date,
	"date_to" date,
	"opening_balance" numeric(14, 2),
	"closing_balance" numeric(14, 2),
	"line_count" integer DEFAULT 0 NOT NULL,
	"open_count" integer DEFAULT 0 NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "invoice_payments" (
	"id" serial PRIMARY KEY NOT NULL,
	"invoice_id" integer NOT NULL,
	"date" date NOT NULL,
	"amount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"writeoff" numeric(14, 2) DEFAULT '0' NOT NULL,
	"writeoff_reason" varchar(20),
	"bank_line_id" integer,
	"note" varchar(300),
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "mail_outbox" (
	"id" serial PRIMARY KEY NOT NULL,
	"recipients" varchar(500) NOT NULL,
	"reply_to" varchar(200),
	"subject" varchar(300) NOT NULL,
	"body" text NOT NULL,
	"attachment_ids" integer[] DEFAULT '{}'::int[] NOT NULL,
	"model" varchar(60),
	"record_id" integer,
	"purpose" varchar(30),
	"state" varchar(20) DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" varchar(500),
	"sent_at" timestamp with time zone,
	"message_id" varchar(300),
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "measurement_sheets" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"file_name" varchar(200) NOT NULL,
	"batch" varchar(40),
	"page_in_batch" integer,
	"sha256" varchar(64) NOT NULL,
	"state" varchar(20) DEFAULT 'processing' NOT NULL,
	"ocr_text" text,
	"confidence" integer,
	"recognized" jsonb,
	"voucher_number" varchar(50),
	"task_id" integer,
	"project_id" integer,
	"order_id" integer,
	"partner_id" integer,
	"measurement_id" integer,
	"match_note" varchar(300),
	"note" text,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "invoice_mail_text" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "dunning_mail_text" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "skonto_days" integer;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "skonto_percent" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "skonto_until" date;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "skonto_amount" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "amount_paid" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "amount_residual" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "sent_to" varchar(300);--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD COLUMN "sheet_id" integer;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "invoice_email" varchar(300);--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "skonto_days" integer;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "skonto_percent" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "bank_line_id" integer;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_statement_id_bank_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."bank_statements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_bank_line_id_bank_statement_lines_id_fk" FOREIGN KEY ("bank_line_id") REFERENCES "public"."bank_statement_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_outbox" ADD CONSTRAINT "mail_outbox_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_order_id_sale_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."sale_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_measurement_id_measurements_id_fk" FOREIGN KEY ("measurement_id") REFERENCES "public"."measurements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_sheets" ADD CONSTRAINT "measurement_sheets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statement_lines_uq" ON "bank_statement_lines" USING btree ("company_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "bank_statement_lines_statement_idx" ON "bank_statement_lines" USING btree ("statement_id");--> statement-breakpoint
CREATE INDEX "bank_statement_lines_state_idx" ON "bank_statement_lines" USING btree ("company_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_statements_uq" ON "bank_statements" USING btree ("company_id","iban","statement_ref");--> statement-breakpoint
CREATE INDEX "invoice_payments_invoice_idx" ON "invoice_payments" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "invoice_payments_bank_idx" ON "invoice_payments" USING btree ("bank_line_id");--> statement-breakpoint
CREATE INDEX "mail_outbox_due_idx" ON "mail_outbox" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "mail_outbox_record_idx" ON "mail_outbox" USING btree ("model","record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "measurement_sheets_number_uq" ON "measurement_sheets" USING btree ("company_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "measurement_sheets_sha_uq" ON "measurement_sheets" USING btree ("company_id","sha256");--> statement-breakpoint
CREATE INDEX "measurement_sheets_state_idx" ON "measurement_sheets" USING btree ("company_id","state");--> statement-breakpoint
CREATE INDEX "measurement_sheets_task_idx" ON "measurement_sheets" USING btree ("task_id");--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_sheet_id_measurement_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."measurement_sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_bank_line_id_bank_statement_lines_id_fk" FOREIGN KEY ("bank_line_id") REFERENCES "public"."bank_statement_lines"("id") ON DELETE no action ON UPDATE no action;