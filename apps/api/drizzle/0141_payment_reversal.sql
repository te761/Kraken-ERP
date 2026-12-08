/* Rückbuchung einer Zahlung (Issue #2): nach der DATEV-Übergabe bleibt die Zahlung stehen; eine Rücklastschrift oder ein
   stornierter Einzug wird als eigene Zahlung mit umgekehrten Beträgen gebucht, die der nächste Zahlungsexport als
   Gegenbuchung übergibt. Die Rechnung ist danach wieder offen. */

ALTER TABLE "invoice_payments" ADD COLUMN "reversal_of_id" integer;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD CONSTRAINT "invoice_payments_reversal_of_id_invoice_payments_id_fk" FOREIGN KEY ("reversal_of_id") REFERENCES "public"."invoice_payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_payments_reversal_uq" ON "invoice_payments" USING btree ("reversal_of_id");--> statement-breakpoint

ALTER TABLE invoice_payments DROP CONSTRAINT invoice_payments_ck;
--> statement-breakpoint
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_ck CHECK (
  CASE WHEN reversal_of_id IS NULL
    THEN amount >= 0 AND writeoff >= 0 AND amount + writeoff > 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff > 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt')))
    ELSE amount <= 0 AND writeoff <= 0 AND amount + writeoff < 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff < 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt')))
  END);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv invoices;
  bl bank_statement_lines;
  orig invoice_payments;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM invoice_payments WHERE reversal_of_id = OLD.id) THEN
      RAISE EXCEPTION 'Zu dieser Zahlung gibt es eine Rückbuchung – erst die Rückbuchung zurücknehmen' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['note', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Zahlungen werden nicht geändert – bitte zurücknehmen und neu erfassen' USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;

  SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id FOR UPDATE;
  IF inv.state NOT IN ('posted', 'paid') THEN
    RAISE EXCEPTION 'Zahlungen gibt es nur zu gebuchten Rechnungen (% ist %)', coalesce(inv.number, 'Entwurf'),
      CASE inv.state WHEN 'draft' THEN 'ein Entwurf' ELSE 'storniert' END USING ERRCODE = 'KR409';
  END IF;
  NEW.company_id := inv.company_id;
  NEW.amount := round(NEW.amount, 2);
  NEW.writeoff := round(NEW.writeoff, 2);

  IF NEW.reversal_of_id IS NOT NULL THEN
    -- Rückbuchung: hebt genau eine Zahlung derselben Rechnung vollständig auf
    SELECT * INTO orig FROM invoice_payments WHERE id = NEW.reversal_of_id FOR UPDATE;
    IF NOT FOUND OR orig.invoice_id <> NEW.invoice_id OR orig.reversal_of_id IS NOT NULL THEN
      RAISE EXCEPTION 'Rückbuchung passt nicht zur Zahlung' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.amount <> -orig.amount OR NEW.writeoff <> -orig.writeoff OR NEW.writeoff_reason IS DISTINCT FROM orig.writeoff_reason THEN
      RAISE EXCEPTION 'Eine Rückbuchung hebt die ganze Zahlung auf (% €)', to_char(orig.amount, 'FM999G999G990D00') USING ERRCODE = 'KR409';
    END IF;
    IF NEW.date < orig.date THEN
      RAISE EXCEPTION 'Die Rückbuchung liegt vor der Zahlung' USING ERRCODE = 'KR409';
    END IF;
  ELSE
    IF NEW.amount + NEW.writeoff > inv.amount_residual + 0.005 THEN
      RAISE EXCEPTION 'Offen sind nur noch % € – die Zahlung ist höher', to_char(inv.amount_residual, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    IF NEW.writeoff_reason = 'skonto' THEN
      IF inv.skonto_until IS NULL THEN
        RAISE EXCEPTION 'Für % ist kein Skonto vereinbart', inv.number USING ERRCODE = 'KR409', HINT = 'writeoff';
      END IF;
      IF NEW.date > inv.skonto_until THEN
        RAISE EXCEPTION 'Skontofrist bis % ist abgelaufen – Abzug nur als Differenz ausbuchen', to_char(inv.skonto_until, 'DD.MM.YYYY')
          USING ERRCODE = 'KR409', HINT = 'writeoff';
      END IF;
      IF NEW.writeoff > inv.skonto_amount + 0.01 THEN
        RAISE EXCEPTION 'Skonto höchstens % €', to_char(inv.skonto_amount, 'FM999G999G990D00') USING ERRCODE = 'KR409', HINT = 'writeoff';
      END IF;
    END IF;
  END IF;

  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
    IF bl.company_id IS DISTINCT FROM inv.company_id THEN
      RAISE EXCEPTION 'Kontoumsatz und Rechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
    END IF;
    -- Zahlung einer Rechnung = Gutschrift auf dem Konto, ihre Rückbuchung = Abbuchung (bei Gutschriften umgekehrt)
    IF ((inv.kind = 'invoice') <> (NEW.reversal_of_id IS NOT NULL)) <> (bl.amount > 0) THEN
      RAISE EXCEPTION '%', CASE WHEN NEW.reversal_of_id IS NOT NULL THEN 'Der Kontoumsatz passt nicht zur Rückbuchung'
                                WHEN inv.kind = 'invoice' THEN 'Eine Abbuchung kann keine Rechnung bezahlen' ELSE 'Erstattungen sind Abbuchungen' END
        USING ERRCODE = 'KR409';
    END IF;
    IF bl.state = 'ignored' THEN
      RAISE EXCEPTION 'Der Umsatz ist als „ohne Beleg“ markiert' USING ERRCODE = 'KR409';
    END IF;
    IF bl.matched_amount + abs(NEW.amount) > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- zugeordneter Betrag eines Kontoumsatzes: Rückbuchungen zählen mit ihrem Betrag (sie sind negativ gespeichert)
CREATE OR REPLACE FUNCTION bank_line_refresh(lid int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT coalesce((SELECT sum(abs(amount)) FROM invoice_payments WHERE bank_line_id = lid), 0)
       + coalesce((SELECT sum(amount_total) FROM vendor_bills WHERE bank_line_id = lid AND state = 'paid'), 0)
    INTO v_matched;
  UPDATE bank_statement_lines SET
      matched_amount = v_matched,
      state = CASE WHEN state = 'ignored' AND v_matched = 0 THEN 'ignored'
                   WHEN v_matched >= abs(amount) - 0.005 THEN 'matched'
                   WHEN v_matched > 0 THEN 'partial' ELSE 'open' END
    WHERE id = lid
    RETURNING statement_id INTO v_sid;
  UPDATE bank_statements s SET open_count = (SELECT count(*) FROM bank_statement_lines l WHERE l.statement_id = s.id AND l.state IN ('open', 'partial'))
    WHERE s.id = v_sid;
END $$;
--> statement-breakpoint

-- übergebene Zahlungen bleiben stehen; statt sie zu löschen, bucht „Zahlung zurücknehmen“ sie zurück
CREATE OR REPLACE FUNCTION datev_payment_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'invoice_payments' THEN
    IF EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'invoice_payment' AND ref_id = OLD.id) THEN
      RAISE EXCEPTION 'Die Zahlung wurde schon an DATEV übergeben und bleibt stehen – „Zahlung zurücknehmen“ bucht sie zurück (Gegenbuchung im nächsten Zahlungsexport)' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'paid' AND NEW.state <> 'paid' AND EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'vendor_bill' AND ref_id = OLD.id) THEN
    RAISE EXCEPTION 'Die Zahlung dieser Eingangsrechnung wurde schon an DATEV übergeben – bitte im Steuerbüro stornieren lassen' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
