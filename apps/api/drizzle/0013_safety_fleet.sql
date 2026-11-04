CREATE TABLE "body_parts" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "body_parts_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "finding_stages" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"folded" boolean DEFAULT false NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" serial PRIMARY KEY NOT NULL,
	"inspection_id" integer NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text,
	"rating" varchar(20),
	"action_need" varchar(20),
	"recommended_measures" text,
	"implemented_measures" text,
	"deadline" date,
	"priority" varchar(1) DEFAULT '0' NOT NULL,
	"stage_id" integer,
	"user_id" integer,
	"effectiveness_checked_at" date,
	"closed_at" date,
	"sequence" integer DEFAULT 10 NOT NULL,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "findings_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
CREATE TABLE "health_checks" (
	"id" serial PRIMARY KEY NOT NULL,
	"employee_id" integer NOT NULL,
	"kind" varchar(20) DEFAULT 'offer' NOT NULL,
	"check_type" varchar(20) NOT NULL,
	"name" varchar(200),
	"offered_on" date,
	"accepted" boolean DEFAULT false NOT NULL,
	"accepted_on" date,
	"done_on" date,
	"next_due" date,
	"notes" text,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "health_checks_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
CREATE TABLE "injuries" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200) NOT NULL,
	"employee_id" integer,
	"department_id" integer,
	"project_id" integer,
	"incident_type" varchar(20) DEFAULT 'work' NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"location" text,
	"course" text,
	"cause" varchar(300),
	"injury_description" text,
	"first_aid" text,
	"first_aider" varchar(200),
	"dressing_material" text,
	"witnesses" varchar(300),
	"ppe_status" varchar(20),
	"ppe_worn" text,
	"first_notice_by" varchar(200),
	"reported_on" date DEFAULT current_date NOT NULL,
	"immediate_measures" varchar(500),
	"reasons" text,
	"improvements" text,
	"traffic_accident" boolean DEFAULT false NOT NULL,
	"violence" boolean DEFAULT false NOT NULL,
	"police_station" varchar(200),
	"police_file_number" varchar(100),
	"travel_start" text,
	"travel_destination" text,
	"transport" varchar(20),
	"route_deviation" boolean DEFAULT false NOT NULL,
	"deviation_reason" text,
	"days_off" integer,
	"bg_report_required" boolean GENERATED ALWAYS AS (coalesce(days_off, 0) > 3) STORED,
	"bg_reported_on" date,
	"priority" varchar(1) DEFAULT '0' NOT NULL,
	"stage_id" integer,
	"user_id" integer,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "injuries_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
CREATE TABLE "injury_body_parts" (
	"injury_id" integer NOT NULL,
	"body_part_id" integer NOT NULL,
	CONSTRAINT "injury_body_parts_injury_id_body_part_id_pk" PRIMARY KEY("injury_id","body_part_id")
);
--> statement-breakpoint
CREATE TABLE "injury_stages" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"sequence" integer DEFAULT 10 NOT NULL,
	"folded" boolean DEFAULT false NOT NULL,
	"closed" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "inspections" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200) NOT NULL,
	"date" date DEFAULT current_date NOT NULL,
	"area" varchar(20),
	"department_id" integer,
	"project_id" integer,
	"user_id" integer,
	"participants" text,
	"notes" text,
	"finding_count" integer DEFAULT 0 NOT NULL,
	"open_findings" integer DEFAULT 0 NOT NULL,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "inspections_number_unique" UNIQUE("number"),
	CONSTRAINT "inspections_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
CREATE TABLE "maintenance_tags" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"color" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "maintenance_tags_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "vehicle_accidents" (
	"id" serial PRIMARY KEY NOT NULL,
	"number" varchar(20),
	"name" varchar(200) NOT NULL,
	"date" date DEFAULT current_date NOT NULL,
	"location" varchar(200),
	"vehicle_id" integer NOT NULL,
	"driver_id" integer,
	"supervisor_id" integer,
	"accident_type" varchar(20),
	"own_fault" boolean DEFAULT false NOT NULL,
	"third_party_fault" boolean DEFAULT false NOT NULL,
	"total_loss" boolean DEFAULT false NOT NULL,
	"damage_value" numeric(14, 2),
	"partner_id" integer,
	"claim_number" varchar(50),
	"state" varchar(20) DEFAULT 'reported' NOT NULL,
	"user_id" integer,
	"notes" text,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "vehicle_accidents_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
CREATE TABLE "vehicle_maintenance_tags" (
	"maintenance_id" integer NOT NULL,
	"tag_id" integer NOT NULL,
	CONSTRAINT "vehicle_maintenance_tags_maintenance_id_tag_id_pk" PRIMARY KEY("maintenance_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "vehicle_maintenances" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(200) NOT NULL,
	"vehicle_id" integer NOT NULL,
	"maintenance_type" varchar(20) DEFAULT 'inspection' NOT NULL,
	"planned_date" date NOT NULL,
	"done_date" date,
	"interval_days" integer,
	"state" varchar(20) DEFAULT 'planned' NOT NULL,
	"partner_id" integer,
	"user_id" integer,
	"notes" text,
	"next_id" integer,
	"company_id" integer,
	"odoo_ref" varchar(150),
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer,
	CONSTRAINT "vehicle_maintenances_odoo_ref_unique" UNIQUE("odoo_ref")
);
--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_inspection_id_inspections_id_fk" FOREIGN KEY ("inspection_id") REFERENCES "public"."inspections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_stage_id_finding_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."finding_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_checks" ADD CONSTRAINT "health_checks_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "health_checks" ADD CONSTRAINT "health_checks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_stage_id_injury_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."injury_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injuries" ADD CONSTRAINT "injuries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injury_body_parts" ADD CONSTRAINT "injury_body_parts_injury_id_injuries_id_fk" FOREIGN KEY ("injury_id") REFERENCES "public"."injuries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "injury_body_parts" ADD CONSTRAINT "injury_body_parts_body_part_id_body_parts_id_fk" FOREIGN KEY ("body_part_id") REFERENCES "public"."body_parts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_driver_id_employees_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_supervisor_id_employees_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_accidents" ADD CONSTRAINT "vehicle_accidents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenance_tags" ADD CONSTRAINT "vehicle_maintenance_tags_maintenance_id_vehicle_maintenances_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."vehicle_maintenances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenance_tags" ADD CONSTRAINT "vehicle_maintenance_tags_tag_id_maintenance_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."maintenance_tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_next_id_vehicle_maintenances_id_fk" FOREIGN KEY ("next_id") REFERENCES "public"."vehicle_maintenances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_maintenances" ADD CONSTRAINT "vehicle_maintenances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "findings_inspection_idx" ON "findings" USING btree ("inspection_id");--> statement-breakpoint
CREATE INDEX "findings_open_idx" ON "findings" USING btree ("deadline") WHERE closed_at IS NULL;--> statement-breakpoint
CREATE INDEX "health_checks_employee_idx" ON "health_checks" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "health_checks_due_idx" ON "health_checks" USING btree ("next_due");--> statement-breakpoint
CREATE UNIQUE INDEX "injuries_number_uq" ON "injuries" USING btree ("number");--> statement-breakpoint
CREATE INDEX "injuries_employee_idx" ON "injuries" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_accidents_number_uq" ON "vehicle_accidents" USING btree ("number");--> statement-breakpoint
CREATE INDEX "vehicle_accidents_vehicle_idx" ON "vehicle_accidents" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "vehicle_maintenances_vehicle_idx" ON "vehicle_maintenances" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "vehicle_maintenances_due_idx" ON "vehicle_maintenances" USING btree ("state","planned_date");