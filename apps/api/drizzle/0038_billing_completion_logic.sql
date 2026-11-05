/* Faktura abschließen: Skonto, Zahlungen mit Restbetrag, Kontoauszüge, E-Mail-Ausgang, Aufmaßblätter.
   Regeln zu Geld bleiben in der Datenbank: nichts wird doppelt bezahlt, gebuchte Rechnungen ändern nur ihren Zahlungsstand. */

ALTER TABLE partners ADD CONSTRAINT partners_skonto_ck CHECK (
  (skonto_days IS NULL) = (skonto_percent IS NULL) AND (skonto_days IS NULL OR (skonto_days BETWEEN 1 AND 90 AND skonto_percent > 0 AND skonto_percent < 20)));
--> statement-breakpoint
ALTER TABLE invoices ADD CONSTRAINT invoices_skonto_ck CHECK (
  (skonto_days IS NULL) = (skonto_percent IS NULL) AND (skonto_days IS NULL OR (skonto_days BETWEEN 1 AND 90 AND skonto_percent > 0 AND skonto_percent < 20)));
--> statement-breakpoint
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_ck CHECK (
  amount >= 0 AND writeoff >= 0 AND amount + writeoff > 0
  AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff > 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt'))));
--> statement-breakpoint
ALTER TABLE bank_statement_lines ADD CONSTRAINT bank_statement_lines_ck CHECK (state IN ('open', 'partial', 'matched', 'ignored') AND amount <> 0);
--> statement-breakpoint
ALTER TABLE mail_outbox ADD CONSTRAINT mail_outbox_ck CHECK (state IN ('pending', 'sent', 'failed'));
--> statement-breakpoint
ALTER TABLE measurement_sheets ADD CONSTRAINT measurement_sheets_ck CHECK (state IN ('processing', 'new', 'assigned', 'done', 'ignored', 'error'));
--> statement-breakpoint

/* ───────────── Rechnung: Buchen setzt Skonto und offenen Betrag ───────────── */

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
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'dunning_level', 'dunned_at', 'display_name',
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
    -- Skonto nur auf Rechnungen; Betrag auf den Bruttobetrag
    IF NEW.kind = 'invoice' AND NEW.skonto_days IS NOT NULL THEN
      NEW.skonto_until := NEW.invoice_date + NEW.skonto_days;
      NEW.skonto_amount := round(NEW.amount_total * NEW.skonto_percent / 100, 2);
    ELSE
      NEW.skonto_days := NULL;
      NEW.skonto_percent := NULL;
      NEW.skonto_until := NULL;
      NEW.skonto_amount := 0;
    END IF;
    NEW.amount_paid := 0;
    NEW.amount_residual := NEW.amount_total;
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int, NEW.company_id);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* Zahlungsstand einer Rechnung oder Gutschrift.
   Rechnung: offen = Brutto − Zahlungen − Skonto/Ausbuchung; storniert = 0.
   Gutschrift (Storno): zu erstatten ist, was auf die stornierte Rechnung schon gezahlt wurde; freie Gutschrift: voller Betrag. */
CREATE OR REPLACE FUNCTION invoice_payment_refresh(iid int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  inv invoices;
  v_paid numeric;
  v_settled numeric;
  v_base numeric;
  v_residual numeric;
  v_last date;
BEGIN
  SELECT * INTO inv FROM invoices WHERE id = iid;
  IF NOT FOUND OR inv.state = 'draft' THEN RETURN; END IF;
  SELECT coalesce(sum(amount), 0), coalesce(sum(amount + writeoff), 0), max(date) INTO v_paid, v_settled, v_last
    FROM invoice_payments WHERE invoice_id = iid;
  IF inv.kind = 'credit_note' AND inv.reversal_of_id IS NOT NULL THEN
    SELECT coalesce(sum(amount), 0) INTO v_base FROM invoice_payments WHERE invoice_id = inv.reversal_of_id;
  ELSE
    v_base := inv.amount_total;
  END IF;
  v_residual := CASE WHEN inv.state = 'cancelled' THEN 0 ELSE greatest(v_base - v_settled, 0) END;
  UPDATE invoices SET
      amount_paid = v_paid,
      amount_residual = v_residual,
      state = CASE WHEN state = 'cancelled' THEN state WHEN v_residual <= 0 THEN 'paid' ELSE 'posted' END,
      paid_at = CASE WHEN state = 'cancelled' THEN paid_at WHEN v_residual <= 0 THEN coalesce(v_last, inv.invoice_date) ELSE NULL END
    WHERE id = iid
      AND (amount_paid, amount_residual, state, paid_at) IS DISTINCT FROM (v_paid, v_residual,
        CASE WHEN state = 'cancelled' THEN state WHEN v_residual <= 0 THEN 'paid' ELSE 'posted' END,
        CASE WHEN state = 'cancelled' THEN paid_at WHEN v_residual <= 0 THEN coalesce(v_last, inv.invoice_date) ELSE NULL END);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oid int;
BEGIN
  UPDATE invoice_lines SET locked = (NEW.state <> 'draft') WHERE invoice_id = NEW.id;
  IF NEW.kind = 'invoice' AND OLD.state = 'draft' AND NEW.state = 'posted' THEN
    UPDATE measurements SET state = 'invoiced', invoice_id = NEW.id
      WHERE id IN (SELECT measurement_id FROM invoice_lines WHERE invoice_id = NEW.id AND active AND measurement_id IS NOT NULL);
  ELSIF NEW.kind = 'invoice' AND NEW.state = 'cancelled' THEN
    UPDATE measurements SET state = 'approved', invoice_id = NULL WHERE invoice_id = NEW.id;
  END IF;
  -- Zahlungsstand: nach dem Buchen (Gutschrift: was zu erstatten ist) und beim Storno
  IF (OLD.state = 'draft' AND NEW.state = 'posted') OR NEW.state = 'cancelled' THEN
    PERFORM invoice_payment_refresh(NEW.id);
  END IF;
  FOR oid IN
    SELECT NEW.order_id WHERE NEW.order_id IS NOT NULL
    UNION SELECT l.order_id FROM invoice_lines il JOIN sale_order_lines l ON l.id = il.order_line_id WHERE il.invoice_id = NEW.id
  LOOP
    PERFORM sale_order_refresh(oid);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint

/* ───────────── Zahlungen ───────────── */

CREATE OR REPLACE FUNCTION invoice_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv invoices;
  bl bank_statement_lines;
  v_assigned numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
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
  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
    IF bl.company_id IS DISTINCT FROM inv.company_id THEN
      RAISE EXCEPTION 'Kontoumsatz und Rechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
    END IF;
    IF (inv.kind = 'invoice') <> (bl.amount > 0) THEN
      RAISE EXCEPTION '%', CASE WHEN inv.kind = 'invoice' THEN 'Eine Abbuchung kann keine Rechnung bezahlen' ELSE 'Erstattungen sind Abbuchungen' END
        USING ERRCODE = 'KR409';
    END IF;
    IF bl.state = 'ignored' THEN
      RAISE EXCEPTION 'Der Umsatz ist als „ohne Beleg“ markiert' USING ERRCODE = 'KR409';
    END IF;
    IF bl.matched_amount + NEW.amount > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_payment_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION invoice_payment_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_payment_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r invoice_payments := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  cn int;
BEGIN
  PERFORM invoice_payment_refresh(r.invoice_id);
  -- Storno-Gutschriften der Rechnung: was zu erstatten ist, hängt an den Zahlungen
  FOR cn IN SELECT id FROM invoices WHERE reversal_of_id = r.invoice_id AND kind = 'credit_note' LOOP
    PERFORM invoice_payment_refresh(cn);
  END LOOP;
  IF r.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(r.bank_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

/* ───────────── Kontoumsätze ───────────── */

CREATE OR REPLACE FUNCTION bank_line_refresh(lid int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT coalesce((SELECT sum(amount) FROM invoice_payments WHERE bank_line_id = lid), 0)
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

CREATE OR REPLACE FUNCTION bank_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.matched_amount > 0 THEN
      RAISE EXCEPTION 'Der Umsatz ist schon zugeordnet' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'matched_amount', 'partner_id', 'suggestions', 'note', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Kontoumsätze stammen von der Bank und bleiben unverändert' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'ignored' AND OLD.state <> 'ignored' AND OLD.matched_amount > 0 THEN
      RAISE EXCEPTION 'Der Umsatz ist schon (teilweise) zugeordnet' USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;
  SELECT company_id INTO NEW.company_id FROM bank_statements WHERE id = NEW.statement_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_line_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_statement_lines FOR EACH ROW EXECUTE FUNCTION bank_line_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION bank_statement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bank_statement_lines WHERE statement_id = OLD.id AND matched_amount > 0) THEN
    RAISE EXCEPTION 'Aus dem Auszug sind schon Zahlungen zugeordnet' USING ERRCODE = 'KR409';
  END IF;
  DELETE FROM bank_statement_lines WHERE statement_id = OLD.id;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_statement_guard BEFORE DELETE ON bank_statements FOR EACH ROW EXECUTE FUNCTION bank_statement_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bank_line_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bank_statements s SET open_count = (SELECT count(*) FROM bank_statement_lines l WHERE l.statement_id = s.id AND l.state IN ('open', 'partial'))
    WHERE s.id = NEW.statement_id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER bank_line_state_changed AFTER UPDATE OF state ON bank_statement_lines FOR EACH ROW EXECUTE FUNCTION bank_line_state_changed();
--> statement-breakpoint
CREATE TRIGGER invoice_payment_changed AFTER INSERT OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION invoice_payment_changed();
--> statement-breakpoint

-- Eingangsrechnung: Zuordnung zum Kontoumsatz ist nach der Freigabe erlaubt
CREATE OR REPLACE FUNCTION vendor_bill_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o purchase_orders;
  p partners;
  dup text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Eingangsrechnung % ist freigegeben – bitte zurücknehmen oder stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'paid_at', 'bank_line_id', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
  END IF;

  IF NEW.state = 'draft' THEN
    NEW.vendor_ref := nullif(btrim(NEW.vendor_ref), '');
    -- Bestellung gehört zum Lieferanten und ist bestellt
    IF NEW.purchase_order_id IS NOT NULL THEN
      SELECT * INTO o FROM purchase_orders WHERE id = NEW.purchase_order_id;
      NEW.partner_id := coalesce(NEW.partner_id, o.partner_id);
      IF o.partner_id <> NEW.partner_id THEN
        RAISE EXCEPTION 'Die Bestellung % ist bei einem anderen Lieferanten', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      IF o.state NOT IN ('approved', 'sent', 'received') THEN
        RAISE EXCEPTION 'Die Bestellung % ist noch nicht bestellt oder storniert', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.company_id := coalesce(NEW.company_id, o.company_id);
      IF o.company_id IS NOT NULL AND NEW.company_id <> o.company_id THEN
        RAISE EXCEPTION 'Die Bestellung gehört zu einem anderen Unternehmen' USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.project_id := coalesce(NEW.project_id, o.project_id);
    END IF;
    -- Doppelt erfasst? (gleiche Rechnungsnummer beim selben Lieferanten)
    SELECT number INTO dup FROM vendor_bills
    WHERE NEW.vendor_ref IS NOT NULL AND partner_id = NEW.partner_id AND lower(vendor_ref) = lower(NEW.vendor_ref) AND state <> 'cancelled' AND active
      AND id IS DISTINCT FROM NEW.id LIMIT 1;
    IF dup IS NOT NULL AND NEW.active THEN
      RAISE EXCEPTION 'Diese Rechnung des Lieferanten ist schon als % erfasst', dup USING ERRCODE = 'KR409', HINT = 'vendorRef';
    END IF;
    IF NEW.invoice_date > current_date + 1 THEN
      RAISE EXCEPTION 'Das Rechnungsdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
    END IF;
    IF NEW.invoice_date IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date) THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id THEN NEW.reverse_charge := NEW.reverse_charge OR coalesce(p.reverse_charge, false); END IF;
      IF NEW.due_date IS NULL OR (TG_OP = 'UPDATE' AND NEW.due_date IS NOT DISTINCT FROM OLD.due_date) THEN
        NEW.due_date := NEW.invoice_date + coalesce(p.payment_term_days, 30);
      END IF;
    END IF;
    IF NEW.due_date < NEW.invoice_date THEN
      RAISE EXCEPTION 'Die Fälligkeit liegt vor dem Rechnungsdatum' USING ERRCODE = 'KR400', HINT = 'dueDate';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'approved'), ('approved', 'draft'), ('approved', 'paid'), ('paid', 'approved'),
        ('draft', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'approved' AND OLD.state = 'draft' THEN
      IF NEW.partner_id IS NULL THEN
        RAISE EXCEPTION 'Bitte den Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'partnerId';
      END IF;
      IF NEW.vendor_ref IS NULL THEN
        RAISE EXCEPTION 'Bitte die Rechnungsnummer des Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'vendorRef';
      END IF;
      IF NEW.invoice_date IS NULL THEN
        RAISE EXCEPTION 'Bitte das Rechnungsdatum eintragen' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM vendor_bill_lines WHERE bill_id = NEW.id AND active) THEN
        RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.match_state = 'deviation' AND nullif(btrim(NEW.deviation_note), '') IS NULL THEN
        RAISE EXCEPTION 'Die Rechnung weicht von Bestellung oder Wareneingang ab – bitte begründen, warum sie trotzdem stimmt'
          USING ERRCODE = 'KR400', HINT = 'deviationNote';
      END IF;
      -- Freigabegrenze und Vier-Augen-Prinzip wie bei Bestellungen (ab der Schwelle des Unternehmens)
      PERFORM kraken_check_approval(NEW.company_id, NEW.amount_untaxed, NEW.updated_by, NEW.created_by, 'Eine Eingangsrechnung');
      NEW.approved_by := NEW.updated_by;
      NEW.approved_at := now();
    END IF;
    IF NEW.state = 'draft' THEN
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
    IF NEW.state = 'paid' THEN
      NEW.paid_at := coalesce(NEW.paid_at, current_date);
    ELSIF OLD.state = 'paid' THEN
      NEW.paid_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Eingangsrechnung per Kontoumsatz bezahlt: Betrag muss passen
CREATE OR REPLACE FUNCTION vendor_bill_bank_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(OLD.bank_line_id); END IF;
  IF NEW.bank_line_id IS NOT NULL AND NEW.bank_line_id IS DISTINCT FROM OLD.bank_line_id THEN PERFORM bank_line_refresh(NEW.bank_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_bank_changed AFTER UPDATE OF bank_line_id, state ON vendor_bills FOR EACH ROW EXECUTE FUNCTION vendor_bill_bank_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vendor_bill_bank_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bl bank_statement_lines;
  v_other numeric;
BEGIN
  IF NEW.bank_line_id IS NULL OR NEW.bank_line_id IS NOT DISTINCT FROM OLD.bank_line_id THEN RETURN NEW; END IF;
  SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
  IF bl.amount > 0 THEN
    RAISE EXCEPTION 'Eine Gutschrift auf dem Konto bezahlt keine Eingangsrechnung' USING ERRCODE = 'KR409';
  END IF;
  IF bl.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'Kontoumsatz und Eingangsrechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state NOT IN ('approved', 'paid') THEN
    RAISE EXCEPTION 'Nur freigegebene Eingangsrechnungen werden bezahlt' USING ERRCODE = 'KR409';
  END IF;
  SELECT coalesce(sum(amount_total), 0) INTO v_other FROM vendor_bills WHERE bank_line_id = NEW.bank_line_id AND id <> NEW.id AND state = 'paid';
  IF v_other + NEW.amount_total > abs(bl.amount) + 0.005 THEN
    RAISE EXCEPTION 'Die Abbuchung (% €) reicht nicht für diese Eingangsrechnung', to_char(abs(bl.amount) - v_other, 'FM999G999G990D00') USING ERRCODE = 'KR409';
  END IF;
  NEW.state := 'paid';
  NEW.paid_at := bl.booking_date;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_bank_check BEFORE UPDATE OF bank_line_id ON vendor_bills FOR EACH ROW EXECUTE FUNCTION vendor_bill_bank_check();
--> statement-breakpoint

/* ───────────── E-Mail-Ausgang: neue Mails wecken den Versand ───────────── */

CREATE OR REPLACE FUNCTION mail_outbox_queued() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_mail', 'outbox');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER mail_outbox_queued AFTER INSERT ON mail_outbox FOR EACH ROW EXECUTE FUNCTION mail_outbox_queued();
--> statement-breakpoint

/* ───────────── Aufmaß: Position muss zum Auftrag gehören ───────────── */

CREATE OR REPLACE FUNCTION measurement_line_order_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_order int;
  v_line_order int;
BEGIN
  IF NEW.order_line_id IS NULL THEN RETURN NEW; END IF;
  SELECT order_id INTO v_order FROM measurements WHERE id = NEW.measurement_id;
  SELECT order_id INTO v_line_order FROM sale_order_lines WHERE id = NEW.order_line_id;
  IF v_line_order IS DISTINCT FROM v_order THEN
    RAISE EXCEPTION 'Die Auftragsposition gehört nicht zum Auftrag dieses Aufmaßes' USING ERRCODE = 'KR400', HINT = 'orderLineId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER measurement_line_order_check BEFORE INSERT OR UPDATE OF order_line_id, measurement_id ON measurement_lines
  FOR EACH ROW EXECUTE FUNCTION measurement_line_order_check();
--> statement-breakpoint

/* ───────────── Aufmaßblatt: Zuordnung folgt der Aufgabe ───────────── */

CREATE OR REPLACE FUNCTION measurement_sheet_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t tasks;
  o sale_orders;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'done' THEN
      RAISE EXCEPTION 'Das Aufmaßblatt % ist schon ins Aufmaß übernommen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND NEW.state = 'done' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['note', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Das Aufmaßblatt % ist übernommen und gesperrt', OLD.number USING ERRCODE = 'KR409';
  END IF;
  -- Aufgabe → Projekt → Auftrag und Kunde
  IF NEW.task_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.task_id IS DISTINCT FROM OLD.task_id) THEN
    SELECT * INTO t FROM tasks WHERE id = NEW.task_id;
    NEW.project_id := coalesce(t.project_id, NEW.project_id);
    NEW.voucher_number := coalesce(t.voucher_number, NEW.voucher_number);
  END IF;
  IF NEW.order_id IS NULL AND NEW.project_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.task_id IS DISTINCT FROM OLD.task_id OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    SELECT * INTO o FROM sale_orders WHERE project_id = NEW.project_id AND state IN ('confirmed', 'done') ORDER BY state = 'confirmed' DESC, id DESC LIMIT 1;
    NEW.order_id := o.id;
  END IF;
  IF NEW.order_id IS NOT NULL THEN
    SELECT * INTO o FROM sale_orders WHERE id = NEW.order_id;
    NEW.partner_id := o.partner_id;
    NEW.project_id := coalesce(NEW.project_id, o.project_id);
    IF o.company_id IS DISTINCT FROM NEW.company_id AND NEW.company_id IS NOT NULL THEN
      RAISE EXCEPTION 'Der Auftrag % gehört zu einem anderen Unternehmen', o.number USING ERRCODE = 'KR400', HINT = 'orderId';
    END IF;
  END IF;
  IF NEW.state IN ('new', 'assigned') THEN
    NEW.state := CASE WHEN NEW.order_id IS NOT NULL THEN 'assigned' ELSE 'new' END;
  END IF;
  IF NEW.state = 'done' AND NEW.measurement_id IS NULL THEN
    RAISE EXCEPTION 'Übernommen heißt: in ein Aufmaß' USING ERRCODE = 'KR400';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER measurement_sheet_guard BEFORE INSERT OR UPDATE OR DELETE ON measurement_sheets FOR EACH ROW EXECUTE FUNCTION measurement_sheet_guard();
--> statement-breakpoint

/* ───────────── Ereignisse für Node-RED, Rechte, Nummernkreis, Bestand ───────────── */

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('invoice_payment');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON measurement_sheets FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('measurement_sheet');
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('measurement_sheet', 'Aufmaßblatt', 'AB-', 5, 1)
  ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'invoice_payment.read', 'invoice_payment.create', 'invoice_payment.delete',
    'bank_statement.read', 'bank_statement.create', 'bank_statement.delete', 'bank_statement_line.read', 'bank_statement_line.write',
    'measurement_sheet.read', 'measurement_sheet.create', 'measurement_sheet.write', 'measurement_sheet.delete', 'mail_outbox.read']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
-- Bestand: „als bezahlt markierte“ Rechnungen bekommen eine Zahlung, alle anderen ihren offenen Betrag
UPDATE invoices SET amount_residual = amount_total WHERE state IN ('posted', 'paid');
--> statement-breakpoint
INSERT INTO invoice_payments (invoice_id, date, amount, note, company_id)
  SELECT id, coalesce(paid_at, invoice_date), amount_total, 'übernommen (vor der Zahlungserfassung als bezahlt markiert)', company_id
  FROM invoices WHERE kind = 'invoice' AND state = 'paid' AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = invoices.id);
--> statement-breakpoint
SELECT invoice_payment_refresh(id) FROM invoices WHERE state <> 'draft';
--> statement-breakpoint
