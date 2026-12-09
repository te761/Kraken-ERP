-- Teilzahlungen an Lieferanten: Eingangsrechnungen werden über einzelne Zahlungen bezahlt (wie Rechnungen an Kunden).
--   vendor_bill_payments  je Zahlung Tag, Betrag, Skonto/Abzug, Kontoumsatz; Rückbuchung nach der DATEV-Übergabe
--   vendor_bills          amount_paid (Summe der Zahlungen), discount (Summe Skonto/Abzug), amount_residual (offen);
--                         „bezahlt“ setzt die Datenbank, sobald nichts mehr offen ist, „bezahlt am“ = Tag der letzten Zahlung
--   DATEV-Zahlungsexport  je Zahlung (datev_payment_items kind = 'vendor_payment'), nicht mehr je Rechnung
-- Vorhandene bezahlte Eingangsrechnungen bekommen eine Zahlung über den bisherigen Betrag (samt Kontoumsatz und DATEV-Vermerk).
--
-- Vorzeichen: Zahlungen tragen das Vorzeichen der Rechnung (Gutschrift des Lieferanten = negativ, also Erstattung negativ);
-- positiv heißt Geld geht hinaus. Eine Rückbuchung hat das umgekehrte Vorzeichen der Zahlung, die sie aufhebt.

CREATE TABLE vendor_bill_payments (
  id serial PRIMARY KEY,
  bill_id integer NOT NULL REFERENCES vendor_bills(id),
  date date NOT NULL,
  amount numeric(14,2) NOT NULL DEFAULT 0,
  discount numeric(14,2) NOT NULL DEFAULT 0,
  bank_line_id integer REFERENCES bank_statement_lines(id),
  note varchar(300),
  reversal_of_id integer REFERENCES vendor_bill_payments(id),
  company_id integer REFERENCES companies(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer
);
--> statement-breakpoint
CREATE INDEX vendor_bill_payments_bill_idx ON vendor_bill_payments (bill_id);
--> statement-breakpoint
CREATE INDEX vendor_bill_payments_bank_idx ON vendor_bill_payments (bank_line_id);
--> statement-breakpoint
CREATE UNIQUE INDEX vendor_bill_payments_reversal_uq ON vendor_bill_payments (reversal_of_id);
--> statement-breakpoint

-- Bisherige Zahlungen übernehmen (vor den Triggern: Beträge und Kontoumsätze sind schon geprüft und zugeordnet)
INSERT INTO vendor_bill_payments (bill_id, date, amount, discount, bank_line_id, note, company_id, created_at, created_by, updated_at, updated_by)
SELECT id, coalesce(paid_at, updated_at::date), amount_total - discount, discount, bank_line_id, 'übernommen (bezahlt vor Teilzahlungen)', company_id,
       updated_at, updated_by, updated_at, updated_by
FROM vendor_bills WHERE state = 'paid' AND amount_total <> 0
ORDER BY id;
--> statement-breakpoint

-- DATEV-Vermerke: aus „Rechnung bezahlt“ wird „diese Zahlung übergeben“
ALTER TABLE datev_payment_items DROP CONSTRAINT datev_payment_items_kind_ck;
--> statement-breakpoint
ALTER TABLE datev_payment_items DISABLE TRIGGER USER;
--> statement-breakpoint
UPDATE datev_payment_items x SET kind = 'vendor_payment', ref_id = p.id
FROM vendor_bill_payments p WHERE x.kind = 'vendor_bill' AND p.bill_id = x.ref_id;
--> statement-breakpoint
DELETE FROM datev_payment_items WHERE kind = 'vendor_bill';
--> statement-breakpoint
ALTER TABLE datev_payment_items ENABLE TRIGGER USER;
--> statement-breakpoint
ALTER TABLE datev_payment_items ADD CONSTRAINT datev_payment_items_kind_ck CHECK (kind IN ('invoice_payment', 'vendor_payment'));
--> statement-breakpoint

-- Der Kontoumsatz hängt jetzt an der Zahlung
DROP TRIGGER IF EXISTS vendor_bill_bank_check ON vendor_bills;
--> statement-breakpoint
DROP TRIGGER IF EXISTS vendor_bill_bank_changed ON vendor_bills;
--> statement-breakpoint
DROP TRIGGER IF EXISTS datev_payment_locked ON vendor_bills;
--> statement-breakpoint
DROP FUNCTION IF EXISTS vendor_bill_bank_check();
--> statement-breakpoint
DROP FUNCTION IF EXISTS vendor_bill_bank_changed();
--> statement-breakpoint
ALTER TABLE vendor_bills DROP COLUMN bank_line_id;
--> statement-breakpoint
ALTER TABLE vendor_bills ADD COLUMN amount_paid numeric(14,2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE vendor_bills ADD COLUMN amount_residual numeric(14,2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE vendor_bills DISABLE TRIGGER USER;
--> statement-breakpoint
UPDATE vendor_bills b SET amount_paid = coalesce((SELECT sum(p.amount) FROM vendor_bill_payments p WHERE p.bill_id = b.id), 0);
--> statement-breakpoint
UPDATE vendor_bills SET amount_residual = amount_total - amount_paid - discount;
--> statement-breakpoint
ALTER TABLE vendor_bills ENABLE TRIGGER USER;
--> statement-breakpoint

/* ───────────── Eingangsrechnung: Zahlungsfelder pflegt nur die Datenbank ───────────── */

CREATE OR REPLACE FUNCTION vendor_bill_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o purchase_orders;
  p partners;
  dup text;
  by_payments boolean := coalesce(current_setting('kraken.vendor_payment', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Eingangsrechnung % ist freigegeben – bitte zurücknehmen oder stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'paid_at', 'amount_paid', 'amount_residual', 'discount', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
    END IF;
    NEW.amount_paid := 0;
    NEW.discount := 0;
    NEW.paid_at := NULL;
  ELSIF NOT by_payments AND (NEW.amount_paid, NEW.discount) IS DISTINCT FROM (OLD.amount_paid, OLD.discount) THEN
    RAISE EXCEPTION 'Gezahlter Betrag und Skonto ergeben sich aus den Zahlungen – bitte „Zahlung erfassen“' USING ERRCODE = 'KR409';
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
    IF NEW.invoice_date IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.due_date IS NULL OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date) THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id THEN NEW.reverse_charge := NEW.reverse_charge OR coalesce(p.reverse_charge, false); END IF;
      -- Neu berechnet wird nur eine leere oder selbst berechnete Fälligkeit; eine von Hand eingetragene bleibt stehen
      IF NEW.due_date IS NULL OR (TG_OP = 'UPDATE' AND NEW.due_date IS NOT DISTINCT FROM OLD.due_date
          AND (OLD.invoice_date IS NULL OR OLD.due_date = OLD.invoice_date
               + coalesce((SELECT payment_term_days FROM partners WHERE id = OLD.partner_id), 30))) THEN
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
    -- „bezahlt“ folgt aus den Zahlungen; nur eine Rechnung über 0 € wird von Hand als bezahlt markiert
    IF (OLD.state, NEW.state) IN (('approved', 'paid'), ('paid', 'approved')) AND NOT by_payments AND NEW.amount_total <> 0 THEN
      RAISE EXCEPTION 'Bezahlt ist eine Eingangsrechnung durch ihre Zahlungen – bitte „Zahlung erfassen“ bzw. die Zahlung zurücknehmen' USING ERRCODE = 'KR409';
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
      -- Nach der DATEV-Übergabe nicht mehr zurück in die Prüfung: Das Steuerbüro hätte die alten Beträge (Logikprüfung 6)
      IF OLD.state = 'approved' AND EXISTS (SELECT 1 FROM datev_doc_exports x WHERE x.model = 'vendor_bill' AND x.record_id = NEW.id) THEN
        RAISE EXCEPTION 'Eingangsrechnung % ist schon an DATEV übergeben – Korrekturen bitte als Gutschrift des Lieferanten (negative Eingangsrechnung) oder als weitere Rechnung erfassen', NEW.number
          USING ERRCODE = 'KR409';
      END IF;
      IF EXISTS (SELECT 1 FROM vendor_bill_payments WHERE bill_id = NEW.id) THEN
        RAISE EXCEPTION 'Zur Eingangsrechnung % gibt es schon Zahlungen – bitte zuerst die Zahlungen zurücknehmen', NEW.number USING ERRCODE = 'KR409';
      END IF;
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
    IF NEW.state = 'paid' THEN
      NEW.paid_at := coalesce(NEW.paid_at, current_date);
    ELSIF OLD.state = 'paid' THEN
      NEW.paid_at := NULL;
    END IF;
  END IF;
  NEW.amount_residual := NEW.amount_total - NEW.amount_paid - NEW.discount;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* ───────────── Zahlungen an Lieferanten ───────────── */

CREATE OR REPLACE FUNCTION vendor_bill_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  bl bank_statement_lines;
  orig vendor_bill_payments;
  s int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM vendor_bill_payments WHERE reversal_of_id = OLD.id) THEN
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

  SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id FOR UPDATE;
  IF b.state NOT IN ('approved', 'paid') THEN
    RAISE EXCEPTION 'Zahlungen gibt es nur zu freigegebenen Eingangsrechnungen' USING ERRCODE = 'KR409';
  END IF;
  NEW.company_id := b.company_id;
  NEW.amount := round(coalesce(NEW.amount, 0), 2);
  NEW.discount := round(coalesce(NEW.discount, 0), 2);

  IF NEW.reversal_of_id IS NOT NULL THEN
    -- Rückbuchung: hebt genau eine Zahlung derselben Rechnung vollständig auf
    SELECT * INTO orig FROM vendor_bill_payments WHERE id = NEW.reversal_of_id FOR UPDATE;
    IF NOT FOUND OR orig.bill_id <> NEW.bill_id OR orig.reversal_of_id IS NOT NULL THEN
      RAISE EXCEPTION 'Rückbuchung passt nicht zur Zahlung' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.amount <> -orig.amount OR NEW.discount <> -orig.discount THEN
      RAISE EXCEPTION 'Eine Rückbuchung hebt die ganze Zahlung auf (% €)', to_char(abs(orig.amount), 'FM999G999G990D00') USING ERRCODE = 'KR409';
    END IF;
    IF NEW.date < orig.date THEN
      RAISE EXCEPTION 'Die Rückbuchung liegt vor der Zahlung' USING ERRCODE = 'KR409';
    END IF;
  ELSE
    IF b.amount_total = 0 THEN
      RAISE EXCEPTION 'Die Rechnung lautet über 0 € – es gibt nichts zu zahlen' USING ERRCODE = 'KR409';
    END IF;
    s := CASE WHEN b.amount_total < 0 THEN -1 ELSE 1 END;
    IF NEW.discount < 0 OR (NEW.discount > 0 AND s < 0) THEN
      RAISE EXCEPTION 'Skonto/Abzug gibt es nur bei Rechnungen (nicht bei Gutschriften) und nicht negativ' USING ERRCODE = 'KR400', HINT = 'discount';
    END IF;
    IF s * NEW.amount < 0 THEN
      RAISE EXCEPTION 'Der Betrag geht in die falsche Richtung (Zahlung an den Lieferanten bzw. Erstattung einer Gutschrift)' USING ERRCODE = 'KR400', HINT = 'amount';
    END IF;
    IF NEW.amount = 0 AND NEW.discount = 0 THEN
      RAISE EXCEPTION 'Bitte den gezahlten Betrag eintragen' USING ERRCODE = 'KR400', HINT = 'amount';
    END IF;
    IF s * (NEW.amount + NEW.discount) > s * b.amount_residual + 0.005 THEN
      RAISE EXCEPTION 'Offen sind nur noch % € – die Zahlung ist höher', to_char(abs(b.amount_residual), 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    -- etwas muss gezahlt werden: Skonto/Abzug insgesamt kleiner als der Rechnungsbetrag (Logikprüfung 7)
    IF NEW.discount > 0 AND b.discount + NEW.discount >= b.amount_total THEN
      RAISE EXCEPTION 'Skonto/Abzug (% €) muss kleiner sein als der Rechnungsbetrag', to_char(b.discount + NEW.discount, 'FM999G999G990D00')
        USING ERRCODE = 'KR400', HINT = 'discount';
    END IF;
  END IF;

  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
    IF bl.company_id IS DISTINCT FROM b.company_id THEN
      RAISE EXCEPTION 'Kontoumsatz und Eingangsrechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.amount = 0 THEN
      RAISE EXCEPTION 'Ohne gezahlten Betrag gehört die Zahlung zu keinem Kontoumsatz' USING ERRCODE = 'KR409';
    END IF;
    -- Zahlung an den Lieferanten = Abbuchung; Erstattung (Gutschrift) oder Rückbuchung einer Zahlung = Gutschrift auf dem Konto
    IF (NEW.amount > 0) <> (bl.amount < 0) THEN
      RAISE EXCEPTION '%', CASE WHEN NEW.amount > 0 THEN 'Eine Gutschrift auf dem Konto bezahlt keine Eingangsrechnung'
                                ELSE 'Erstattungen und Rückbuchungen von Lieferanten sind Gutschriften auf dem Konto' END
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

-- Gezahlt, Skonto, Status und „bezahlt am“ der Eingangsrechnung aus ihren Zahlungen
CREATE OR REPLACE FUNCTION vendor_bill_payment_refresh(p_bill int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_paid numeric;
  v_disc numeric;
  v_last date;
  b vendor_bills;
  v_state text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT coalesce(sum(amount), 0), coalesce(sum(discount), 0) INTO v_paid, v_disc FROM vendor_bill_payments WHERE bill_id = p_bill;
  -- letzte Zahlung, die nicht zurückgebucht ist
  SELECT max(p.date) INTO v_last FROM vendor_bill_payments p
  WHERE p.bill_id = p_bill AND p.reversal_of_id IS NULL AND NOT EXISTS (SELECT 1 FROM vendor_bill_payments r WHERE r.reversal_of_id = p.id);
  v_state := CASE WHEN b.state NOT IN ('approved', 'paid') OR b.amount_total = 0 THEN b.state
                  WHEN abs(b.amount_total - v_paid - v_disc) < 0.005 THEN 'paid'
                  ELSE 'approved' END;
  PERFORM set_config('kraken.vendor_payment', 'on', true);
  UPDATE vendor_bills SET amount_paid = v_paid, discount = v_disc, state = v_state,
         paid_at = CASE WHEN v_state = 'paid' THEN coalesce(v_last, paid_at) ELSE NULL END
  WHERE id = p_bill;
  PERFORM set_config('kraken.vendor_payment', '', true);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vendor_bill_payment_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r vendor_bill_payments := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
BEGIN
  PERFORM vendor_bill_payment_refresh(r.bill_id);
  IF r.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(r.bank_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- Zugeordnet am Kontoumsatz: Kundenzahlungen (samt Mahngebühren) und Lieferantenzahlungen
CREATE OR REPLACE FUNCTION bank_line_refresh(lid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT coalesce((SELECT sum(abs(amount + fee)) FROM invoice_payments WHERE bank_line_id = lid), 0)
       + coalesce((SELECT sum(abs(amount)) FROM vendor_bill_payments WHERE bank_line_id = lid), 0)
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

-- An DATEV übergebene Zahlungen bleiben stehen (Rückbuchung statt Löschen)
CREATE OR REPLACE FUNCTION datev_payment_locked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'invoice_payments' THEN
    IF EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'invoice_payment' AND ref_id = OLD.id) THEN
      RAISE EXCEPTION 'Die Zahlung wurde schon an DATEV übergeben und bleibt stehen – „Zahlung zurücknehmen“ bucht sie zurück (Gegenbuchung im nächsten Zahlungsexport)' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'vendor_bill_payments' THEN
    IF EXISTS (SELECT 1 FROM datev_payment_items WHERE kind = 'vendor_payment' AND ref_id = OLD.id) THEN
      RAISE EXCEPTION 'Die Zahlung wurde schon an DATEV übergeben und bleibt stehen – „Zahlung zurücknehmen“ an der Zahlung bucht sie zurück (Gegenbuchung im nächsten Zahlungsexport)' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER vendor_bill_payment_guard BEFORE INSERT OR UPDATE OR DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION vendor_bill_payment_guard();
--> statement-breakpoint
CREATE TRIGGER datev_payment_locked BEFORE DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION datev_payment_locked();
--> statement-breakpoint
CREATE TRIGGER vendor_bill_payment_changed AFTER INSERT OR DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION vendor_bill_payment_changed();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vendor_bill_payment');
--> statement-breakpoint

-- Rechte: wer Eingangsrechnungen sieht, sieht ihre Zahlungen; wer sie bearbeitet, erfasst und nimmt Zahlungen zurück
UPDATE roles SET permissions = permissions || ARRAY['vendor_bill_payment.read', 'vendor_bill_payment.create', 'vendor_bill_payment.delete']
WHERE permissions @> ARRAY['vendor_bill.write'] AND NOT permissions @> ARRAY['vendor_bill_payment.read'];
--> statement-breakpoint
UPDATE roles SET permissions = permissions || ARRAY['vendor_bill_payment.read']
WHERE permissions @> ARRAY['vendor_bill.read'] AND NOT permissions @> ARRAY['vendor_bill_payment.read'];
