CREATE TABLE "debit_run_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" integer NOT NULL,
	"invoice_id" integer NOT NULL,
	"partner_id" integer NOT NULL,
	"amount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"mandate_ref" varchar(35) NOT NULL,
	"mandate_date" date NOT NULL,
	"iban" varchar(34) NOT NULL,
	"bic" varchar(11),
	"account_holder" varchar(70) NOT NULL,
	"remittance" varchar(140) NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "debit_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(30) NOT NULL,
	"state" varchar(10) DEFAULT 'draft' NOT NULL,
	"execution_date" date NOT NULL,
	"amount_total" numeric(14, 2) DEFAULT '0' NOT NULL,
	"line_count" integer DEFAULT 0 NOT NULL,
	"file_id" integer,
	"notes" text,
	"company_id" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "debit_runs_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "creditor_id" varchar(35);--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "payment_method" varchar(10) DEFAULT 'transfer' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "debit_run_id" integer;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "payment_method" varchar(10) DEFAULT 'transfer' NOT NULL;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "mandate_ref" varchar(35);--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "mandate_date" date;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "mandate_bank_id" integer;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD COLUMN "price_adjust_percent" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "service_contracts" ADD COLUMN "price_adjust_on" date;--> statement-breakpoint
ALTER TABLE "debit_run_lines" ADD CONSTRAINT "debit_run_lines_run_id_debit_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."debit_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_run_lines" ADD CONSTRAINT "debit_run_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_run_lines" ADD CONSTRAINT "debit_run_lines_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_run_lines" ADD CONSTRAINT "debit_run_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_runs" ADD CONSTRAINT "debit_runs_file_id_attachments_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."attachments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debit_runs" ADD CONSTRAINT "debit_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "debit_run_lines_uq" ON "debit_run_lines" USING btree ("run_id","invoice_id");--> statement-breakpoint
CREATE INDEX "debit_runs_state_idx" ON "debit_runs" USING btree ("state");--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_debit_run_id_debit_runs_id_fk" FOREIGN KEY ("debit_run_id") REFERENCES "public"."debit_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partners" ADD CONSTRAINT "partners_mandate_bank_id_partner_banks_id_fk" FOREIGN KEY ("mandate_bank_id") REFERENCES "public"."partner_banks"("id") ON DELETE no action ON UPDATE no action;