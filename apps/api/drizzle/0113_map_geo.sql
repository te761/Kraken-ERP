CREATE TABLE "geocode_cache" (
	"query" varchar(400) PRIMARY KEY NOT NULL,
	"lat" numeric(9, 6),
	"lng" numeric(9, 6),
	"found" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "street" varchar(200);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "zip" varchar(20);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "city" varchar(100);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "lat" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "lng" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "geo_state" varchar(10);--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "lat" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "lng" numeric(9, 6);--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "geo_state" varchar(10);