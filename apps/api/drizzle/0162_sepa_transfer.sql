/* SEPA-Überweisung an Lieferanten: Zahlungsläufe über fällige, freigegebene Eingangsrechnungen mit pain.001-Datei für die Bank.
   - payment_runs        Lauf (Nummer UL-…): Ausführungstag, „fällig bis“ (bis zum nächsten Lauf), Summe, Skonto, Datei
   - payment_run_lines   je Eingangsrechnung eine Überweisung: Betrag, genutztes Skonto, Konto des Lieferanten, Verwendungszweck
   - vendor_bill_payments.payment_run_line_id   die Zahlung, die der Lauf beim Verbuchen anlegt. Der Kontoumsatz (Bankabgleich)
     belegt sie nur: verknüpfen oder lösen, die Zahlung selbst bleibt – wie bei den Einzügen eines Lastschrift-Laufs.
   Regeln in der Datenbank; Datei und Zahlungen erzeugt der Server (billing/transfer.ts). */

CREATE TABLE payment_runs (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  state varchar(10) NOT NULL DEFAULT 'draft',
  cancel_reason varchar(300),
  execution_date date NOT NULL,
  due_until date NOT NULL,
  amount_total numeric(14,2) NOT NULL DEFAULT 0,
  discount_total numeric(14,2) NOT NULL DEFAULT 0,
  line_count integer NOT NULL DEFAULT 0,
  file_id integer REFERENCES attachments(id),
  notes text,
  company_id integer NOT NULL REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT payment_runs_state_ck CHECK (state IN ('draft', 'done', 'cancelled')),
  CONSTRAINT payment_runs_due_ck CHECK (due_until >= execution_date)
);
--> statement-breakpoint
CREATE INDEX payment_runs_state_idx ON payment_runs (state);
--> statement-breakpoint
CREATE INDEX payment_runs_file_idx ON payment_runs (file_id);
--> statement-breakpoint
CREATE INDEX payment_runs_company_idx ON payment_runs (company_id);
--> statement-breakpoint
CREATE TABLE payment_run_lines (
  id serial PRIMARY KEY,
  run_id integer NOT NULL REFERENCES payment_runs(id) ON DELETE CASCADE,
  bill_id integer NOT NULL REFERENCES vendor_bills(id),
  partner_id integer NOT NULL REFERENCES partners(id),
  amount numeric(14,2) NOT NULL DEFAULT 0,
  discount numeric(14,2) NOT NULL DEFAULT 0,
  iban varchar(34) NOT NULL,
  bic varchar(11),
  account_holder varchar(70) NOT NULL,
  remittance varchar(140) NOT NULL,
  company_id integer REFERENCES companies(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT payment_run_lines_amount_ck CHECK (amount > 0 AND discount >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX payment_run_lines_uq ON payment_run_lines (run_id, bill_id);
--> statement-breakpoint
CREATE INDEX payment_run_lines_bill_idx ON payment_run_lines (bill_id);
--> statement-breakpoint
CREATE INDEX payment_run_lines_partner_idx ON payment_run_lines (partner_id);
--> statement-breakpoint
ALTER TABLE vendor_bill_payments ADD COLUMN payment_run_line_id integer REFERENCES payment_run_lines(id);
--> statement-breakpoint
-- je Laufzeile höchstens eine Zahlung (Rückbuchungen tragen den Verweis nicht)
CREATE UNIQUE INDEX vendor_bill_payments_run_line_uq ON vendor_bill_payments (payment_run_line_id) WHERE reversal_of_id IS NULL;
--> statement-breakpoint

/* Lauf: Ausführungstag nicht in der Vergangenheit und ein Bankarbeitstag (TARGET2); nach „verbucht“ unveränderlich */
CREATE OR REPLACE FUNCTION payment_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date := kraken_local_day(now());
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN
      RAISE EXCEPTION 'Ein verbuchter Zahlungslauf wird nicht gelöscht – „Lauf stornieren“ nimmt seine Zahlungen zurück' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state IN ('done', 'cancelled')
     AND (NEW.execution_date <> OLD.execution_date OR NEW.due_until <> OLD.due_until OR coalesce(NEW.notes, '') <> coalesce(OLD.notes, '')
          OR NEW.amount_total <> OLD.amount_total OR NEW.discount_total <> OLD.discount_total OR NEW.line_count <> OLD.line_count
          OR NEW.company_id <> OLD.company_id) THEN
    RAISE EXCEPTION 'Der Zahlungslauf ist verbucht und kann nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND NEW.state = 'draft' THEN
    RAISE EXCEPTION 'Ein verbuchter Zahlungslauf kann nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
    RAISE EXCEPTION 'Der Zahlungslauf ist storniert' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state = 'cancelled' AND (TG_OP = 'INSERT' OR OLD.state = 'draft') THEN
    RAISE EXCEPTION 'Nur verbuchte Läufe werden storniert – einen Entwurf einfach löschen' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.company_id <> NEW.company_id AND EXISTS (SELECT 1 FROM payment_run_lines WHERE run_id = NEW.id) THEN
    RAISE EXCEPTION 'Der Lauf hat schon Überweisungen – das Unternehmen bleibt' USING ERRCODE = 'KR409', HINT = 'companyId';
  END IF;
  IF NEW.state = 'draft' AND (TG_OP = 'INSERT' OR NEW.execution_date <> OLD.execution_date) THEN
    IF NEW.execution_date < today THEN
      RAISE EXCEPTION 'Der Ausführungstag kann nicht in der Vergangenheit liegen' USING ERRCODE = 'KR400', HINT = 'executionDate';
    END IF;
    IF NOT kraken_target_day(NEW.execution_date) THEN
      RAISE EXCEPTION 'Der % ist kein Bankarbeitstag (Wochenende oder TARGET-Feiertag) – nächster Bankarbeitstag: %',
        to_char(NEW.execution_date, 'DD.MM.YYYY'), to_char(kraken_next_target_day(NEW.execution_date - 1), 'DD.MM.YYYY')
        USING ERRCODE = 'KR400', HINT = 'executionDate';
    END IF;
  END IF;
  IF NEW.due_until < NEW.execution_date THEN
    RAISE EXCEPTION '„Fällig bis“ liegt vor dem Ausführungstag' USING ERRCODE = 'KR400', HINT = 'dueUntil';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'draft' AND NEW.state = 'done' AND NEW.execution_date < today THEN
    RAISE EXCEPTION 'Der Ausführungstag % ist vorbei – bitte einen neuen wählen', to_char(NEW.execution_date, 'DD.MM.YYYY')
      USING ERRCODE = 'KR400', HINT = 'executionDate';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payment_run_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_runs FOR EACH ROW EXECUTE FUNCTION payment_run_guard();
--> statement-breakpoint

/* Zeilen: nur im Entwurf; freigegebene, offene Rechnung desselben Unternehmens; höchstens in einem offenen Lauf */
CREATE OR REPLACE FUNCTION payment_run_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r payment_runs;
  b vendor_bills;
  other text;
BEGIN
  SELECT * INTO r FROM payment_runs WHERE id = coalesce(NEW.run_id, OLD.run_id);
  IF r.state IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'Der Zahlungslauf ist verbucht – Überweisungen können nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.run_id <> OLD.run_id OR NEW.bill_id <> OLD.bill_id) THEN
    RAISE EXCEPTION 'Lauf und Rechnung einer Überweisung bleiben – bitte die Zeile löschen und neu einsammeln' USING ERRCODE = 'KR409';
  END IF;
  SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id;
  IF b.company_id IS DISTINCT FROM r.company_id THEN
    RAISE EXCEPTION 'Die Eingangsrechnung % gehört zu einem anderen Unternehmen', b.number USING ERRCODE = 'KR409';
  END IF;
  NEW.company_id := r.company_id;
  NEW.partner_id := b.partner_id;
  IF TG_OP = 'INSERT' THEN
    IF b.state <> 'approved' OR b.amount_residual <= 0 THEN
      RAISE EXCEPTION 'Die Eingangsrechnung % ist nicht freigegeben oder nicht mehr offen', b.number USING ERRCODE = 'KR409';
    END IF;
    SELECT pr.number INTO other FROM payment_run_lines l JOIN payment_runs pr ON pr.id = l.run_id
    WHERE l.bill_id = NEW.bill_id AND pr.state = 'draft' AND pr.id <> NEW.run_id LIMIT 1;
    IF other IS NOT NULL THEN
      RAISE EXCEPTION 'Die Eingangsrechnung % ist schon im offenen Zahlungslauf %', b.number, other USING ERRCODE = 'KR409';
    END IF;
  END IF;
  IF NEW.amount + NEW.discount > b.amount_residual + 0.005 THEN
    RAISE EXCEPTION 'Offen sind bei % nur noch % €', b.number, to_char(b.amount_residual, 'FM999G999G990D00') USING ERRCODE = 'KR409', HINT = 'amount';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payment_run_line_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_run_lines FOR EACH ROW EXECUTE FUNCTION payment_run_line_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION payment_run_lines_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_run int := coalesce(NEW.run_id, OLD.run_id);
BEGIN
  UPDATE payment_runs r
  SET amount_total = coalesce((SELECT sum(l.amount) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      discount_total = coalesce((SELECT sum(l.discount) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      line_count = coalesce((SELECT count(*) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      updated_at = now()
  WHERE r.id = v_run AND r.state = 'draft';
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER payment_run_lines_changed AFTER INSERT OR UPDATE OR DELETE ON payment_run_lines
  FOR EACH ROW EXECUTE FUNCTION payment_run_lines_changed();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON payment_runs FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('payment_run');
--> statement-breakpoint

/* Zahlungen an Lieferanten: die Zahlung eines Zahlungslaufs belegt der Kontoumsatz nur (verknüpfen/lösen wie beim Lastschrift-Lauf) */
CREATE OR REPLACE FUNCTION public.vendor_bill_payment_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
    IF kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['note', 'updated_at', 'updated_by']) THEN
      RETURN NEW;
    END IF;
    -- Überweisung aus einem Zahlungslauf: der Kontoumsatz belegt sie nur – verknüpfen oder lösen, die Zahlung selbst bleibt
    IF OLD.payment_run_line_id IS NULL OR OLD.reversal_of_id IS NOT NULL
       OR NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['bank_line_id', 'note', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Zahlungen werden nicht geändert – bitte zurücknehmen und neu erfassen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.bank_line_id IS NULL OR NEW.bank_line_id IS NOT DISTINCT FROM OLD.bank_line_id THEN
      RETURN NEW;
    END IF;
    IF OLD.bank_line_id IS NOT NULL THEN
      RAISE EXCEPTION 'Die Überweisung ist schon mit einem Kontoumsatz verknüpft' USING ERRCODE = 'KR409';
    END IF;
    SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id;
  ELSE
    SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id FOR UPDATE;
    IF b.state NOT IN ('approved', 'paid') THEN
      RAISE EXCEPTION 'Zahlungen gibt es nur zu freigegebenen Eingangsrechnungen' USING ERRCODE = 'KR409';
    END IF;
    NEW.company_id := b.company_id;
    NEW.amount := round(coalesce(NEW.amount, 0), 2);
    NEW.discount := round(coalesce(NEW.discount, 0), 2);
    IF NEW.payment_run_line_id IS NOT NULL AND (NEW.reversal_of_id IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM payment_run_lines l WHERE l.id = NEW.payment_run_line_id AND l.bill_id = NEW.bill_id)) THEN
      RAISE EXCEPTION 'Die Zeile des Zahlungslaufs gehört nicht zu dieser Eingangsrechnung' USING ERRCODE = 'KR409';
    END IF;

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
  END IF;

  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
    IF bl.company_id IS DISTINCT FROM b.company_id THEN
      RAISE EXCEPTION 'Kontoumsatz und Eingangsrechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.amount = 0 THEN
      RAISE EXCEPTION 'Ohne gezahlten Betrag gehört die Zahlung zu keinem Kontoumsatz' USING ERRCODE = 'KR409';
    END IF;
    -- Zahlung an den Lieferanten = Abbuchung; Erstattung (Gutschrift) oder Rückbuchung einer Zahlung = Gutschrift auf dem Konto.
    -- In Gegenrichtung zum Umsatz nur zur Verrechnung – das prüft bank_line_net_check beim Abschluss der Transaktion
    IF bl.state = 'ignored' THEN
      RAISE EXCEPTION 'Der Umsatz ist als „ohne Beleg“ markiert' USING ERRCODE = 'KR409';
    END IF;
    IF (NEW.amount < 0) = (bl.amount > 0) AND bl.matched_amount + abs(NEW.amount) > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint

-- Überweisung mit dem Kontoumsatz verknüpft oder gelöst: beide Umsätze neu rechnen
CREATE OR REPLACE FUNCTION vendor_bill_payment_linked() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(OLD.bank_line_id); END IF;
  IF NEW.bank_line_id IS NOT NULL THEN PERFORM bank_line_refresh(NEW.bank_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_payment_linked AFTER UPDATE OF bank_line_id ON vendor_bill_payments
  FOR EACH ROW WHEN (OLD.bank_line_id IS DISTINCT FROM NEW.bank_line_id) EXECUTE FUNCTION vendor_bill_payment_linked();
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('payment_run', 'Zahlungslauf', 'UL-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* Rollen: Faktura stellt Zahlungsläufe zusammen und verbucht sie (wie Lastschrift-Läufe); Überweisungen entstehen nur durch
   „Fällige einsammeln“ (vor dem Verbuchen lässt sich eine löschen). Node-RED liest */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['payment_run.read', 'payment_run.write', 'payment_run.create', 'payment_run.delete',
    'payment_run_line.read', 'payment_run_line.delete']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['payment_run.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
