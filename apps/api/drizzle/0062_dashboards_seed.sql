ALTER TABLE "dashboards" ADD COLUMN "seed_key" varchar(60);--> statement-breakpoint
ALTER TABLE "dashboards" ADD COLUMN "active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "dashboards_seed_key_uq" ON "dashboards" USING btree ("seed_key");