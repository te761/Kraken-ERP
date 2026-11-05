-- Eingangsrechnungen: Erfassen, Abgleich mit Bestellung und Wareneingang, Freigabe, Zahlung.
-- Alle Regeln sitzen hier, damit auch Node-RED und spätere Importe nicht daran vorbeikommen.

ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_state_ck" CHECK ("state" IN ('draft', 'approved', 'paid', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "vendor_bills" ADD CONSTRAINT "vendor_bills_match_ck" CHECK ("match_state" IN ('none', 'ok', 'deviation'));
--> statement-breakpoint
ALTER TABLE "vendor_bill_lines" ADD CONSTRAINT "vendor_bill_lines_tax_ck" CHECK ("tax_rate" IN ('19', '7', '0'));
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_bill_state_ck" CHECK ("bill_state" IN ('none', 'partial', 'full'));
--> statement-breakpoint
-- dieselbe Lieferanten-Rechnungsnummer nur einmal (stornierte zählen nicht)
CREATE UNIQUE INDEX "vendor_bills_ref_uq" ON "vendor_bills" ("partner_id", lower("vendor_ref")) WHERE "state" <> 'cancelled' AND "active";
--> statement-breakpoint

CREATE OR REPLACE FUNCTION purchase_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
  num text;
BEGIN
  SELECT state, coalesce(number, '#' || id) INTO st, num FROM purchase_orders
  WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
  IF st = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['receive_now', 'qty_received', 'qty_billed', 'subtotal', 'updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Die Bestellung % ist nicht mehr im Entwurf – Positionen sind gesperrt', num USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION purchase_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Bestellung % ist nicht mehr im Entwurf – bitte stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_by := coalesce(NEW.requested_by, NEW.created_by);
    IF NEW.state NOT IN ('draft') THEN
      RAISE EXCEPTION 'Neue Bestellungen beginnen als Entwurf' USING ERRCODE = 'KR400';
    END IF;
    RETURN NEW;
  END IF;
  -- Kopf nach dem Entwurf nur noch eingeschränkt änderbar
  IF OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'receipt_state', 'bill_state', 'amount_untaxed', 'amount_total', 'approved_by', 'approved_at', 'reject_reason', 'expected_date', 'supplier_ref', 'notes', 'active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Bestellung % ist nicht mehr im Entwurf – nur Liefertermin, Lieferanten-Nr. und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'to_approve'), ('draft', 'approved'), ('to_approve', 'approved'), ('to_approve', 'draft'),
        ('approved', 'sent'), ('sent', 'received'), ('received', 'sent'), ('draft', 'cancelled'), ('to_approve', 'cancelled'),
        ('approved', 'cancelled'), ('sent', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'approved' THEN
      IF kraken_check_approval(NEW.company_id, NEW.amount_untaxed, NEW.updated_by, NEW.requested_by, 'Eine Bestellung') THEN
        NEW.approved_by := NEW.updated_by;
      ELSE
        NEW.approved_by := NULL;
      END IF;
      NEW.approved_at := now();
      NEW.reject_reason := NULL;
    END IF;
    IF NEW.state = 'cancelled' AND OLD.receipt_state <> 'none' THEN
      RAISE EXCEPTION 'Es ist schon Ware eingegangen – Stornieren nicht möglich, Rest bitte über die Positionen klären' USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'draft' THEN
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* ───────────── Beträge ───────────── */

CREATE OR REPLACE FUNCTION vendor_bill_amounts(p_bill int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  rc boolean;
  net numeric;
  tax numeric;
BEGIN
  SELECT reverse_charge INTO rc FROM vendor_bills WHERE id = p_bill;
  SELECT coalesce(sum(s.net), 0), coalesce(sum(CASE WHEN rc THEN 0 ELSE round(s.net * s.rate / 100, 2) END), 0)
    INTO net, tax
  FROM (SELECT sum(subtotal) AS net, tax_rate::numeric AS rate FROM vendor_bill_lines WHERE bill_id = p_bill AND active GROUP BY tax_rate) s;
  UPDATE vendor_bills SET amount_untaxed = net, amount_tax = tax, amount_total = net + tax
  WHERE id = p_bill AND (amount_untaxed, amount_tax, amount_total) IS DISTINCT FROM (net, tax, net + tax);
END $$;
--> statement-breakpoint

/* ───────────── Bestellung: berechnete Mengen ───────────── */

CREATE OR REPLACE FUNCTION purchase_billing_refresh(p_order int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  IF p_order IS NULL THEN RETURN; END IF;
  UPDATE purchase_order_lines pl SET qty_billed = x.billed
  FROM (
    SELECT l.id, coalesce((
      SELECT sum(bl.quantity) FROM vendor_bill_lines bl JOIN vendor_bills b ON b.id = bl.bill_id
      WHERE bl.purchase_line_id = l.id AND bl.active AND b.active AND b.state <> 'cancelled'), 0) AS billed
    FROM purchase_order_lines l WHERE l.order_id = p_order
  ) x
  WHERE pl.id = x.id AND pl.qty_billed IS DISTINCT FROM x.billed;
  SELECT CASE
      WHEN coalesce(sum(qty_billed), 0) = 0 THEN 'none'
      WHEN bool_and(qty_billed >= quantity) THEN 'full'
      ELSE 'partial' END
    INTO st
  FROM purchase_order_lines WHERE order_id = p_order AND active;
  UPDATE purchase_orders SET bill_state = coalesce(st, 'none') WHERE id = p_order AND bill_state IS DISTINCT FROM coalesce(st, 'none');
END $$;
--> statement-breakpoint

/* ───────────── Abgleich mit Bestellung und Wareneingang ───────────── */

-- Geldbetrag deutsch: 2,50 bzw. 2,4375 (mehr Stellen nur, wenn nötig)
CREATE OR REPLACE FUNCTION kraken_de_money(v numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT replace(CASE WHEN v = round(v, 2) THEN to_char(v, 'FM999999990.00') ELSE trim_scale(v)::text END, '.', ',')
$$;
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
  st := CASE WHEN cardinality(issues) > 0 THEN 'deviation' WHEN linked > 0 THEN 'ok' ELSE 'none' END;
  UPDATE vendor_bills SET match_state = st, match_notes = nullif(array_to_string(issues, E'\n'), '')
  WHERE id = p_bill AND (match_state, match_notes) IS DISTINCT FROM (st, nullif(array_to_string(issues, E'\n'), ''));
END $$;
--> statement-breakpoint

/* ───────────── Kopf ───────────── */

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
      ARRAY['state', 'paid_at', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
  END IF;

  IF NEW.state = 'draft' THEN
    NEW.vendor_ref := btrim(NEW.vendor_ref);
    -- Bestellung gehört zum Lieferanten und ist bestellt
    IF NEW.purchase_order_id IS NOT NULL THEN
      SELECT * INTO o FROM purchase_orders WHERE id = NEW.purchase_order_id;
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
    WHERE partner_id = NEW.partner_id AND lower(vendor_ref) = lower(NEW.vendor_ref) AND state <> 'cancelled' AND active
      AND id IS DISTINCT FROM NEW.id LIMIT 1;
    IF dup IS NOT NULL AND NEW.active THEN
      RAISE EXCEPTION 'Diese Rechnung des Lieferanten ist schon als % erfasst', dup USING ERRCODE = 'KR409', HINT = 'vendorRef';
    END IF;
    IF NEW.invoice_date > current_date + 1 THEN
      RAISE EXCEPTION 'Das Rechnungsdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
    END IF;
    IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' THEN NEW.reverse_charge := NEW.reverse_charge OR coalesce(p.reverse_charge, false); END IF;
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
CREATE TRIGGER vendor_bill_guard BEFORE INSERT OR UPDATE OR DELETE ON vendor_bills FOR EACH ROW EXECUTE FUNCTION vendor_bill_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.reverse_charge IS DISTINCT FROM OLD.reverse_charge) THEN
    PERFORM vendor_bill_amounts(NEW.id);
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.active IS DISTINCT FROM OLD.active OR NEW.purchase_order_id IS DISTINCT FROM OLD.purchase_order_id) THEN
    PERFORM purchase_billing_refresh(OLD.purchase_order_id);
    PERFORM purchase_billing_refresh(NEW.purchase_order_id);
    PERFORM vendor_bill_match(NEW.id);
  END IF;
  IF TG_OP = 'DELETE' THEN PERFORM purchase_billing_refresh(OLD.purchase_order_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_changed AFTER INSERT OR UPDATE OR DELETE ON vendor_bills FOR EACH ROW EXECUTE FUNCTION vendor_bill_changed();
--> statement-breakpoint

/* ───────────── Positionen ───────────── */

CREATE OR REPLACE FUNCTION vendor_bill_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  pl purchase_order_lines;
  acc text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.bill_id ELSE NEW.bill_id END;
  IF FOUND AND b.state <> 'draft' THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – Positionen sind gesperrt', b.number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;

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
CREATE TRIGGER vendor_bill_line_guard BEFORE INSERT OR UPDATE OR DELETE ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION vendor_bill_line_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bills int[];
  orders int[];
  x int;
BEGIN
  bills := ARRAY(SELECT DISTINCT unnest(ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.bill_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.bill_id END]) WHERE 1 = 1);
  FOREACH x IN ARRAY bills LOOP
    CONTINUE WHEN x IS NULL;
    PERFORM vendor_bill_amounts(x);
  END LOOP;
  orders := ARRAY(SELECT DISTINCT purchase_order_id FROM vendor_bills WHERE id = ANY (bills) AND purchase_order_id IS NOT NULL);
  FOREACH x IN ARRAY orders LOOP
    PERFORM purchase_billing_refresh(x);
    -- andere offene Rechnungen derselben Bestellung neu prüfen (gemeinsam berechnete Mengen)
    PERFORM vendor_bill_match(b.id) FROM vendor_bills b WHERE b.purchase_order_id = x AND b.state = 'draft';
  END LOOP;
  FOREACH x IN ARRAY bills LOOP
    CONTINUE WHEN x IS NULL;
    PERFORM vendor_bill_match(x);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_line_changed AFTER INSERT OR UPDATE OR DELETE ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION vendor_bill_line_changed();
--> statement-breakpoint

-- Wareneingang ändert sich → offene Rechnungen der Bestellung neu prüfen
CREATE OR REPLACE FUNCTION purchase_line_received_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM vendor_bill_match(b.id) FROM vendor_bills b WHERE b.purchase_order_id = NEW.order_id AND b.state = 'draft';
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_line_received_changed AFTER UPDATE OF qty_received ON purchase_order_lines FOR EACH ROW
  WHEN (OLD.qty_received IS DISTINCT FROM NEW.qty_received) EXECUTE FUNCTION purchase_line_received_changed();
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vendor_bills FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vendor_bill');
--> statement-breakpoint

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'vendor_bill.read', 'vendor_bill.create', 'vendor_bill.write', 'vendor_bill.delete',
  'vendor_bill_line.read', 'vendor_bill_line.create', 'vendor_bill_line.write', 'vendor_bill_line.delete',
  'purchase_order.read', 'purchase_order_line.read', 'product_category.read']) ORDER BY 1)
WHERE name = 'Faktura';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'vendor_bill.read', 'vendor_bill.create', 'vendor_bill.write', 'vendor_bill_line.read', 'vendor_bill_line.create', 'vendor_bill_line.write', 'vendor_bill_line.delete']) ORDER BY 1)
WHERE name = 'Einkauf';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['vendor_bill.read']) ORDER BY 1)
WHERE name = 'Prozesse (Node-RED)';
