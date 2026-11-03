ALTER TABLE "departments" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "partner_banks" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "product_categories" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
CREATE UNIQUE INDEX "employees_odoo_ref_uq" ON "employees" USING btree ("odoo_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "partners_odoo_ref_uq" ON "partners" USING btree ("odoo_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "products_odoo_ref_uq" ON "products" USING btree ("odoo_ref");--> statement-breakpoint
ALTER TABLE "departments" ADD CONSTRAINT "departments_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
ALTER TABLE "partner_banks" ADD CONSTRAINT "partner_banks_odoo_ref_unique" UNIQUE("odoo_ref");--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_odoo_ref_unique" UNIQUE("odoo_ref");