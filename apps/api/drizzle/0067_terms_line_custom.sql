CREATE TABLE "terms" (
	"id" serial PRIMARY KEY NOT NULL,
	"model" varchar(60) NOT NULL,
	"field" varchar(60),
	"label" varchar(120) NOT NULL,
	"label_plural" varchar(120),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "terms_model_field_uq" UNIQUE NULLS NOT DISTINCT("model","field")
);
--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "custom" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD COLUMN "custom" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD COLUMN "custom" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD COLUMN "custom" jsonb DEFAULT '{}'::jsonb NOT NULL;