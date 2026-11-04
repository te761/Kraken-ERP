CREATE TABLE "stock_inventories" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200),
	"location_id" integer NOT NULL,
	"date" date DEFAULT current_date NOT NULL,
	"state" varchar(20) DEFAULT 'draft' NOT NULL,
	"done_at" timestamp with time zone,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "stock_inventories_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "stock_inventory_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"inventory_id" integer NOT NULL,
	"location_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"expected_qty" numeric(14, 3) DEFAULT '0' NOT NULL,
	"counted_qty" numeric(14, 3),
	"difference" numeric(14, 3) GENERATED ALWAYS AS (counted_qty - expected_qty) STORED,
	"counted_at" timestamp with time zone,
	"counted_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "stock_locations" ADD COLUMN "complete_name" varchar(400);--> statement-breakpoint
ALTER TABLE "stock_locations" ADD COLUMN "barcode" varchar(60);--> statement-breakpoint
ALTER TABLE "stock_quants" ADD COLUMN "warehouse_id" integer;--> statement-breakpoint
ALTER TABLE "stock_inventories" ADD CONSTRAINT "stock_inventories_location_id_stock_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."stock_locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_inventories" ADD CONSTRAINT "stock_inventories_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_inventory_lines" ADD CONSTRAINT "stock_inventory_lines_inventory_id_stock_inventories_id_fk" FOREIGN KEY ("inventory_id") REFERENCES "public"."stock_inventories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_inventory_lines" ADD CONSTRAINT "stock_inventory_lines_location_id_stock_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."stock_locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_inventory_lines" ADD CONSTRAINT "stock_inventory_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_inventory_lines" ADD CONSTRAINT "stock_inventory_lines_counted_by_users_id_fk" FOREIGN KEY ("counted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_inventory_lines_uq" ON "stock_inventory_lines" USING btree ("inventory_id","location_id","product_id");--> statement-breakpoint
ALTER TABLE "stock_quants" ADD CONSTRAINT "stock_quants_warehouse_id_stock_locations_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."stock_locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_locations" ADD CONSTRAINT "stock_locations_barcode_unique" UNIQUE("barcode");