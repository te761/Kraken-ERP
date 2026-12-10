-- Logikprüfung 2, Punkt 4: Abrechnung nach Aufmaß und nach Auftragsmenge zählen gegeneinander.
-- Nach Auftragsmenge wird nur berechnet, was kein freigegebenes, noch nicht abgerechnetes Aufmaß abdeckt; ein Aufmaß zu einer
-- Position, die (auch) nach Auftragsmenge berechnet ist, bringt sie höchstens auf die Auftragsmenge.
CREATE OR REPLACE FUNCTION public.invoice_order_qty_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  r record;
BEGIN
  -- Positionen nach Auftragsmenge (ohne Aufmaß)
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
      pend numeric;
      sheets text;
    BEGIN
      SELECT coalesce(sum(il.quantity), 0), string_agg(DISTINCT i.number, ', ') INTO other, refs
      FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = r.id AND il.invoice_id <> NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
        AND i.kind = 'invoice' AND i.state IN ('posted', 'paid');
      -- freigegeben, noch nicht abgerechnet: wird mit dem Aufmaß berechnet (Aufmaße dieser Rechnung zählen schon unten)
      SELECT coalesce(sum(ml.quantity), 0), string_agg(DISTINCT m.number, ', ') INTO pend, sheets
      FROM measurement_lines ml JOIN measurements m ON m.id = ml.measurement_id
      WHERE ml.order_line_id = r.id AND ml.include AND ml.active AND m.state = 'approved'
        AND NOT EXISTS (SELECT 1 FROM invoice_lines x WHERE x.invoice_id = NEW.id AND x.measurement_id = m.id AND x.active);
      IF pend > 0.005 AND other + pend + r.this_qty > r.quantity + 0.005 THEN
        RAISE EXCEPTION 'Auftrag %: „%“ – % stehen im freigegebenen Aufmaß % und werden damit abgerechnet; nach Auftragsmenge sind höchstens noch % offen, diese Rechnung hat %.',
          r.order_number, left(r.description, 60), trim_scale(pend), sheets, trim_scale(greatest(r.quantity - other - pend, 0)), trim_scale(r.this_qty)
          USING ERRCODE = 'KR409', HINT = 'lines';
      ELSIF other <= 0.005 AND r.this_qty > r.quantity + 0.005 THEN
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

  -- Positionen aus Aufmaßen: Ist die Auftragsposition (auch) nach Auftragsmenge berechnet – gebucht oder in dieser Rechnung –,
  -- kommt sie insgesamt höchstens auf die Auftragsmenge; Mehrmengen nur über einen Nachtrag am Auftrag.
  -- Rein nach Aufmaß abgerechnete Positionen dürfen wie bisher über die Auftragsmenge gehen.
  FOR r IN
    SELECT ol.id, ol.description, ol.quantity, o.number AS order_number, string_agg(DISTINCT m.number, ', ') AS sheets
    FROM invoice_lines il
      JOIN sale_order_lines ol ON ol.id = il.order_line_id
      JOIN sale_orders o ON o.id = ol.order_id
      JOIN measurements m ON m.id = il.measurement_id
    WHERE il.invoice_id = NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL AND il.quantity > 0
    GROUP BY ol.id, ol.description, ol.quantity, o.number
    ORDER BY ol.id
  LOOP
    DECLARE
      refs text;
      total numeric;
    BEGIN
      SELECT string_agg(DISTINCT coalesce(i.number, 'diese Rechnung'), ', ') INTO refs
      FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = r.id AND il.active AND il.measurement_id IS NULL AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
        AND il.quantity > 0 AND i.kind = 'invoice' AND (i.id = NEW.id OR i.state IN ('posted', 'paid'));
      IF refs IS NOT NULL THEN
        SELECT coalesce(sum(il.quantity), 0) INTO total
        FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
        WHERE il.order_line_id = r.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
          AND i.kind = 'invoice' AND (i.id = NEW.id OR i.state IN ('posted', 'paid'));
        IF total > r.quantity + 0.005 THEN
          RAISE EXCEPTION 'Auftrag %: „%“ ist (auch) nach Auftragsmenge abgerechnet (%) – mit dem Aufmaß % käme sie auf % von %, die Menge wäre doppelt berechnet. Bitte im Aufmaß auf „nicht abrechnen“ setzen; eine Mehrmenge zuerst als Nachtrag am Auftrag eintragen.',
            r.order_number, left(r.description, 60), refs, r.sheets, trim_scale(total), trim_scale(r.quantity)
            USING ERRCODE = 'KR409', HINT = 'lines';
        END IF;
      END IF;
    END;
  END LOOP;
  RETURN NEW;
END $function$;

--> statement-breakpoint

-- Logikprüfung 2, Punkt 6: Ein Kontoumsatz kann Belege in beide Richtungen tragen („Rechnung minus Gutschrift“ in einer
-- Überweisung, Eingangsrechnung minus Gutschrift des Lieferanten), solange netto die Richtung des Umsatzes herauskommt.
-- Geldfluss je Zahlung aus Sicht des Kontos: Kundenzahlung +, Erstattung an Kunden −, Zahlung an Lieferanten −, Erstattung vom
-- Lieferanten +; Rückbuchungen tragen das umgekehrte Vorzeichen schon im Betrag.
CREATE OR REPLACE FUNCTION public.invoice_payment_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  inv invoices;
  bl bank_statement_lines;
  orig invoice_payments;
  refund boolean;
  cash numeric;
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
    -- einer Rechnung mit negativem Betrag) umgekehrt. In Gegenrichtung zum Umsatz nur zur Verrechnung („Rechnung minus Gutschrift“
    -- in einer Überweisung): das prüft bank_line_net_check beim Abschluss der Transaktion (Logikprüfung 2, Punkt 6)
    refund := (inv.kind = 'credit_note') <> (inv.amount_total < 0);
    cash := (NEW.amount + NEW.fee) * CASE WHEN refund THEN -1 ELSE 1 END;
    IF bl.state = 'ignored' THEN
      RAISE EXCEPTION 'Der Umsatz ist als „ohne Beleg“ markiert' USING ERRCODE = 'KR409';
    END IF;
    IF sign(cash) = sign(bl.amount) AND bl.matched_amount + abs(cash) > abs(bl.amount) + 0.005 THEN
      RAISE EXCEPTION 'Vom Umsatz sind nur noch % € frei', to_char(abs(bl.amount) - bl.matched_amount, 'FM999G999G990D00')
        USING ERRCODE = 'KR409', HINT = 'amount';
    END IF;
    NEW.date := coalesce(NEW.date, bl.booking_date);
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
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

-- zugeordnet = Geldfluss netto in Richtung des Umsatzes (bisher Summe der Beträge, was nur ohne Gegenrichtung stimmte)
CREATE OR REPLACE FUNCTION bank_line_cash(lid integer) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT sum((p.amount + p.fee) * CASE WHEN (i.kind = 'credit_note') <> (i.amount_total < 0) THEN -1 ELSE 1 END)
                   FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.bank_line_id = lid), 0)
       - coalesce((SELECT sum(p.amount) FROM vendor_bill_payments p WHERE p.bank_line_id = lid), 0)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bank_line_refresh(lid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT sign(amount) * bank_line_cash(lid) INTO v_matched FROM bank_statement_lines WHERE id = lid;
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

-- Beim Abschluss der Transaktion: Belege in Gegenrichtung nur zusammen mit Belegen, die sie übersteigen; nie mehr als der Umsatz
CREATE OR REPLACE FUNCTION bank_line_net_check(lid integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  bl bank_statement_lines;
  net numeric;
  opposite boolean;
BEGIN
  SELECT * INTO bl FROM bank_statement_lines WHERE id = lid;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT coalesce(bool_or(sign(c) <> sign(bl.amount)), false) INTO opposite FROM (
    SELECT (p.amount + p.fee) * CASE WHEN (i.kind = 'credit_note') <> (i.amount_total < 0) THEN -1 ELSE 1 END AS c
    FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.bank_line_id = lid
    UNION ALL
    SELECT -p.amount FROM vendor_bill_payments p WHERE p.bank_line_id = lid) x;
  net := sign(bl.amount) * bank_line_cash(lid);
  IF opposite AND net < 0.005 THEN
    RAISE EXCEPTION '%', CASE WHEN bl.amount > 0
      THEN 'Der Zahlungseingang vom ' || to_char(bl.booking_date, 'DD.MM.YYYY') || ' über ' || to_char(abs(bl.amount), 'FM999G999G990D00') || ' € gleicht Gutschriften, Erstattungen und Lieferantenrechnungen nur zusammen mit Rechnungen aus, die sie übersteigen (Verrechnung) – netto wären ' || to_char(net, 'FM999G999G990D00') || ' € zugeordnet.'
      ELSE 'Die Abbuchung vom ' || to_char(bl.booking_date, 'DD.MM.YYYY') || ' über ' || to_char(abs(bl.amount), 'FM999G999G990D00') || ' € gleicht Kundenrechnungen und Gutschriften von Lieferanten nur zusammen mit Belegen aus, die sie übersteigen (Verrechnung) – netto wären ' || to_char(net, 'FM999G999G990D00') || ' € zugeordnet.' END
      USING ERRCODE = 'KR409';
  END IF;
  IF net > abs(bl.amount) + 0.005 THEN
    RAISE EXCEPTION 'Dem Kontoumsatz vom % über % € wären % € zugeordnet – bitte die Zuordnung am Kontoumsatz lösen und neu zuordnen',
      to_char(bl.booking_date, 'DD.MM.YYYY'), to_char(abs(bl.amount), 'FM999G999G990D00'), to_char(net, 'FM999G999G990D00')
      USING ERRCODE = 'KR409';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bank_line_net_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.bank_line_id IS NOT NULL THEN PERFORM bank_line_net_check(OLD.bank_line_id); END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.bank_line_id IS NOT NULL THEN PERFORM bank_line_net_check(NEW.bank_line_id); END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER invoice_payment_net AFTER INSERT OR DELETE OR UPDATE OF bank_line_id ON invoice_payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_line_net_changed();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER vendor_bill_payment_net AFTER INSERT OR DELETE OR UPDATE OF bank_line_id ON vendor_bill_payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank_line_net_changed();
