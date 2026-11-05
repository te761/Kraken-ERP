CREATE TABLE "vendor_bill_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"bill_id" integer NOT NULL,
	"product_id" integer,
	"description" varchar(500) NOT NULL,
	"quantity" numeric(14, 3) DEFAULT '1' NOT NULL,
	"unit_price" numeric(14, 4) DEFAULT '0' NOT NULL,
	"tax_rate" varchar(5) DEFAULT '19' NOT NULL,
	"subtotal" numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price, 2)) STORED,
	"account" varchar(10),
	"purchase_line_id" integer,
	"project_id" integer,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "vendor_bills" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"partner_id" integer NOT NULL,
	"purchase_order_id" integer,
	"vendor_ref" varchar(100) NOT NULL,
	"invoice_date" date NOT NULL,
	"due_date" date,
	"received_date" date DEFAULT current_date NOT NULL,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"reverse_charge" boolean DEFAULT false NOT NULL,
	"amount_untaxed" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_tax" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_total" numeric(14, 2) DEFAULT '0' NOT NULL,
	"match_state" varchar(20) DEFAULT 'none' NOT NULL,
	"match_notes" text,
	"deviation_note" varchar(500),
	"approved_by" integer,
	"approved_at" timestamp with time zone,
	"paid_at" date,
	"project_id" integer,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "vendor_bills_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "product_categories" ADD COLUMN "expense_account" varchar(10);--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD COLUMN "qty_billed" numeric(14, 3) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "bill_state" varchar(10) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_bill_id_vendor_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."vendor_bills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_purchase_line_id_purchase_order_lines_id_fk" FOREIGN KEY ("purchase_line_id") REFERENCES "public"."purchase_order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vendor_bill_lines_bill_idx" ON "vendor_bill_lines" USING btree ("bill_id");--> statement-breakpoint
CREATE INDEX "vendor_bill_lines_po_line_idx" ON "vendor_bill_lines" USING btree ("purchase_line_id");--> statement-breakpoint
CREATE INDEX "vendor_bills_partner_idx" ON "vendor_bills" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "vendor_bills_order_idx" ON "vendor_bills" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "vendor_bills_state_idx" ON "vendor_bills" USING btree ("state");