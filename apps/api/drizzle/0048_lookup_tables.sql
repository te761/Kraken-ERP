CREATE TABLE "device_kinds" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sum_power" boolean DEFAULT false NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "tax_notes" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"rate" varchar(5) DEFAULT '0' NOT NULL,
	"invoice_note" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "kind_id" integer;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "tax_note_id" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "device_kind_id" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "tax_note_id" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "installed_power" numeric(12, 3) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD COLUMN "tax_note_id" integer;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_kind_id_device_kinds_id_fk" FOREIGN KEY ("kind_id") REFERENCES "public"."device_kinds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_tax_note_id_tax_notes_id_fk" FOREIGN KEY ("tax_note_id") REFERENCES "public"."tax_notes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_device_kind_id_device_kinds_id_fk" FOREIGN KEY ("device_kind_id") REFERENCES "public"."device_kinds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_tax_note_id_tax_notes_id_fk" FOREIGN KEY ("tax_note_id") REFERENCES "public"."tax_notes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_tax_note_id_tax_notes_id_fk" FOREIGN KEY ("tax_note_id") REFERENCES "public"."tax_notes"("id") ON DELETE no action ON UPDATE no action;