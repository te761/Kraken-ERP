-- Geschäftsregeln direkt in PostgreSQL: Sperren (GoBD), lückenlose Rechnungsnummern, Summen und Mengen.
-- Fehler mit SQLSTATE KR409 (gesperrt) / KR400 (ungültig) zeigt die API als verständliche Meldung an.

ALTER TABLE "measurements" ADD CONSTRAINT "measurements_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "sale_orders" ADD CONSTRAINT "sale_orders_state_ck" CHECK ("state" IN ('draft', 'confirmed', 'done', 'cancel'));
--> statement-breakpoint
ALTER TABLE "measurements" ADD CONSTRAINT "measurements_state_ck" CHECK ("state" IN ('draft', 'submitted', 'approved', 'rejected', 'invoiced'));
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_state_ck" CHECK ("state" IN ('draft', 'posted', 'paid', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_kind_ck" CHECK ("kind" IN ('invoice', 'credit_note'));
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_period_ck" CHECK ("service_end" IS NULL OR "service_start" IS NULL OR "service_end" >= "service_start");
--> statement-breakpoint

-- Hat sich außer den erlaubten Spalten etwas geändert?
CREATE OR REPLACE FUNCTION kraken_only_changed(o jsonb, n jsonb, allowed text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$ SELECT (o - allowed) = (n - allowed) $$;
--> statement-breakpoint

-- Lückenlose Nummer je Jahr (z. B. RE-2026-00001). Läuft in der Transaktion des Buchens:
-- wird gebucht, ist die Nummer vergeben; schlägt das Buchen fehl, rollt auch der Zähler zurück.
CREATE OR REPLACE FUNCTION kraken_next_number(base text, yr int) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_code text := base || '_' || yr;
  v_n int;
  v_prefix text;
  v_padding int;
BEGIN
  INSERT INTO sequences (code, name, prefix, padding, next_number)
    SELECT v_code, b.name || ' ' || yr, b.prefix || yr || '-', b.padding, 1 FROM sequences b WHERE b.code = base
  ON CONFLICT (code) DO NOTHING;
  UPDATE sequences SET next_number = next_number + step, updated_at = now()
    WHERE code = v_code AND active
    RETURNING next_number - step, prefix, padding INTO v_n, v_prefix, v_padding;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nummernkreis % fehlt oder ist archiviert', v_code USING ERRCODE = 'KR400';
  END IF;
  RETURN v_prefix || lpad(v_n::text, v_padding, '0');
END $$;
--> statement-breakpoint

/* ───────────── Bautagesbericht: nach der Unterschrift gesperrt ───────────── */

CREATE OR REPLACE FUNCTION work_report_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'signed' THEN
      RAISE EXCEPTION 'Der Bericht % ist unterschrieben und kann nicht gelöscht werden', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'signed' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Der Bericht % ist unterschrieben und gesperrt', OLD.number USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_report_guard BEFORE UPDATE OR DELETE ON work_reports FOR EACH ROW EXECUTE FUNCTION work_report_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION work_report_mirror_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE work_report_lines SET locked = (NEW.state = 'signed') WHERE report_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_report_mirror_lock AFTER UPDATE OF state ON work_reports FOR EACH ROW EXECUTE FUNCTION work_report_mirror_lock();
--> statement-breakpoint

-- Gemeinsamer Wächter für Unterdatensätze: Zeile gesperrt, wenn der Kopf im gesperrten Zustand ist.
-- TG_ARGV: Kopftabelle, Spalte der Zeile mit der Kopf-ID, gesperrte Zustände (kommagetrennt), Meldung
CREATE OR REPLACE FUNCTION kraken_child_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_ids int[];
  hit text;
BEGIN
  -- generierte Spalten (subtotal) sind im BEFORE-Trigger noch nicht berechnet und zählen nicht als Änderung
  IF TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['locked', 'subtotal', 'updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    parent_ids := ARRAY[(to_jsonb(NEW) ->> TG_ARGV[1])::int];
  ELSIF TG_OP = 'DELETE' THEN
    parent_ids := ARRAY[(to_jsonb(OLD) ->> TG_ARGV[1])::int];
  ELSE
    parent_ids := ARRAY[(to_jsonb(OLD) ->> TG_ARGV[1])::int, (to_jsonb(NEW) ->> TG_ARGV[1])::int];
  END IF;
  EXECUTE format('SELECT coalesce(number, ''#'' || id) FROM %I WHERE id = ANY($1) AND state = ANY($2) LIMIT 1', TG_ARGV[0])
    INTO hit USING parent_ids, string_to_array(TG_ARGV[2], ',');
  IF hit IS NOT NULL THEN
    RAISE EXCEPTION '% (%)', TG_ARGV[3], hit USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_report_line_guard BEFORE INSERT OR UPDATE OR DELETE ON work_report_lines
  FOR EACH ROW EXECUTE FUNCTION kraken_child_guard('work_reports', 'report_id', 'signed', 'Der Bericht ist unterschrieben und gesperrt');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION work_report_crew_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r int := CASE WHEN TG_OP = 'DELETE' THEN OLD.report_id ELSE NEW.report_id END;
BEGIN
  IF EXISTS (SELECT 1 FROM work_reports WHERE id = r AND state = 'signed') THEN
    RAISE EXCEPTION 'Der Bericht ist unterschrieben und gesperrt' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_report_crew_guard BEFORE INSERT OR UPDATE OR DELETE ON work_report_crew FOR EACH ROW EXECUTE FUNCTION work_report_crew_guard();
--> statement-breakpoint

-- Dateien: an unterschriebenen Berichten nichts mehr ändern; archivierte Rechnungsbelege nie ändern.
CREATE OR REPLACE FUNCTION attachment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a_model text := CASE WHEN TG_OP = 'DELETE' THEN OLD.model ELSE NEW.model END;
  a_record int := CASE WHEN TG_OP = 'DELETE' THEN OLD.record_id ELSE NEW.record_id END;
BEGIN
  IF a_model = 'work_report' AND EXISTS (SELECT 1 FROM work_reports WHERE id = a_record AND state = 'signed') THEN
    RAISE EXCEPTION 'Der Bericht ist unterschrieben und gesperrt' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.model = 'invoice' AND OLD.purpose IN ('invoice_pdf', 'xrechnung') THEN
    RAISE EXCEPTION 'Archivierte Rechnungsbelege können nicht geändert oder gelöscht werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER attachment_guard BEFORE INSERT OR UPDATE OR DELETE ON attachments FOR EACH ROW EXECUTE FUNCTION attachment_guard();
--> statement-breakpoint

/* ───────────── Auftrag: Summen, gemessene und berechnete Mengen ───────────── */

CREATE OR REPLACE FUNCTION sale_order_amounts(oid int) RETURNS void LANGUAGE sql AS $$
  UPDATE sale_orders o SET
    amount_untaxed = coalesce((SELECT sum(subtotal) FROM sale_order_lines WHERE order_id = oid AND active), 0),
    amount_invoiced = coalesce((
      SELECT sum(il.subtotal) FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE i.kind = 'invoice' AND i.state IN ('posted', 'paid') AND il.active
        AND (il.order_line_id IN (SELECT id FROM sale_order_lines WHERE order_id = oid) OR (il.order_line_id IS NULL AND i.order_id = oid))
    ), 0)
  WHERE o.id = oid;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION sale_order_refresh(oid int) RETURNS void LANGUAGE sql AS $$
  UPDATE sale_order_lines l SET
    qty_measured = coalesce((
      SELECT sum(ml.quantity) FROM measurement_lines ml JOIN measurements m ON m.id = ml.measurement_id
      WHERE ml.order_line_id = l.id AND ml.include AND ml.active AND m.state IN ('approved', 'invoiced')
    ), 0),
    qty_invoiced = coalesce((
      SELECT sum(il.quantity) FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = l.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
        AND i.kind = 'invoice' AND i.state IN ('posted', 'paid')
    ), 0)
  WHERE l.order_id = oid;
  SELECT sale_order_amounts(oid);
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION sale_order_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM sale_order_amounts(OLD.order_id); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND (TG_OP = 'INSERT' OR NEW.order_id <> OLD.order_id) THEN PERFORM sale_order_amounts(NEW.order_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, discount, order_id, active ON sale_order_lines
  FOR EACH ROW EXECUTE FUNCTION sale_order_line_changed();
--> statement-breakpoint

/* ───────────── Aufmaß: Prüfung und Freigabe ───────────── */

CREATE OR REPLACE FUNCTION measurement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER measurement_guard BEFORE UPDATE OR DELETE ON measurements FOR EACH ROW EXECUTE FUNCTION measurement_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION measurement_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE measurement_lines SET locked = (NEW.state IN ('approved', 'invoiced')) WHERE measurement_id = NEW.id;
  PERFORM sale_order_refresh(NEW.order_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER measurement_state_changed AFTER UPDATE OF state ON measurements FOR EACH ROW EXECUTE FUNCTION measurement_state_changed();
--> statement-breakpoint

CREATE TRIGGER measurement_line_guard BEFORE INSERT OR UPDATE OR DELETE ON measurement_lines
  FOR EACH ROW EXECUTE FUNCTION kraken_child_guard('measurements', 'measurement_id', 'approved,invoiced', 'Das Aufmaß ist freigegeben und gesperrt');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION measurement_amounts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mid int := CASE WHEN TG_OP = 'DELETE' THEN OLD.measurement_id ELSE NEW.measurement_id END;
BEGIN
  UPDATE measurements SET amount_untaxed = coalesce((SELECT sum(subtotal) FROM measurement_lines WHERE measurement_id = mid AND include AND active), 0)
    WHERE id = mid AND state NOT IN ('approved', 'invoiced');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER measurement_amounts AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, include, active ON measurement_lines
  FOR EACH ROW EXECUTE FUNCTION measurement_amounts();
--> statement-breakpoint

/* ───────────── Rechnung: Buchen, Nummer, Sperre (GoBD) ───────────── */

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
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'display_name', 'updated_at', 'updated_by']) THEN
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
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_guard BEFORE INSERT OR UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_amounts(iid int) RETURNS void LANGUAGE sql AS $$
  WITH g AS (
    SELECT tax_rate, sum(subtotal) AS net FROM invoice_lines WHERE invoice_id = iid AND active GROUP BY tax_rate
  ), s AS (
    SELECT coalesce(sum(net), 0) AS net, coalesce(sum(round(net * tax_rate::numeric / 100, 2)), 0) AS tax FROM g
  )
  UPDATE invoices i SET
    amount_untaxed = s.net,
    amount_tax = CASE WHEN i.reverse_charge THEN 0 ELSE s.tax END,
    amount_total = s.net + CASE WHEN i.reverse_charge THEN 0 ELSE s.tax END
  FROM s WHERE i.id = iid AND i.state = 'draft';
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM invoice_amounts(OLD.invoice_id); END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id) THEN PERFORM invoice_amounts(NEW.invoice_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, discount, tax_rate, invoice_id, active ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION invoice_line_changed();
--> statement-breakpoint

CREATE TRIGGER invoice_line_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION kraken_child_guard('invoices', 'invoice_id', 'posted,paid,cancelled', 'Die Rechnung ist gebucht und gesperrt');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_reverse_charge_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM invoice_amounts(NEW.id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_reverse_charge_changed AFTER UPDATE OF reverse_charge ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_reverse_charge_changed();
--> statement-breakpoint

-- Nach dem Buchen/Stornieren: Zeilen sperren, Aufmaße als abgerechnet markieren bzw. wieder freigeben,
-- Auftragsmengen neu berechnen.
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
  FOR oid IN
    SELECT NEW.order_id WHERE NEW.order_id IS NOT NULL
    UNION SELECT l.order_id FROM invoice_lines il JOIN sale_order_lines l ON l.id = il.order_line_id WHERE il.invoice_id = NEW.id
  LOOP
    PERFORM sale_order_refresh(oid);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_state_changed AFTER UPDATE OF state ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_state_changed();
--> statement-breakpoint

-- Bestehende unterschriebene Berichte: Sperre an die Zeilen spiegeln
UPDATE work_report_lines l SET locked = true FROM work_reports r WHERE r.id = l.report_id AND r.state = 'signed';
