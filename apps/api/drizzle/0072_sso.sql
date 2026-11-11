CREATE TABLE "auth_group_roles" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider_id" integer NOT NULL,
	"group_name" varchar(500) NOT NULL,
	"role_id" integer,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "auth_providers" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" varchar(100) NOT NULL,
	"kind" varchar(4) NOT NULL,
	"button_label" varchar(100),
	"sequence" integer DEFAULT 10 NOT NULL,
	"issuer" varchar(300),
	"client_id" varchar(200),
	"client_secret_enc" text,
	"scopes" varchar(300) DEFAULT 'openid profile email' NOT NULL,
	"groups_claim" varchar(100) DEFAULT 'groups' NOT NULL,
	"directory" varchar(10) DEFAULT 'ad' NOT NULL,
	"url" varchar(300),
	"start_tls" boolean DEFAULT false NOT NULL,
	"tls_verify" boolean DEFAULT true NOT NULL,
	"bind_dn" varchar(300),
	"bind_password_enc" text,
	"base_dn" varchar(300),
	"user_filter" varchar(500),
	"nested_groups" boolean DEFAULT true NOT NULL,
	"email_domains" varchar(300),
	"create_users" boolean DEFAULT true NOT NULL,
	"require_group" boolean DEFAULT false NOT NULL,
	"sync_roles" boolean DEFAULT true NOT NULL,
	"company_id" integer,
	"last_test_at" timestamp with time zone,
	"last_test_result" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auth_provider_id" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "external_id" varchar(300);--> statement-breakpoint
ALTER TABLE "auth_group_roles" ADD CONSTRAINT "auth_group_roles_provider_id_auth_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."auth_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_group_roles" ADD CONSTRAINT "auth_group_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_group_roles" ADD CONSTRAINT "auth_group_roles_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD CONSTRAINT "auth_providers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_group_roles_provider_idx" ON "auth_group_roles" USING btree ("provider_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_auth_provider_id_auth_providers_id_fk" FOREIGN KEY ("auth_provider_id") REFERENCES "public"."auth_providers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_external_uq" ON "users" USING btree ("auth_provider_id","external_id");