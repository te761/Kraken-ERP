ALTER TABLE "devices" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "invoice_lines" DROP COLUMN "pv_zero_rate";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "pv_zero_rate";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "device_kind";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "installed_kwp";--> statement-breakpoint
ALTER TABLE "sale_order_lines" DROP COLUMN "pv_zero_rate";