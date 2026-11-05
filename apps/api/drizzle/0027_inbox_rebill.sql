CREATE TABLE "inbox_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"message_id" varchar(500),
	"mail_from" varchar(320),
	"mail_to" varchar(1000),
	"subject" varchar(500),
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"size" integer NOT NULL,
	"state" varchar(20) DEFAULT 'new' NOT NULL,
	"note" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "inbox_messages_message_id_unique" UNIQUE("message_id")
);
--> statement-breakpoint
ALTER TABLE "vendor_bills" ALTER COLUMN "partner_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bills" ALTER COLUMN "vendor_ref" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bills" ALTER COLUMN "invoice_date" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "invoice_inbox" varchar(200);--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "rebill_markup" numeric(6, 2) DEFAULT '10' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "vendor_bill_line_id" integer;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD COLUMN "rebill" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD COLUMN "rebill_markup" numeric(6, 2);--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD COLUMN "rebill_invoice_id" integer;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "source" varchar(20) DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "document_net" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "document_total" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "intake_notes" text;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "document_text" text;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "document_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD COLUMN "inbox_message_id" integer;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbox_messages_state_idx" ON "inbox_messages" USING btree ("state");--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_vendor_bill_line_id_vendor_bill_lines_id_fk" FOREIGN KEY ("vendor_bill_line_id") REFERENCES "public"."vendor_bill_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_rebill_invoice_id_invoices_id_fk" FOREIGN KEY ("rebill_invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_inbox_message_id_inbox_messages_id_fk" FOREIGN KEY ("inbox_message_id") REFERENCES "public"."inbox_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vendor_bill_lines_rebill_idx" ON "vendor_bill_lines" USING btree ("project_id") WHERE rebill AND rebill_invoice_id IS NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_invoice_inbox_unique" UNIQUE("invoice_inbox");