ALTER TABLE "attachments" ADD COLUMN "odoo_ref" varchar(60);--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "odoo_ref" varchar(60);--> statement-breakpoint
CREATE UNIQUE INDEX "attachments_odoo_ref_uq" ON "attachments" USING btree ("odoo_ref") WHERE "attachments"."odoo_ref" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_odoo_ref_uq" ON "messages" USING btree ("odoo_ref") WHERE "messages"."odoo_ref" IS NOT NULL;