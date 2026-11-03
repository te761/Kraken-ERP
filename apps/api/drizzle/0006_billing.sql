CREATE TABLE "invoice_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"invoice_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"product_id" integer,
	"description" varchar(500) NOT NULL,
	"quantity" numeric(12, 2) DEFAULT '0' NOT NULL,
	"uom_id" integer,
	"unit_price" numeric(14, 2) DEFAULT '0' NOT NULL,
	"discount" numeric(5, 2) DEFAULT '0' NOT NULL,
	"tax_rate" varchar(5) DEFAULT '19' NOT NULL,
	"subtotal" numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price * (1 - discount / 100), 2)) STORED,
	"order_line_id" integer,
	"measurement_id" integer,
	"task_id" integer,
	"voucher_number" varchar(50),
	"is_down_payment" boolean DEFAULT false NOT NULL,
	"deducts_invoice_id" integer,
	"locked" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(30),
	"display_name" varchar(40) GENERATED ALWAYS AS (coalesce(number, 'Entwurf #' || id)) STORED,
	"kind" varchar(20) DEFAULT 'invoice' NOT NULL,
	"invoice_type" varchar(20) DEFAULT 'standard' NOT NULL,
	"partner_id" integer NOT NULL,
	"order_id" integer,
	"project_id" integer,
	"invoice_date" date,
	"service_start" date,
	"service_end" date,
	"payment_term_days" integer,
	"due_date" date,
	"customer_ref" varchar(100),
	"frame_order_ref" varchar(100),
	"reverse_charge" boolean DEFAULT false NOT NULL,
	"intro_text" text,
	"footer_text" text,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"amount_untaxed" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_tax" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_total" numeric(14, 2) DEFAULT '0' NOT NULL,
	"reversal_of_id" integer,
	"posted_at" timestamp with time zone,
	"paid_at" date,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "measurement_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"measurement_id" integer NOT NULL,
	"order_line_id" integer,
	"product_id" integer,
	"description" varchar(500) NOT NULL,
	"quantity" numeric(12, 2) DEFAULT '0' NOT NULL,
	"uom_id" integer,
	"unit_price" numeric(14, 2) DEFAULT '0' NOT NULL,
	"subtotal" numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price, 2)) STORED,
	"task_id" integer,
	"voucher_number" varchar(50),
	"work_report_line_id" integer,
	"include" boolean DEFAULT true NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "measurements" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"order_id" integer NOT NULL,
	"project_id" integer,
	"partner_id" integer,
	"period_start" date,
	"period_end" date,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"reviewed_by" integer,
	"reviewed_at" timestamp with time zone,
	"reject_reason" varchar(500),
	"invoice_id" integer,
	"amount_untaxed" numeric(14, 2) DEFAULT '0' NOT NULL,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "sale_order_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"order_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"product_id" integer,
	"description" varchar(500) NOT NULL,
	"quantity" numeric(12, 2) DEFAULT '0' NOT NULL,
	"uom_id" integer,
	"unit_price" numeric(14, 2) DEFAULT '0' NOT NULL,
	"discount" numeric(5, 2) DEFAULT '0' NOT NULL,
	"tax_rate" varchar(5) DEFAULT '19' NOT NULL,
	"subtotal" numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price * (1 - discount / 100), 2)) STORED,
	"qty_measured" numeric(12, 2) DEFAULT '0' NOT NULL,
	"qty_invoiced" numeric(12, 2) DEFAULT '0' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "sale_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200),
	"partner_id" integer NOT NULL,
	"project_id" integer,
	"date" date DEFAULT current_date NOT NULL,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"billing_method" varchar(20) DEFAULT 'measured' NOT NULL,
	"customer_ref" varchar(100),
	"frame_order_ref" varchar(100),
	"payment_term_days" integer,
	"handling_fee_percent" numeric(5, 2),
	"amount_untaxed" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_invoiced" numeric(14, 2) DEFAULT '0' NOT NULL,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "invoice_note" text;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "reverse_charge" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "buyer_reference" varchar(100);--> statement-breakpoint
ALTER TABLE "work_report_lines" ADD COLUMN "locked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_uom_id_uoms_id_fk" FOREIGN KEY ("uom_id") REFERENCES "public"."uoms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_order_line_id_sale_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."sale_order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_measurement_id_measurements_id_fk" FOREIGN KEY ("measurement_id") REFERENCES "public"."measurements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_deducts_invoice_id_invoices_id_fk" FOREIGN KEY ("deducts_invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_order_id_sale_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."sale_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_reversal_of_id_invoices_id_fk" FOREIGN KEY ("reversal_of_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_measurement_id_measurements_id_fk" FOREIGN KEY ("measurement_id") REFERENCES "public"."measurements"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_order_line_id_sale_order_lines_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."sale_order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_uom_id_uoms_id_fk" FOREIGN KEY ("uom_id") REFERENCES "public"."uoms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_work_report_line_id_work_report_lines_id_fk" FOREIGN KEY ("work_report_line_id") REFERENCES "public"."work_report_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_order_id_sale_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."sale_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_order_id_sale_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."sale_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_uom_id_uoms_id_fk" FOREIGN KEY ("uom_id") REFERENCES "public"."uoms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_orders" ADD CONSTRAINT "sale_orders_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_orders" ADD CONSTRAINT "sale_orders_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_orders" ADD CONSTRAINT "sale_orders_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_lines_invoice_idx" ON "invoice_lines" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_number_uq" ON "invoices" USING btree ("company_id","number");--> statement-breakpoint
CREATE INDEX "invoices_partner_idx" ON "invoices" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "invoices_order_idx" ON "invoices" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "measurement_lines_measurement_idx" ON "measurement_lines" USING btree ("measurement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "measurement_lines_wrl_uq" ON "measurement_lines" USING btree ("work_report_line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "measurements_number_uq" ON "measurements" USING btree ("number");--> statement-breakpoint
CREATE INDEX "measurements_order_idx" ON "measurements" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "sale_order_lines_order_idx" ON "sale_order_lines" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sale_orders_number_uq" ON "sale_orders" USING btree ("number");--> statement-breakpoint
CREATE INDEX "sale_orders_partner_idx" ON "sale_orders" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "sale_orders_project_idx" ON "sale_orders" USING btree ("project_id");