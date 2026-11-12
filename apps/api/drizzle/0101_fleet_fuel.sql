CREATE TABLE "vehicle_cards" (
	"id" serial PRIMARY KEY NOT NULL,
	"vehicle_id" integer NOT NULL,
	"kind" varchar(10) DEFAULT 'fuel' NOT NULL,
	"provider" varchar(60) NOT NULL,
	"number" varchar(60) NOT NULL,
	"valid_until" date,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "vehicle_contract_types" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"notice_days" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "vehicle_contract_types_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "vehicle_contracts" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200) NOT NULL,
	"vehicle_id" integer NOT NULL,
	"type_id" integer NOT NULL,
	"partner_id" integer,
	"number" varchar(60),
	"start_date" date,
	"end_date" date,
	"notice_days" integer,
	"auto_renew" boolean DEFAULT false NOT NULL,
	"cost" numeric(12, 2),
	"cost_period" varchar(10) DEFAULT 'month' NOT NULL,
	"yearly_cost" numeric(12, 2),
	"km_per_year" integer,
	"start_km" integer,
	"notes" text,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "vehicle_fuelings" (
	"id" serial PRIMARY KEY NOT NULL,
	"vehicle_id" integer NOT NULL,
	"card_id" integer,
	"employee_id" integer,
	"day" date DEFAULT current_date NOT NULL,
	"fuel" varchar(10),
	"liters" numeric(8, 2) NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"km" integer,
	"full_tank" boolean DEFAULT true NOT NULL,
	"station" varchar(120),
	"source" varchar(10) DEFAULT 'manual' NOT NULL,
	"external_ref" varchar(80),
	"consumption" numeric(6, 2),
	"cost_per_km" numeric(8, 3),
	"warning" varchar(200),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "vehicle_odometer" (
	"id" serial PRIMARY KEY NOT NULL,
	"vehicle_id" integer NOT NULL,
	"day" date DEFAULT current_date NOT NULL,
	"km" integer NOT NULL,
	"source" varchar(10) DEFAULT 'manual' NOT NULL,
	"employee_id" integer,
	"fueling_id" integer,
	"warning" varchar(200),
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "vehicle_reminders" (
	"kind" varchar(10) NOT NULL,
	"target_id" integer NOT NULL,
	"sent_on" date NOT NULL,
	CONSTRAINT "vehicle_reminders_kind_target_id_pk" PRIMARY KEY("kind","target_id")
);
--> statement-breakpoint
CREATE TABLE "vehicle_service_plans" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200) NOT NULL,
	"vehicle_id" integer NOT NULL,
	"maintenance_type" varchar(20) DEFAULT 'inspection' NOT NULL,
	"interval_km" integer,
	"interval_days" integer,
	"last_km" integer,
	"last_day" date,
	"next_km" integer,
	"next_day" date,
	"warn_km" integer DEFAULT 1500 NOT NULL,
	"warn_days" integer DEFAULT 30 NOT NULL,
	"state" varchar(10) DEFAULT 'ok' NOT NULL,
	"company_id" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "driver_id" integer;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "fuel_type" varchar(10);--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "odometer" integer;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "odometer_day" date;--> statement-breakpoint
ALTER TABLE "vehicle_cards" ADD CONSTRAINT "vehicle_cards_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_cards" ADD CONSTRAINT "vehicle_cards_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_contracts" ADD CONSTRAINT "vehicle_contracts_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_contracts" ADD CONSTRAINT "vehicle_contracts_type_id_vehicle_contract_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."vehicle_contract_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_contracts" ADD CONSTRAINT "vehicle_contracts_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_contracts" ADD CONSTRAINT "vehicle_contracts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_fuelings" ADD CONSTRAINT "vehicle_fuelings_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_fuelings" ADD CONSTRAINT "vehicle_fuelings_card_id_vehicle_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."vehicle_cards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_fuelings" ADD CONSTRAINT "vehicle_fuelings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_fuelings" ADD CONSTRAINT "vehicle_fuelings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_odometer" ADD CONSTRAINT "vehicle_odometer_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_odometer" ADD CONSTRAINT "vehicle_odometer_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_odometer" ADD CONSTRAINT "vehicle_odometer_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_service_plans" ADD CONSTRAINT "vehicle_service_plans_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_service_plans" ADD CONSTRAINT "vehicle_service_plans_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_cards_number_uq" ON "vehicle_cards" USING btree ("provider","number");--> statement-breakpoint
CREATE INDEX "vehicle_cards_vehicle_idx" ON "vehicle_cards" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "vehicle_contracts_vehicle_idx" ON "vehicle_contracts" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "vehicle_contracts_end_idx" ON "vehicle_contracts" USING btree ("end_date");--> statement-breakpoint
CREATE INDEX "vehicle_fuelings_vehicle_idx" ON "vehicle_fuelings" USING btree ("vehicle_id","day");--> statement-breakpoint
CREATE INDEX "vehicle_fuelings_ref_idx" ON "vehicle_fuelings" USING btree ("external_ref");--> statement-breakpoint
CREATE INDEX "vehicle_odometer_vehicle_idx" ON "vehicle_odometer" USING btree ("vehicle_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_odometer_fueling_uq" ON "vehicle_odometer" USING btree ("fueling_id");--> statement-breakpoint
CREATE INDEX "vehicle_service_plans_vehicle_idx" ON "vehicle_service_plans" USING btree ("vehicle_id");--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_driver_id_employees_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;