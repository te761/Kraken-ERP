CREATE TABLE "dashboards" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" text,
	"app" varchar(60),
	"app_default" boolean DEFAULT false NOT NULL,
	"owner_id" integer,
	"visibility" varchar(10) DEFAULT 'private' NOT NULL,
	"role_ids" integer[] DEFAULT '{}'::int[] NOT NULL,
	"time_range" varchar(10) DEFAULT '30d' NOT NULL,
	"panels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sequence" integer DEFAULT 100 NOT NULL,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dashboards_app_idx" ON "dashboards" USING btree ("app");