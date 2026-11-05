ALTER TABLE "cable_pieces" ADD COLUMN "odoo_ref" varchar(150);--> statement-breakpoint
ALTER TABLE "cable_pieces" ADD CONSTRAINT "cable_pieces_odoo_ref_unique" UNIQUE("odoo_ref");