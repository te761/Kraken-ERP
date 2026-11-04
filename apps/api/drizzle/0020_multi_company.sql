ALTER TABLE "companies" ADD COLUMN "number_prefix" varchar(10);--> statement-breakpoint
ALTER TABLE "partner_banks" ADD COLUMN "company_id" integer;--> statement-breakpoint
ALTER TABLE "stock_quants" ADD COLUMN "company_id" integer;--> statement-breakpoint
ALTER TABLE "partner_banks" ADD CONSTRAINT "partner_banks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_quants" ADD CONSTRAINT "stock_quants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;