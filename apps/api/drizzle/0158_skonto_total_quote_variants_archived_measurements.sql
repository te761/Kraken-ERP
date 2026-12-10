-- Logikprüfung 2, Punkte 10–12

-- Punkt 10: Skonto insgesamt höchstens der vereinbarte Betrag – bisher je Zahlung geprüft, sodass nach einer geplatzten
-- Teilzahlung oder mehreren Teilzahlungen das Skonto mehrfach abgezogen werden konnte (Rückbuchungen heben ihres auf).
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
  taken numeric;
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
        -- insgesamt höchstens das vereinbarte Skonto, über alle Zahlungen (Rückbuchungen heben ihres auf) – Logikprüfung 2, Punkt 10
        taken := coalesce((SELECT sum(p.writeoff) FROM invoice_payments p WHERE p.invoice_id = NEW.invoice_id AND p.writeoff_reason = 'skonto'), 0);
        IF NEW.writeoff + taken > inv.skonto_amount + 0.01 THEN
          IF taken > 0 THEN
            RAISE EXCEPTION 'Skonto höchstens % € – davon sind mit früheren Zahlungen schon % € abgezogen, möglich sind noch % €',
              to_char(inv.skonto_amount, 'FM999G999G990D00'), to_char(taken, 'FM999G999G990D00'), to_char(greatest(inv.skonto_amount - taken, 0), 'FM999G999G990D00')
              USING ERRCODE = 'KR409', HINT = 'writeoff';
          END IF;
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

-- Punkt 11: Mehrere Angebote zu einem Lead sind nicht immer Varianten (z. B. Elektro und Tiefbau für denselben Kunden).
-- Nur Varianten verfallen, wenn eine Variante beauftragt wird; eigene Leistungen bleiben offen. Stornierte bekommen einen Vermerk.
-- Bestehende Angebote bleiben Varianten (bisheriges Verhalten).
ALTER TABLE sale_orders ADD COLUMN lead_variant boolean DEFAULT true NOT NULL;
--> statement-breakpoint
-- Angebotssumme des Leads: die höchste Variante plus alle eigenen Leistungen
CREATE OR REPLACE FUNCTION public.lead_quote_refresh(lid integer)
 RETURNS void
 LANGUAGE sql
AS $function$
  UPDATE leads l SET quoted_amount = q.amount,
    expected_revenue = CASE WHEN q.amount > 0 THEN q.amount ELSE l.expected_revenue END
  FROM (SELECT coalesce(max(amount_untaxed) FILTER (WHERE lead_variant), 0) + coalesce(sum(amount_untaxed) FILTER (WHERE NOT lead_variant), 0) AS amount
        FROM sale_orders WHERE lead_id = lid AND state <> 'cancel' AND active) q
  WHERE l.id = lid AND l.quoted_amount IS DISTINCT FROM q.amount;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.sale_order_lead_sync()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  l leads;
  st_cur lead_stages;
  st_quote lead_stages;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.lead_id IS NOT NULL AND OLD.lead_id IS DISTINCT FROM NEW.lead_id THEN
    PERFORM lead_quote_refresh(OLD.lead_id);
  END IF;
  -- Beauftragt: Wahlpositionen ohne Zusage entfallen
  IF NEW.state = 'confirmed' AND (TG_OP = 'INSERT' OR OLD.state IN ('draft', 'sent')) THEN
    UPDATE sale_order_lines SET active = false WHERE order_id = NEW.id AND optional AND active;
  END IF;
  IF NEW.lead_id IS NULL THEN RETURN NULL; END IF;
  PERFORM lead_quote_refresh(NEW.lead_id);
  SELECT * INTO l FROM leads WHERE id = NEW.lead_id;

  IF NEW.state IN ('draft', 'sent') AND l.state = 'open' THEN
    -- Angebot erstellt/versendet → Lead mindestens in die Angebotsphase
    SELECT * INTO st_cur FROM lead_stages WHERE id = l.stage_id;
    SELECT * INTO st_quote FROM lead_stages WHERE id = lead_stage_of('quote');
    IF st_quote.id IS NOT NULL AND st_cur.kind IN ('open', 'visit') AND st_quote.sequence > st_cur.sequence THEN
      UPDATE leads SET stage_id = st_quote.id, partner_id = coalesce(partner_id, NEW.partner_id), updated_at = now() WHERE id = l.id;
    ELSIF l.partner_id IS NULL THEN
      UPDATE leads SET partner_id = NEW.partner_id, updated_at = now() WHERE id = l.id;
    END IF;
  ELSIF NEW.state = 'confirmed' AND (TG_OP = 'INSERT' OR OLD.state IN ('draft', 'sent')) THEN
    -- Beauftragt → Lead gewonnen; eine beauftragte Variante lässt die anderen Varianten verfallen, eigene Leistungen bleiben offen
    IF l.state <> 'won' THEN
      UPDATE leads SET stage_id = lead_stage_of('won'), order_id = NEW.id,
        project_id = coalesce(project_id, NEW.project_id), partner_id = coalesce(partner_id, NEW.partner_id), updated_at = now()
      WHERE id = l.id;
    END IF;
    IF NEW.lead_variant THEN
      WITH gone AS (
        UPDATE sale_orders SET state = 'cancel', updated_at = now()
        WHERE lead_id = NEW.lead_id AND id <> NEW.id AND state IN ('draft', 'sent') AND lead_variant
        RETURNING id)
      INSERT INTO messages (model, record_id, body, created_by)
      SELECT 'sale_order', gone.id, 'Storniert: Die Variante ' || coalesce(NEW.number, '#' || NEW.id) || ' zum selben Lead wurde beauftragt.', NEW.updated_by
      FROM gone;
    END IF;
  ELSIF NEW.project_id IS NOT NULL AND l.order_id = NEW.id AND l.project_id IS NULL THEN
    UPDATE leads SET project_id = NEW.project_id, updated_at = now() WHERE id = l.id;
  END IF;
  RETURN NULL;
END $function$;
--> statement-breakpoint

-- Punkt 12: Ein freigegebenes Aufmaß wird abgerechnet – archiviert (ausgeblendet) wurde es trotzdem weiter berechnet.
-- Freigegebene Aufmaße lassen sich nicht archivieren (erst die Freigabe zurücknehmen), archivierte nicht freigeben.
-- Wird die Rechnung eines archivierten, abgerechneten Aufmaßes storniert, ist es wieder abrechenbar und daher wieder sichtbar.
CREATE OR REPLACE FUNCTION public.measurement_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state IN ('approved', 'invoiced') THEN
      RAISE EXCEPTION 'Das Aufmaß % ist freigegeben und kann nicht gelöscht werden', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state IN ('approved', 'invoiced') AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
       ARRAY['state', 'invoice_id', 'reviewed_by', 'reviewed_at', 'reject_reason', 'active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Das Aufmaß % ist freigegeben und gesperrt', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF OLD.state = 'invoiced' AND NEW.state NOT IN ('invoiced', 'approved') THEN
    RAISE EXCEPTION 'Das Aufmaß % ist abgerechnet – erst die Rechnung stornieren', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state = 'approved' AND NOT NEW.active THEN
    IF OLD.state = 'invoiced' THEN
      NEW.active := true;
    ELSIF OLD.active THEN
      RAISE EXCEPTION 'Das Aufmaß % ist freigegeben und würde weiter abgerechnet – zum Archivieren bitte zuerst die Freigabe zurücknehmen', NEW.number
        USING ERRCODE = 'KR409';
    ELSE
      RAISE EXCEPTION 'Das Aufmaß % ist archiviert – bitte erst wiederherstellen, dann freigeben', NEW.number USING ERRCODE = 'KR409';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
-- Bestand: archivierte, freigegebene Aufmaße wurden weiter abgerechnet. Wer archiviert, wollte sie nicht mehr berechnen –
-- also Freigabe zurücknehmen (bleiben archiviert), mit Vermerk im Verlauf.
WITH reopened AS (
  UPDATE measurements SET state = 'draft', reviewed_by = NULL, reviewed_at = NULL, updated_at = now()
  WHERE NOT active AND state = 'approved'
  RETURNING id)
INSERT INTO messages (model, record_id, body)
SELECT 'measurement', reopened.id, 'Freigabe zurückgenommen, weil das Aufmaß archiviert ist (archivierte Aufmaße werden nicht abgerechnet). Soll es doch abgerechnet werden: wiederherstellen und erneut freigeben.'
FROM reopened;
