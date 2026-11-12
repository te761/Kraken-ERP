CREATE TABLE "expense_countries" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"meal_24h" numeric(8, 2) NOT NULL,
	"meal_8h" numeric(8, 2) NOT NULL,
	"lodging" numeric(8, 2) NOT NULL,
	"valid_from" date DEFAULT '2026-01-01' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "expense_trips" ADD COLUMN "country_id" integer;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "country_id" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "expense_countries_name_uq" ON "expense_countries" USING btree ("name","valid_from");--> statement-breakpoint
ALTER TABLE "expense_trips" ADD CONSTRAINT "expense_trips_country_id_expense_countries_id_fk" FOREIGN KEY ("country_id") REFERENCES "public"."expense_countries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_country_id_expense_countries_id_fk" FOREIGN KEY ("country_id") REFERENCES "public"."expense_countries"("id") ON DELETE no action ON UPDATE no action;