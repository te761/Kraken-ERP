ALTER TABLE "auth_providers" ADD COLUMN "vendor" varchar(10) DEFAULT 'generic' NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "tenant_id" varchar(100);--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "graph_group_names" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "sync_users" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "single_logout" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "last_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_providers" ADD COLUMN "last_sync_result" text;