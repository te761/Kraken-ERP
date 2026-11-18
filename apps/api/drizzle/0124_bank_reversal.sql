/* Bankabgleich (Issue #20): Rückbuchungen (Rücklastschriften) werden eingelesen statt übersprungen */
ALTER TABLE "bank_statement_lines" ADD COLUMN "reversal" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD COLUMN "return_reason" varchar(10);
