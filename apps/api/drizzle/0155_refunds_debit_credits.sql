-- Logikprüfung 2, Punkte 1 und 3
--
-- 3. Rechnung mit negativem Betrag (Schlussrechnung, deren Abschläge die Leistung übersteigen): offen ist, was wir dem Kunden
--    erstatten. Bisher galt sie beim Buchen als „bezahlt“ (offen 0) – die Erstattung tauchte nirgends auf.
--    Richtung eines Belegs: Gutschrift oder negativer Betrag = Erstattung, beides zusammen (Storno einer negativen Rechnung) = Forderung.
--
-- 1. Lastschrift-Einzüge: Die Zahlung bucht schon der Lauf. Kommt das Geld laut Kontoauszug an, wird der Umsatz mit dieser
--    Zahlung verknüpft (debit_run_line_id) – statt eine zweite Zahlung an einer anderen offenen Rechnung anzulegen.

ALTER TABLE invoice_payments ADD COLUMN debit_run_line_id integer REFERENCES debit_run_lines(id);
--> statement-breakpoint
CREATE UNIQUE INDEX invoice_payments_debit_line_uq ON invoice_payments (debit_run_line_id) WHERE reversal_of_id IS NULL;
--> statement-breakpoint
-- bestehende Einzüge: Zahlung „Lastschrift LL-…“ an der Rechnung der Laufzeile
ALTER TABLE invoice_payments DISABLE TRIGGER USER;
--> statement-breakpoint
UPDATE invoice_payments p SET debit_run_line_id = dl.id
FROM debit_run_lines dl JOIN debit_runs r ON r.id = dl.run_id
WHERE p.invoice_id = dl.invoice_id AND p.note = 'Lastschrift ' || r.number AND p.reversal_of_id IS NULL AND r.state IN ('done', 'cancelled')
  AND NOT EXISTS (SELECT 1 FROM invoice_payments o WHERE o.debit_run_line_id = dl.id AND o.reversal_of_id IS NULL);
--> statement-breakpoint
ALTER TABLE invoice_payments ENABLE TRIGGER USER;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  hit text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' OR OLD.number IS NOT NULL THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht gelöscht werden – bitte stornieren' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'Rechnungen werden als Entwurf angelegt' USING ERRCODE = 'KR400';
    END IF;
    NEW.number := NULL;
    RETURN NEW;
  END IF;

  IF OLD.state <> 'draft' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'dunning_level', 'dunned_at', 'dunning_fees', 'dunning_fees_paid', 'display_name',
        'amount_paid', 'amount_residual', 'sent_at', 'sent_to', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Die Rechnung % ist gebucht und kann nicht mehr geändert werden. Korrektur nur per Storno (Gutschrift).', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'draft' THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
      RAISE EXCEPTION 'Die Rechnung % ist storniert', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;

  -- Entwurf: Nummer vergibt nur das Buchen
  NEW.number := OLD.number;
  IF NEW.state = 'posted' THEN
    IF NOT EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.id AND active) THEN
      RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
    END IF;
    IF NEW.amount_total = 0 THEN
      RAISE EXCEPTION 'Der Rechnungsbetrag ist 0' USING ERRCODE = 'KR400';
    END IF;
    SELECT m.number INTO hit FROM invoice_lines il JOIN measurements m ON m.id = il.measurement_id
      WHERE il.invoice_id = NEW.id AND il.active AND m.state <> 'approved' LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Das Aufmaß % ist nicht (mehr) freigegeben oder bereits abgerechnet', hit USING ERRCODE = 'KR409';
    END IF;
    SELECT d.number INTO hit FROM invoice_lines il
      JOIN invoices d ON d.id = il.deducts_invoice_id
      WHERE il.invoice_id = NEW.id AND il.active AND (d.state NOT IN ('posted', 'paid') OR EXISTS (
        SELECT 1 FROM invoice_lines o JOIN invoices oi ON oi.id = o.invoice_id
        WHERE o.deducts_invoice_id = d.id AND o.active AND oi.id <> NEW.id AND oi.state IN ('posted', 'paid')))
      LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Der Abschlag % wurde bereits verrechnet oder ist nicht gebucht', hit USING ERRCODE = 'KR409';
    END IF;
    NEW.invoice_date := coalesce(NEW.invoice_date, current_date);
    NEW.service_start := coalesce(NEW.service_start, NEW.invoice_date);
    NEW.service_end := coalesce(NEW.service_end, NEW.service_start);
    NEW.due_date := coalesce(NEW.due_date, NEW.invoice_date + coalesce(NEW.payment_term_days, 0));
    -- Skonto nur auf Rechnungen, die der Kunde bezahlt (nicht bei einem Guthaben); Betrag auf den Bruttobetrag
    IF NEW.kind = 'invoice' AND NEW.amount_total > 0 AND NEW.skonto_days IS NOT NULL THEN
      NEW.skonto_until := NEW.invoice_date + NEW.skonto_days;
      NEW.skonto_amount := round(NEW.amount_total * NEW.skonto_percent / 100, 2);
    ELSE
      NEW.skonto_days := NULL;
      NEW.skonto_percent := NULL;
      NEW.skonto_until := NULL;
      NEW.skonto_amount := 0;
    END IF;
    NEW.amount_paid := 0;
    -- offen: was der Kunde zahlt bzw. bei negativem Betrag (Guthaben) was wir erstatten
    NEW.amount_residual := abs(NEW.amount_total);
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int, NEW.company_id);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_payment_refresh(iid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  inv invoices;
  v_paid numeric;
  v_settled numeric;
  v_base numeric;
  v_residual numeric;
  v_last date;
  v_fees numeric;
BEGIN
  SELECT * INTO inv FROM invoices WHERE id = iid;
  IF NOT FOUND OR inv.state = 'draft' THEN RETURN; END IF;
  SELECT coalesce(sum(amount), 0), coalesce(sum(amount + writeoff), 0), max(date), coalesce(sum(fee), 0) INTO v_paid, v_settled, v_last, v_fees
    FROM invoice_payments WHERE invoice_id = iid;
  IF inv.kind = 'credit_note' AND inv.reversal_of_id IS NOT NULL THEN
    SELECT coalesce(sum(amount), 0) INTO v_base FROM invoice_payments WHERE invoice_id = inv.reversal_of_id;
  ELSE
    -- negativer Betrag (Guthaben des Kunden): offen ist die Erstattung
    v_base := abs(inv.amount_total);
  END IF;
  v_residual := CASE WHEN inv.state = 'cancelled' THEN 0 ELSE greatest(v_base - v_settled, 0) END;
  UPDATE invoices SET
      amount_paid = v_paid,
      dunning_fees_paid = v_fees,
      amount_residual = v_residual,
      state = CASE WHEN state = 'cancelled' THEN state WHEN v_residual <= 0 THEN 'paid' ELSE 'posted' END,
      paid_at = CASE WHEN state = 'cancelled' THEN paid_at WHEN v_residual <= 0 THEN coalesce(v_last, inv.invoice_date) ELSE NULL END
    WHERE id = iid
      AND (amount_paid, dunning_fees_paid, amount_residual, state, paid_at) IS DISTINCT FROM (v_paid, v_fees, v_residual,
        CASE WHEN state = 'cancelled' THEN state WHEN v_residual <= 0 THEN 'paid' ELSE 'posted' END,
        CASE WHEN state = 'cancelled' THEN paid_at WHEN v_residual <= 0 THEN coalesce(v_last, inv.invoice_date) ELSE NULL END);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv invoices;
  bl bank_statement_lines;
  orig invoice_payments;
  refund boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM invoice_payments WHERE reversal_of_id = OLD.id) THEN
      RAISE EXCEPTION 'Zu dieser Zahlung gibt es eine Rückbuchung – erst die Rückbuchung zurücknehmen' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['note', 'updated_at', 'updated_by']) THEN
      RETURN NEW;
    END IF;
    -- Einzug eines Lastschrift-Laufs: der Kontoumsatz belegt ihn nur – verknüpfen oder lösen, die Zahlung selbst bleibt
    IF OLD.debit_run_line_id IS NULL OR OLD.reversal_of_id IS NOT NULL
       OR NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['bank_line_id', 'note', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Zahlungen werden nicht geändert – bitte zurücknehmen und neu erfassen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.bank_line_id IS NULL OR NEW.bank_line_id IS NOT DISTINCT FROM OLD.bank_line_id THEN
      RETURN NEW;
    END IF;
    IF OLD.bank_line_id IS NOT NULL THEN
      RAISE EXCEPTION 'Der Einzug ist schon mit einem Kontoumsatz verknüpft' USING ERRCODE = 'KR409';
    END IF;
    SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id;
  ELSE
    SELECT * INTO inv FROM invoices WHERE id = NEW.invoice_id FOR UPDATE;
    IF inv.state NOT IN ('posted', 'paid') THEN
      RAISE EXCEPTION 'Zahlungen gibt es nur zu gebuchten Rechnungen (% ist %)', coalesce(inv.number, 'Entwurf'),
        CASE inv.state WHEN 'draft' THEN 'ein Entwurf' ELSE 'storniert' END USING ERRCODE = 'KR409';
    END IF;
    NEW.company_id := inv.company_id;
    NEW.amount := round(NEW.amount, 2);
    NEW.writeoff := round(NEW.writeoff, 2);
    NEW.fee := round(NEW.fee, 2);
    IF NEW.debit_run_line_id IS NOT NULL AND (NEW.reversal_of_id IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM debit_run_lines dl WHERE dl.id = NEW.debit_run_line_id AND dl.invoice_id = NEW.invoice_id)) THEN
      RAISE EXCEPTION 'Die Zeile des Lastschrift-Laufs gehört nicht zu dieser Rechnung' USING ERRCODE = 'KR409';
    END IF;

    IF NEW.reversal_of_id IS NOT NULL THEN
      -- Rückbuchung: hebt genau eine Zahlung derselben Rechnung vollständig auf
      SELECT * INTO orig FROM invoice_payments WHERE id = NEW.reversal_of_id FOR UPDATE;
      IF NOT FOUND OR orig.invoice_id <> NEW.invoice_id OR orig.reversal_of_id IS NOT NULL THEN
        RAISE EXCEPTION 'Rückbuchung passt nicht zur Zahlung' USING ERRCODE = 'KR409';
      END IF;
      IF NEW.amount <> -orig.amount OR NEW.writeoff <> -orig.writeoff OR NEW.fee <> -orig.fee OR NEW.writeoff_reason IS DISTINCT FROM orig.writeoff_reason THEN
        RAISE EXCEPTION 'Eine Rückbuchung hebt die ganze Zahlung auf (% €)', to_char(orig.amount + orig.fee, 'FM999G999G990D00') USING ERRCODE = 'KR409';
      END IF;
      IF NEW.date < orig.date THEN
        RAISE EXCEPTION 'Die Rückbuchung liegt vor der Zahlung' USING ERRCODE = 'KR409';
      END IF;
    ELSE
      IF NEW.amount + NEW.writeoff > inv.amount_residual + 0.005 THEN
        RAISE EXCEPTION 'Offen sind nur noch % € – die Zahlung ist höher', to_char(inv.amount_residual, 'FM999G999G990D00')
          USING ERRCODE = 'KR409', HINT = 'amount';
      END IF;
      -- Mahngebühren: höchstens, was mit den Mahnschreiben verlangt und noch nicht bezahlt ist
      IF NEW.fee > 0 AND NEW.fee > inv.dunning_fees - inv.dunning_fees_paid + 0.005 THEN
        RAISE EXCEPTION 'Offene Mahngebühren: % € – die Zahlung ist höher', to_char(greatest(inv.dunning_fees - inv.dunning_fees_paid, 0), 'FM999G999G990D00')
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
  END IF;

  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
    IF bl.company_id IS DISTINCT FROM inv.company_id THEN
      RAISE EXCEPTION 'Kontoumsatz und Rechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
    END IF;
    -- Zahlung einer Forderung = Gutschrift auf dem Konto, ihre Rückbuchung = Abbuchung; Erstattungen (Gutschrift, Guthaben aus
    -- einer Rechnung mit negativem Betrag) umgekehrt
    refund := (inv.kind = 'credit_note') <> (inv.amount_total < 0);
    IF ((NOT refund) <> (NEW.reversal_of_id IS NOT NULL)) <> (bl.amount > 0) THEN
      RAISE EXCEPTION '%', CASE WHEN NEW.reversal_of_id IS NOT NULL THEN 'Der Kontoumsatz passt nicht zur Rückbuchung'
                                WHEN NOT refund THEN 'Eine Abbuchung kann keine Rechnung bezahlen' ELSE 'Erstattungen sind Abbuchungen' END
        USING ERRCODE = 'KR409';
    END IF;
    IF bl.state = 'ignored' THEN
      RAISE EXCEPTION 'Der Umsatz ist als „ohne Beleg“ markiert' USING ERRCODE = 'KR409';
    END IF;
    IF bl.matched_amount + abs(NEW.amount + NEW.fee) > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Einzug mit dem Kontoumsatz verknüpft oder gelöst: beide Umsätze neu rechnen
CREATE OR REPLACE FUNCTION invoice_payment_linked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(OLD.bank_line_id); END IF;
  IF NEW.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(NEW.bank_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_payment_linked AFTER UPDATE OF bank_line_id ON invoice_payments
  FOR EACH ROW WHEN (OLD.bank_line_id IS DISTINCT FROM NEW.bank_line_id) EXECUTE FUNCTION invoice_payment_linked();
--> statement-breakpoint

-- bestehende Rechnungen mit negativem Betrag: offen ist die Erstattung (bisher „bezahlt“ mit 0 offen)
DO $$
DECLARE r int;
BEGIN
  FOR r IN SELECT id FROM invoices WHERE kind = 'invoice' AND amount_total < 0 AND state IN ('posted', 'paid') LOOP
    PERFORM invoice_payment_refresh(r);
  END LOOP;
END $$;
