CREATE TABLE "service_contract_devices" (
	"contract_id" integer NOT NULL,
	"device_id" integer NOT NULL,
	CONSTRAINT "service_contract_devices_contract_id_device_id_pk" PRIMARY KEY("contract_id","device_id")
);
--> statement-breakpoint
CREATE TABLE "service_contract_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"contract_id" integer NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"product_id" integer,
	"description" varchar(500) NOT NULL,
	"quantity" numeric(12, 2) DEFAULT '0' NOT NULL,
	"uom_id" integer,
	"unit_price" numeric(14, 2) DEFAULT '0' NOT NULL,
	"tax_rate" varchar(5) DEFAULT '19' NOT NULL,
	"subtotal" numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price, 2)) STORED,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "service_contracts" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200) NOT NULL,
	"partner_id" integer NOT NULL,
	"business_area_id" integer,
	"project_id" integer,
	"user_id" integer,
	"state" varchar(10) DEFAULT 'draft' NOT NULL,
	"start_date" date NOT NULL,
	"min_term_months" integer DEFAULT 12 NOT NULL,
	"renew_months" integer DEFAULT 12 NOT NULL,
	"notice_days" integer DEFAULT 90 NOT NULL,
	"end_date" date,
	"notice_received_on" date,
	"end_reminded" boolean DEFAULT false NOT NULL,
	"billing_months" integer DEFAULT 12 NOT NULL,
	"billing_mode" varchar(10) DEFAULT 'advance' NOT NULL,
	"next_invoice_on" date,
	"amount_per_period" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_per_year" numeric(14, 2) DEFAULT '0' NOT NULL,
	"service_months" integer DEFAULT 12 NOT NULL,
	"next_service_on" date,
	"service_lead_days" integer DEFAULT 30 NOT NULL,
	"service_title" varchar(100) DEFAULT 'Wartung' NOT NULL,
	"service_hours" numeric(6, 2),
	"form_template_id" integer,
	"site_street" varchar(200),
	"site_zip" varchar(20),
	"site_city" varchar(100),
	"payment_term_days" integer,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"custom" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "service_contract_id" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "service_contract_id" integer;--> statement-breakpoint
ALTER TABLE "service_contract_devices" ADD CONSTRAINT "service_contract_devices_contract_id_service_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."service_contracts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contract_devices" ADD CONSTRAINT "service_contract_devices_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contract_lines" ADD CONSTRAINT "service_contract_lines_contract_id_service_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."service_contracts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contract_lines" ADD CONSTRAINT "service_contract_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contract_lines" ADD CONSTRAINT "service_contract_lines_uom_id_uoms_id_fk" FOREIGN KEY ("uom_id") REFERENCES "public"."uoms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_business_area_id_business_areas_id_fk" FOREIGN KEY ("business_area_id") REFERENCES "public"."business_areas"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_form_template_id_form_templates_id_fk" FOREIGN KEY ("form_template_id") REFERENCES "public"."form_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_contracts" ADD CONSTRAINT "service_contracts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "service_contracts_number_uq" ON "service_contracts" USING btree ("number");--> statement-breakpoint
CREATE INDEX "service_contracts_partner_idx" ON "service_contracts" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "service_contracts_next_invoice_idx" ON "service_contracts" USING btree ("next_invoice_on");--> statement-breakpoint
CREATE INDEX "service_contracts_next_service_idx" ON "service_contracts" USING btree ("next_service_on");--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_service_contract_id_service_contracts_id_fk" FOREIGN KEY ("service_contract_id") REFERENCES "public"."service_contracts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_service_contract_id_service_contracts_id_fk" FOREIGN KEY ("service_contract_id") REFERENCES "public"."service_contracts"("id") ON DELETE no action ON UPDATE no action;