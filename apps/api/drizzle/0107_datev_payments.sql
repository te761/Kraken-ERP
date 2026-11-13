CREATE TABLE "datev_payment_exports" (
	"id" serial PRIMARY KEY NOT NULL,
	"date_from" date NOT NULL,
	"date_to" date NOT NULL,
	"file_name" varchar(120) NOT NULL,
	"lines" integer DEFAULT 0 NOT NULL,
	"customer_payments" integer DEFAULT 0 NOT NULL,
	"vendor_payments" integer DEFAULT 0 NOT NULL,
	"amount_in" numeric(14, 2) DEFAULT '0' NOT NULL,
	"amount_out" numeric(14, 2) DEFAULT '0' NOT NULL,
	"skonto_amount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"warnings" text,
	"company_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
CREATE TABLE "datev_payment_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"export_id" integer NOT NULL,
	"kind" varchar(20) NOT NULL,
	"ref_id" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "datev_bank_account" varchar(9);--> statement-breakpoint
ALTER TABLE "datev_payment_exports" ADD CONSTRAINT "datev_payment_exports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "datev_payment_items" ADD CONSTRAINT "datev_payment_items_export_id_datev_payment_exports_id_fk" FOREIGN KEY ("export_id") REFERENCES "public"."datev_payment_exports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "datev_payment_items_uq" ON "datev_payment_items" USING btree ("kind","ref_id");
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_datev_bank_account_ck CHECK (datev_bank_account IS NULL OR datev_bank_account ~ '^[0-9]{4,9}$');
--> statement-breakpoint
ALTER TABLE datev_payment_exports ADD CONSTRAINT datev_payment_exports_range_ck CHECK (date_to >= date_from);
--> statement-breakpoint
ALTER TABLE datev_payment_items ADD CONSTRAINT datev_payment_items_kind_ck CHECK (kind IN ('invoice_payment', 'vendor_bill'));
--> statement-breakpoint

-- Übergebene Zahlungen bleiben stehen: Zurücknehmen/Löschen erst nach Rücksprache mit dem Steuerbüro (Gegenbuchung dort)
CREATE OR REPLACE FUNCTION datev_payment_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'invoice_payments' THEN
    IF EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'invoice_payment' AND ref_id = OLD.id) THEN
      RAISE EXCEPTION 'Die Zahlung wurde schon an DATEV übergeben und kann nicht zurückgenommen werden – bitte im Steuerbüro stornieren lassen' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'paid' AND NEW.state <> 'paid' AND EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'vendor_bill' AND ref_id = OLD.id) THEN
    RAISE EXCEPTION 'Die Zahlung dieser Eingangsrechnung wurde schon an DATEV übergeben – bitte im Steuerbüro stornieren lassen' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER datev_payment_locked BEFORE DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION datev_payment_locked();
--> statement-breakpoint
CREATE TRIGGER datev_payment_locked BEFORE UPDATE OF state ON vendor_bills FOR EACH ROW EXECUTE FUNCTION datev_payment_locked();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION datev_payment_items_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Übergebene Zahlungen bleiben bestehen' USING ERRCODE = 'KR409'; END $$;
--> statement-breakpoint
CREATE TRIGGER datev_payment_items_immutable BEFORE UPDATE OR DELETE ON datev_payment_items FOR EACH ROW EXECUTE FUNCTION datev_payment_items_immutable();
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['datev_payment_export.read', 'datev_payment_export.create']) ORDER BY 1)
WHERE name IN ('Faktura');
