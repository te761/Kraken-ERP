-- Posteingang für Eingangsrechnungen (E-Mail), Einlesen von Belegen, Weiterberechnung an Kunden.

ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_state_ck" CHECK ("state" IN ('new', 'done', 'ignored', 'error'));
--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_source_ck" CHECK ("source" IN ('manual', 'email', 'upload'));
--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_rebill_markup_ck" CHECK ("rebill_markup" >= 0 AND "rebill_markup" <= 500);
--> statement-breakpoint
-- derselbe Beleg (gleiche Datei) nur einmal, auch wenn er zweimal gemailt wird
CREATE UNIQUE INDEX "vendor_bills_document_uq" ON "vendor_bills" ("document_hash") WHERE "document_hash" IS NOT NULL AND "state" <> 'cancelled' AND "active";
--> statement-breakpoint
CREATE INDEX "vendor_bills_text_idx" ON "vendor_bills" USING gin (to_tsvector('german', coalesce("document_text", '')));
--> statement-breakpoint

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
      ARRAY['state', 'paid_at', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text']) THEN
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

CREATE OR REPLACE FUNCTION vendor_bill_match(p_bill int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  l record;
  issues text[] := ARRAY[]::text[];
  linked int := 0;
  st text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF NOT FOUND OR b.state <> 'draft' THEN RETURN; END IF; -- nach der Freigabe bleibt das Prüfergebnis stehen
  FOR l IN
    SELECT bl.*, pl.unit_price AS po_price, pl.tax_rate AS po_tax, pl.qty_received, pl.order_id AS po_id, o.number AS po_number,
      coalesce(u.symbol, '') AS uom,
      (SELECT coalesce(sum(x.quantity), 0) FROM vendor_bill_lines x JOIN vendor_bills xb ON xb.id = x.bill_id
        WHERE x.purchase_line_id = bl.purchase_line_id AND x.active AND xb.active AND xb.state <> 'cancelled') AS billed_total
    FROM vendor_bill_lines bl
    LEFT JOIN purchase_order_lines pl ON pl.id = bl.purchase_line_id
    LEFT JOIN purchase_orders o ON o.id = pl.order_id
    LEFT JOIN uoms u ON u.id = pl.uom_id
    WHERE bl.bill_id = p_bill AND bl.active
    ORDER BY bl.sequence, bl.id
  LOOP
    IF l.purchase_line_id IS NULL THEN
      IF b.purchase_order_id IS NOT NULL THEN
        issues := issues || format('„%s“ steht nicht in der Bestellung', l.description);
      END IF;
      CONTINUE;
    END IF;
    linked := linked + 1;
    IF l.billed_total > l.qty_received THEN
      issues := issues || format('„%s“: insgesamt %s %s berechnet, aber erst %s %s geliefert', l.description,
        replace(trim_scale(l.billed_total)::text, '.', ','), l.uom, replace(trim_scale(l.qty_received)::text, '.', ','), l.uom);
    END IF;
    IF abs(l.unit_price - l.po_price) > 0.005 THEN
      issues := issues || format('„%s“: Preis %s € statt %s € laut %s', l.description,
        kraken_de_money(l.unit_price), kraken_de_money(l.po_price), l.po_number);
    END IF;
    IF l.tax_rate <> l.po_tax THEN
      issues := issues || format('„%s“: %s %% USt statt %s %% laut Bestellung', l.description, l.tax_rate, l.po_tax);
    END IF;
  END LOOP;
  -- Summe laut Beleg (E-Rechnung oder Texterkennung) gegen die erfassten Positionen
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF b.document_total IS NOT NULL AND abs(b.document_total - b.amount_total) > 0.01 THEN
    issues := issues || format('Summe laut Beleg %s € brutto, erfasst sind %s €', kraken_de_money(b.document_total), kraken_de_money(b.amount_total));
  END IF;
  st := CASE WHEN cardinality(issues) > 0 THEN 'deviation' WHEN linked > 0 THEN 'ok' ELSE 'none' END;
  UPDATE vendor_bills SET match_state = st, match_notes = nullif(array_to_string(issues, E'\n'), '')
  WHERE id = p_bill AND (match_state, match_notes) IS DISTINCT FROM (st, nullif(array_to_string(issues, E'\n'), ''));
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  pl purchase_order_lines;
  acc text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.bill_id ELSE NEW.bill_id END;
  IF FOUND AND b.state <> 'draft' THEN
    -- Weiterberechnung lässt sich nach der Freigabe noch festlegen, solange nichts berechnet ist
    IF TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['rebill_invoice_id', 'subtotal', 'updated_at', 'updated_by']) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.rebill_invoice_id IS NULL AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['rebill', 'rebill_markup', 'project_id', 'subtotal', 'updated_at', 'updated_by']) THEN
      IF NEW.rebill AND NEW.project_id IS NULL THEN
        RAISE EXCEPTION 'Zum Weiterberechnen bitte das Projekt angeben' USING ERRCODE = 'KR400', HINT = 'projectId';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – Positionen sind gesperrt', b.number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND OLD.rebill_invoice_id IS NOT NULL AND NEW.rebill_invoice_id IS NOT DISTINCT FROM OLD.rebill_invoice_id
     AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['subtotal', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Die Position ist schon an den Kunden weiterberechnet' USING ERRCODE = 'KR409';
  END IF;

  IF NEW.purchase_line_id IS NOT NULL THEN
    SELECT * INTO pl FROM purchase_order_lines WHERE id = NEW.purchase_line_id;
    IF b.purchase_order_id IS NULL OR pl.order_id <> b.purchase_order_id THEN
      RAISE EXCEPTION 'Die Bestellposition gehört nicht zur Bestellung dieser Rechnung' USING ERRCODE = 'KR400', HINT = 'purchaseLineId';
    END IF;
    -- leere Angaben aus der Bestellung übernehmen
    NEW.product_id := coalesce(NEW.product_id, pl.product_id);
    NEW.description := coalesce(nullif(btrim(NEW.description), ''), pl.description);
    IF TG_OP = 'INSERT' AND NEW.unit_price = 0 THEN NEW.unit_price := pl.unit_price; END IF;
    NEW.project_id := coalesce(NEW.project_id, pl.project_id);
  END IF;
  IF nullif(btrim(NEW.description), '') IS NULL THEN
    NEW.description := (SELECT name FROM products WHERE id = NEW.product_id);
  END IF;
  IF NEW.description IS NULL THEN
    RAISE EXCEPTION 'Bitte eine Beschreibung oder ein Produkt angeben' USING ERRCODE = 'KR400', HINT = 'description';
  END IF;
  NEW.project_id := coalesce(NEW.project_id, b.project_id);
  IF NEW.rebill AND NEW.project_id IS NULL THEN
    RAISE EXCEPTION 'Zum Weiterberechnen bitte das Projekt angeben' USING ERRCODE = 'KR400', HINT = 'projectId';
  END IF;
  IF NEW.rebill_markup IS NOT NULL AND (NEW.rebill_markup < 0 OR NEW.rebill_markup > 500) THEN
    RAISE EXCEPTION 'Zuschlag zwischen 0 und 500 %%' USING ERRCODE = 'KR400', HINT = 'rebillMarkup';
  END IF;
  -- Aufwandskonto aus der Produktkategorie (auch von übergeordneten Kategorien)
  IF nullif(btrim(NEW.account), '') IS NULL AND NEW.product_id IS NOT NULL THEN
    WITH RECURSIVE up(id, parent_id, account, depth) AS (
      SELECT c.id, c.parent_id, c.expense_account, 0 FROM product_categories c JOIN products pr ON pr.category_id = c.id WHERE pr.id = NEW.product_id
      UNION ALL
      SELECT c.id, c.parent_id, c.expense_account, up.depth + 1 FROM product_categories c JOIN up ON c.id = up.parent_id WHERE up.depth < 10
    )
    SELECT account INTO acc FROM up WHERE account IS NOT NULL ORDER BY depth LIMIT 1;
    NEW.account := acc;
  END IF;
  NEW.account := nullif(btrim(NEW.account), '');
  IF NEW.account IS NOT NULL AND NEW.account !~ '^\d{4,8}$' THEN
    RAISE EXCEPTION 'Konto bitte als Kontonummer (4–8 Ziffern)' USING ERRCODE = 'KR400', HINT = 'account';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* ───────────── Weiterberechnung: welche Ausgangsrechnung enthält die Kosten? ───────────── */

-- Gilt die erste nicht stornierte Rechnung (Entwurf, gebucht, bezahlt); Storno oder gelöschter Entwurf geben die Kosten wieder frei
CREATE OR REPLACE FUNCTION rebill_refresh(p_line int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  inv int;
BEGIN
  IF p_line IS NULL THEN RETURN; END IF;
  SELECT il.invoice_id INTO inv FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
  WHERE il.vendor_bill_line_id = p_line AND il.active AND i.active AND i.kind = 'invoice' AND i.state <> 'cancelled'
  ORDER BY il.invoice_id LIMIT 1;
  UPDATE vendor_bill_lines SET rebill_invoice_id = inv WHERE id = p_line AND rebill_invoice_id IS DISTINCT FROM inv;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoice_line_rebill_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM rebill_refresh(OLD.vendor_bill_line_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM rebill_refresh(NEW.vendor_bill_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_rebill_changed AFTER INSERT OR DELETE OR UPDATE OF vendor_bill_line_id, active ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION invoice_line_rebill_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoice_rebill_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM rebill_refresh(il.vendor_bill_line_id) FROM invoice_lines il WHERE il.invoice_id = NEW.id AND il.vendor_bill_line_id IS NOT NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_rebill_state_changed AFTER UPDATE OF state, active ON invoices FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.active IS DISTINCT FROM NEW.active) EXECUTE FUNCTION invoice_rebill_state_changed();
--> statement-breakpoint

-- Weiterberechnete Kosten dürfen nicht doppelt in Rechnungen stehen
CREATE OR REPLACE FUNCTION invoice_line_rebill_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  other text;
BEGIN
  IF NEW.vendor_bill_line_id IS NULL OR (SELECT kind FROM invoices WHERE id = NEW.invoice_id) <> 'invoice' THEN RETURN NEW; END IF;
  SELECT coalesce(i.number, 'Entwurf #' || i.id) INTO other FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
  WHERE il.vendor_bill_line_id = NEW.vendor_bill_line_id AND il.id IS DISTINCT FROM NEW.id AND il.active AND i.active
    AND i.kind = 'invoice' AND i.state <> 'cancelled' AND i.id <> NEW.invoice_id LIMIT 1;
  IF other IS NOT NULL THEN
    RAISE EXCEPTION 'Diese Kosten sind schon in % weiterberechnet', other USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_rebill_guard BEFORE INSERT OR UPDATE OF vendor_bill_line_id ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_line_rebill_guard();
--> statement-breakpoint

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['inbox_message.read', 'inbox_message.write']) ORDER BY 1)
WHERE name IN ('Faktura', 'Einkauf');
