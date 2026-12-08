/* Odoo-Import nach der Umstellung sperren (Issue #6): Ein erneuter Lauf würde Adressen, Preise, Archivierungen und
   Bankkonten auf den Odoo-Stand zurücksetzen und Lagerdifferenzen buchen. Nach „Umstellung abgeschlossen“
   (--cutover-done) verweigert der Import den Lauf ohne --force. */
CREATE TABLE "odoo_import_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"cutover_at" timestamp with time zone,
	"cutover_note" varchar(300),
	"last_run_at" timestamp with time zone,
	CONSTRAINT "odoo_import_state_single_ck" CHECK (id = 1)
);
