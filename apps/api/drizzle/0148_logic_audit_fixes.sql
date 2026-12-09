/* Korrekturen aus der Logik-Prüfung (Dezember 2026)

   1. Mahngebühren: Die Mahnschreiben verlangen Gebühren, gespeichert waren sie nirgends – die letzte Mahnung nannte nur
      ihre eigene Gebühr, und zahlte der Kunde den verlangten Betrag, lehnte Kraken die Zahlung als zu hoch ab.
      invoices.dunning_fees = verlangte Gebühren (jedes Schreiben addiert seine), dunning_fees_paid = eingegangene.
      invoice_payments.fee = der Teil einer Zahlung, der Mahngebühren begleicht (gleicher Geldfluss, nicht Teil des
      Rechnungsbetrags, keine Umsatzsteuer). Der Kontoumsatz zählt Betrag + Gebühr.
   2. Mehrmengen: Eine Auftragsposition wird insgesamt nie über die Auftragsmenge abgerechnet – bisher galt das nur, wenn
      schon eine andere Rechnung die Position enthielt (eine einzelne Rechnung durfte mehr, zwei Teilrechnungen nicht).
      Eine vereinbarte Mehrmenge (Nachtrag) zuerst am Auftrag eintragen. Mengen aus Aufmaßen sind weiter ausgenommen.
   3. Überstundenauszahlung: wer ausgezahlt bekommt, genehmigt bzw. lehnt nicht selbst ab (wie Urlaub und Spesen). */

ALTER TABLE "invoices" ADD COLUMN "dunning_fees" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "dunning_fees_paid" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_payments" ADD COLUMN "fee" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint

ALTER TABLE invoice_payments DROP CONSTRAINT invoice_payments_ck;
--> statement-breakpoint
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_ck CHECK (
  CASE WHEN reversal_of_id IS NULL
    THEN amount >= 0 AND writeoff >= 0 AND fee >= 0 AND amount + writeoff + fee > 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff > 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt')))
    ELSE amount <= 0 AND writeoff <= 0 AND fee <= 0 AND amount + writeoff + fee < 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff < 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt')))
  END);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.invoice_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
END $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.invoice_payment_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
  NEW.fee := round(NEW.fee, 2);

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
    IF bl.matched_amount + abs(NEW.amount + NEW.fee) > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.invoice_payment_refresh(iid integer)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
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
    v_base := inv.amount_total;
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
END $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.bank_line_refresh(lid integer)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT coalesce((SELECT sum(abs(amount + fee)) FROM invoice_payments WHERE bank_line_id = lid), 0)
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
END $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.invoice_order_qty_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT ol.id, ol.description, ol.quantity, o.number AS order_number, sum(il.quantity) AS this_qty
    FROM invoice_lines il
      JOIN sale_order_lines ol ON ol.id = il.order_line_id
      JOIN sale_orders o ON o.id = ol.order_id
    WHERE il.invoice_id = NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL AND il.measurement_id IS NULL
    GROUP BY ol.id, ol.description, ol.quantity, o.number
    ORDER BY ol.id
  LOOP
    PERFORM 1 FROM sale_order_lines WHERE id = r.id FOR UPDATE;
    DECLARE
      other numeric;
      refs text;
    BEGIN
      SELECT coalesce(sum(il.quantity), 0), string_agg(DISTINCT i.number, ', ') INTO other, refs
      FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = r.id AND il.invoice_id <> NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
        AND i.kind = 'invoice' AND i.state IN ('posted', 'paid');
      IF other <= 0.005 AND r.this_qty > r.quantity + 0.005 THEN
        RAISE EXCEPTION 'Auftrag %: „%“ ist mit % beauftragt – diese Rechnung käme auf %. Eine vereinbarte Mehrmenge (Nachtrag) bitte zuerst am Auftrag eintragen.',
          r.order_number, left(r.description, 60), trim_scale(r.quantity), trim_scale(r.this_qty)
          USING ERRCODE = 'KR409', HINT = 'lines';
      ELSIF other + r.this_qty > r.quantity + 0.005 THEN
        RAISE EXCEPTION 'Auftrag %: „%“ ist schon mit % von % abgerechnet (%) – diese Rechnung käme auf %. Bitte die Menge prüfen oder den Entwurf löschen.',
          r.order_number, left(r.description, 60), trim_scale(other), trim_scale(r.quantity), refs, trim_scale(other + r.this_qty)
          USING ERRCODE = 'KR409', HINT = 'lines';
      END IF;
    END;
  END LOOP;
  RETURN NEW;
END $function$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.overtime_payout_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  emp record;
  avail int;
BEGIN
  SELECT full_name, company_id, user_id INTO emp FROM employees WHERE id = NEW.employee_id;
  NEW.month := date_trunc('month', NEW.month)::date;
  IF NEW.hours IS NULL OR NEW.hours <= 0 OR NEW.hours > 200 THEN
    RAISE EXCEPTION 'Bitte Stunden zwischen 0,01 und 200 angeben' USING ERRCODE = 'KR400', HINT = 'hours';
  END IF;
  IF NEW.month > date_trunc('month', kraken_local_day(now()))::date THEN
    RAISE EXCEPTION 'Der Abrechnungsmonat liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'month';
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id := emp.company_id; END IF;
  NEW.name := 'Überstundenauszahlung ' || emp.full_name || ' ' || to_char(NEW.month, 'MM/YYYY');
  IF TG_OP = 'UPDATE' THEN
    IF OLD.exported_in IS NOT NULL AND (OLD.hours, OLD.state, OLD.month, OLD.employee_id) IS DISTINCT FROM (NEW.hours, NEW.state, NEW.month, NEW.employee_id) THEN
      RAISE EXCEPTION 'Schon an die Lohnabrechnung übergeben – nicht mehr änderbar' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state IN ('rejected', 'cancelled') AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'Die Auszahlung ist abgeschlossen – bitte eine neue anlegen' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state = 'approved' AND NEW.state NOT IN ('approved', 'cancelled') THEN
      RAISE EXCEPTION 'Eine genehmigte Auszahlung lässt sich nur stornieren' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF OLD.state = 'approved' AND NEW.state = 'approved' AND (OLD.hours, OLD.month, OLD.employee_id) IS DISTINCT FROM (NEW.hours, NEW.month, NEW.employee_id) THEN
      RAISE EXCEPTION 'Eine genehmigte Auszahlung lässt sich nicht ändern – bitte stornieren und neu anlegen' USING ERRCODE = 'KR409', HINT = 'hours';
    END IF;
  END IF;
  -- Vier-Augen-Prinzip wie bei Urlaub und Spesen: über die eigene Auszahlung entscheidet jemand anderes
  IF NEW.state IN ('approved', 'rejected') AND (TG_OP = 'INSERT' OR OLD.state <> NEW.state) THEN
    IF emp.user_id IS NOT NULL AND NEW.decided_by = emp.user_id THEN
      RAISE EXCEPTION 'Über die eigene Überstundenauszahlung entscheidet jemand anderes' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
  END IF;
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state <> 'approved') THEN
    avail := attendance_account(NEW.employee_id, kraken_local_day(now()));
    IF NEW.hours * 60 > avail THEN
      RAISE EXCEPTION 'Das Zeitkonto reicht nicht: verfügbar sind % Std.', round(greatest(avail, 0) / 60.0, 2) USING ERRCODE = 'KR409', HINT = 'hours';
    END IF;
    NEW.decided_at := now();
  ELSIF NEW.state IN ('rejected', 'cancelled') AND (TG_OP = 'INSERT' OR OLD.state <> NEW.state) THEN
    NEW.decided_at := now();
  END IF;
  RETURN NEW;
END $function$;
