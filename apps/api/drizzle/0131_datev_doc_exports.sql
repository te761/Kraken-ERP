/* DATEV-Übergabe je Beleg (Issue #21): Ausgangs- und Eingangsrechnungen, die im Buchungsstapel standen. Eigene Tabelle,
   weil gebuchte Rechnungen unveränderlich sind (GoBD). Der Export lässt schon übergebene weg (auf Wunsch nicht) und meldet
   ältere, noch nie übergebene Belege (z. B. nachträglich gebucht oder freigegeben). */
CREATE TABLE "datev_doc_exports" (
	"model" varchar(20) NOT NULL,
	"record_id" integer NOT NULL,
	"company_id" integer,
	"exported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"file_name" varchar(200),
	"created_by" integer,
	CONSTRAINT "datev_doc_exports_pk" PRIMARY KEY ("model", "record_id"),
	CONSTRAINT "datev_doc_exports_model_ck" CHECK (model IN ('invoice', 'vendor_bill'))
);
--> statement-breakpoint
/* Bestand: alles vor dem laufenden Monat gilt als schon übergeben (sonst meldete der erste Export die ganze Vergangenheit) */
INSERT INTO datev_doc_exports (model, record_id, company_id, exported_at, file_name)
SELECT 'invoice', id, company_id, now(), 'vor Einführung der Kennzeichnung' FROM invoices
WHERE state IN ('posted', 'paid', 'cancelled') AND invoice_date < date_trunc('month', current_date)::date
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO datev_doc_exports (model, record_id, company_id, exported_at, file_name)
SELECT 'vendor_bill', id, company_id, now(), 'vor Einführung der Kennzeichnung' FROM vendor_bills
WHERE state IN ('approved', 'paid') AND active AND invoice_date < date_trunc('month', current_date)::date
ON CONFLICT DO NOTHING;
