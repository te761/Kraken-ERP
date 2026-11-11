/* SEPA-Basislastschrift: Zahlart und Mandat am Kunden, Einzugsläufe (pain.008) über fällige Rechnungen,
   jährliche Preisanpassung an Serviceverträgen. Regeln in der Datenbank, Dateien und Zahlungen macht der Server. */

ALTER TABLE partners ADD CONSTRAINT partners_payment_method_ck CHECK (payment_method IN ('transfer', 'debit'));
--> statement-breakpoint
ALTER TABLE invoices ADD CONSTRAINT invoices_payment_method_ck CHECK (payment_method IN ('transfer', 'debit'));
--> statement-breakpoint
ALTER TABLE debit_runs ADD CONSTRAINT debit_runs_state_ck CHECK (state IN ('draft', 'done'));
--> statement-breakpoint
ALTER TABLE service_contracts ADD CONSTRAINT service_contracts_price_adjust_ck
  CHECK (price_adjust_percent IS NULL OR (price_adjust_percent > -50 AND price_adjust_percent < 50));
--> statement-breakpoint

/* Kunde: Lastschrift nur mit vollständigem Mandat; das Konto muss zum Kunden gehören */
CREATE OR REPLACE FUNCTION partner_mandate_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_method = 'debit' THEN
    IF NEW.mandate_ref IS NULL OR btrim(NEW.mandate_ref) = '' THEN
      RAISE EXCEPTION 'Für die Lastschrift fehlt die Mandatsreferenz' USING ERRCODE = 'KR400', HINT = 'mandateRef';
    END IF;
    IF NEW.mandate_date IS NULL THEN
      RAISE EXCEPTION 'Für die Lastschrift fehlt das Unterschriftsdatum des Mandats' USING ERRCODE = 'KR400', HINT = 'mandateDate';
    END IF;
    IF NEW.mandate_date > current_date THEN
      RAISE EXCEPTION 'Das Mandat kann nicht in der Zukunft unterschrieben sein' USING ERRCODE = 'KR400', HINT = 'mandateDate';
    END IF;
    IF NEW.mandate_bank_id IS NULL AND NOT EXISTS (SELECT 1 FROM partner_banks b WHERE b.partner_id = NEW.id AND b.active) THEN
      RAISE EXCEPTION 'Für die Lastschrift fehlt ein Bankkonto (IBAN) beim Kunden' USING ERRCODE = 'KR400', HINT = 'mandateBankId';
    END IF;
  END IF;
  IF NEW.mandate_bank_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM partner_banks b WHERE b.id = NEW.mandate_bank_id AND b.partner_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Das Konto gehört nicht zu diesem Kontakt' USING ERRCODE = 'KR400', HINT = 'mandateBankId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER partner_mandate_guard BEFORE INSERT OR UPDATE OF payment_method, mandate_ref, mandate_date, mandate_bank_id
  ON partners FOR EACH ROW EXECUTE FUNCTION partner_mandate_guard();
--> statement-breakpoint

/* Rechnung übernimmt die Zahlart des Kunden beim Anlegen (im Entwurf änderbar) */
CREATE OR REPLACE FUNCTION invoice_payment_method_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_method = 'transfer' AND NEW.kind = 'invoice' THEN
    SELECT p.payment_method INTO NEW.payment_method FROM partners p WHERE p.id = NEW.partner_id;
    NEW.payment_method := coalesce(NEW.payment_method, 'transfer');
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_payment_method_default BEFORE INSERT ON invoices
  FOR EACH ROW EXECUTE FUNCTION invoice_payment_method_default();
--> statement-breakpoint

/* Einzugslauf: Nummer LL-, nach „verbucht“ unveränderlich; Zeilen nur im Entwurf änderbar */
CREATE OR REPLACE FUNCTION debit_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND NEW.state = 'done'
     AND (NEW.execution_date <> OLD.execution_date OR coalesce(NEW.notes, '') <> coalesce(OLD.notes, '')
          OR NEW.amount_total <> OLD.amount_total OR NEW.line_count <> OLD.line_count OR NEW.company_id <> OLD.company_id) THEN
    RAISE EXCEPTION 'Der Lauf ist verbucht und kann nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND NEW.state = 'draft' THEN
    RAISE EXCEPTION 'Ein verbuchter Lauf kann nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.execution_date < current_date AND NEW.state = 'draft' AND (TG_OP = 'INSERT' OR NEW.execution_date <> OLD.execution_date) THEN
    RAISE EXCEPTION 'Der Einzugstag kann nicht in der Vergangenheit liegen' USING ERRCODE = 'KR400', HINT = 'executionDate';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER debit_run_guard BEFORE INSERT OR UPDATE ON debit_runs FOR EACH ROW EXECUTE FUNCTION debit_run_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION debit_run_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
BEGIN
  SELECT state INTO v_state FROM debit_runs WHERE id = coalesce(NEW.run_id, OLD.run_id);
  IF v_state = 'done' THEN
    RAISE EXCEPTION 'Der Lauf ist verbucht – Zeilen können nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
--> statement-breakpoint
CREATE TRIGGER debit_run_line_guard BEFORE INSERT OR UPDATE OR DELETE ON debit_run_lines FOR EACH ROW EXECUTE FUNCTION debit_run_line_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION debit_run_lines_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_run int := coalesce(NEW.run_id, OLD.run_id);
BEGIN
  UPDATE debit_runs r
  SET amount_total = coalesce((SELECT sum(l.amount) FROM debit_run_lines l WHERE l.run_id = v_run), 0),
      line_count = coalesce((SELECT count(*) FROM debit_run_lines l WHERE l.run_id = v_run), 0),
      updated_at = now()
  WHERE r.id = v_run AND r.state = 'draft';
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER debit_run_lines_changed AFTER INSERT OR UPDATE OR DELETE ON debit_run_lines
  FOR EACH ROW EXECUTE FUNCTION debit_run_lines_changed();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON debit_runs FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('debit_run');
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('debit_run', 'Lastschrift-Lauf', 'LL-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* Rollen: Faktura pflegt Mandate und Läufe */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['debit_run.write', 'debit_run.create', 'debit_run.delete']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['debit_run.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
