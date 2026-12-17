/* Nachträge zum Auftrag: zusätzliche oder geänderte Leistungen, Mengenmehrungen, Behinderungen – angekündigt, angeboten,
   beauftragt oder abgelehnt. Erst der beauftragte Nachtrag kommt mit seinen Positionen in den Auftrag (unter der
   Überschrift „Nachtrag NT-…“) und lässt sich aufmessen und abrechnen; der ursprüngliche Auftrag bleibt nachvollziehbar.
   - change_orders       Nachtrag: Art, Anordnung (wer, wann), Beginn der Ausführung, Ankündigung, Angebot mit Antwortfrist,
                         Beauftragung (Nachtragsnummer des Kunden) oder Ablehnung; Summe aus den Positionen
   - change_order_lines  Positionen wie im Auftrag (OZ, Leistung, Menge, Einheit, Einzelpreis, Steuer)
   - sale_order_lines.change_order_id   aus welchem Nachtrag eine Auftragsposition stammt
   Regeln: nur zu beauftragten Aufträgen; zusätzliche Leistungen (§ 2 Abs. 6 VOB/B) und Behinderungen (§ 6 Abs. 1 VOB/B)
   vor Beginn ankündigen – sonst „nicht rechtzeitig angekündigt“ mit Erinnerung; nach Beauftragung oder Ablehnung gesperrt. */

CREATE TABLE change_orders (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  order_id integer NOT NULL REFERENCES sale_orders(id),
  partner_id integer REFERENCES partners(id),
  project_id integer REFERENCES projects(id),
  kind varchar(12) NOT NULL DEFAULT 'added',
  reason text,
  ordered_by varchar(150),
  ordered_on date,
  started_on date,
  announced_on date,
  announcement_late boolean NOT NULL DEFAULT false,
  state varchar(10) NOT NULL DEFAULT 'draft',
  offered_on date,
  response_due date,
  approved_on date,
  customer_ref varchar(100),
  rejected_on date,
  rejection_reason text,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  notified_due date,
  notified_late boolean NOT NULL DEFAULT false,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT change_orders_kind_ck CHECK (kind IN ('added', 'changed', 'quantity', 'delay', 'other')),
  CONSTRAINT change_orders_state_ck CHECK (state IN ('draft', 'announced', 'offered', 'approved', 'rejected', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX change_orders_order_idx ON change_orders (order_id);
--> statement-breakpoint
CREATE INDEX change_orders_partner_idx ON change_orders (partner_id);
--> statement-breakpoint
CREATE INDEX change_orders_project_idx ON change_orders (project_id);
--> statement-breakpoint
CREATE INDEX change_orders_open_idx ON change_orders (response_due) WHERE state = 'offered' AND active;
--> statement-breakpoint

CREATE TABLE change_order_lines (
  id serial PRIMARY KEY,
  change_order_id integer NOT NULL REFERENCES change_orders(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  position_no varchar(30),
  product_id integer REFERENCES products(id),
  description varchar(500) NOT NULL,
  long_text text,
  quantity numeric(12, 2) NOT NULL DEFAULT 0,
  uom_id integer REFERENCES uoms(id),
  unit_price numeric(14, 2) NOT NULL DEFAULT 0,
  tax_rate varchar(5) NOT NULL DEFAULT '19',
  subtotal numeric(14, 2) GENERATED ALWAYS AS (round(quantity * unit_price, 2)) STORED,
  order_line_id integer REFERENCES sale_order_lines(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT change_order_lines_tax_ck CHECK (tax_rate IN ('19', '7', '0'))
);
--> statement-breakpoint
CREATE INDEX change_order_lines_change_order_idx ON change_order_lines (change_order_id);
--> statement-breakpoint
CREATE INDEX change_order_lines_product_idx ON change_order_lines (product_id);
--> statement-breakpoint
CREATE INDEX change_order_lines_order_line_idx ON change_order_lines (order_line_id);
--> statement-breakpoint

ALTER TABLE sale_order_lines ADD COLUMN change_order_id integer REFERENCES change_orders(id);
--> statement-breakpoint
CREATE INDEX sale_order_lines_change_order_idx ON sale_order_lines (change_order_id) WHERE change_order_id IS NOT NULL;
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('change_order', 'Nachtrag', 'NT-', 5, 1)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* ───────────── Nachtrag ───────────── */

CREATE OR REPLACE FUNCTION change_order_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_today date := kraken_local_day(now());
  v_state text;
  v_number text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'announced') THEN
      RAISE EXCEPTION 'Der Nachtrag % ist angeboten oder entschieden – bitte zurückziehen bzw. archivieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  -- entschieden: beauftragt bleibt beauftragt; abgelehnt/zurückgezogen nur zurück in Bearbeitung
  IF TG_OP = 'UPDATE' AND OLD.state IN ('approved', 'rejected', 'cancelled') THEN
    IF OLD.state <> 'approved' AND NEW.state = 'draft' THEN
      NULL;
    ELSIF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['notes', 'amount', 'notified_due', 'notified_late', 'active', 'updated_at', 'updated_by'])
          AND NOT EXISTS (SELECT 1 FROM partners p WHERE p.id = OLD.partner_id AND p.anonymized_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Der Nachtrag % ist % und lässt sich nicht mehr ändern', OLD.number,
        CASE OLD.state WHEN 'approved' THEN 'beauftragt' WHEN 'rejected' THEN 'abgelehnt' ELSE 'zurückgezogen' END
        USING ERRCODE = 'KR409';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.state NOT IN ('draft', 'announced') THEN
    RAISE EXCEPTION 'Nachträge werden in Bearbeitung oder angekündigt angelegt' USING ERRCODE = 'KR400';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    RAISE EXCEPTION 'Der Auftrag eines Nachtrags lässt sich nicht ändern' USING ERRCODE = 'KR400', HINT = 'orderId';
  END IF;

  -- Auftrag: beauftragt (beim Anlegen und beim Beauftragen des Nachtrags)
  SELECT o.state, o.number, o.partner_id, o.project_id, o.company_id INTO v_state, v_number, NEW.partner_id, NEW.project_id, NEW.company_id
    FROM sale_orders o WHERE o.id = NEW.order_id;
  IF v_state <> 'confirmed' AND (TG_OP = 'INSERT' OR (NEW.state = 'approved' AND OLD.state <> 'approved')) THEN
    RAISE EXCEPTION 'Der Auftrag % ist %', v_number,
      CASE v_state WHEN 'done' THEN 'abgeschlossen – Nachträge nur zu laufenden Aufträgen' WHEN 'cancel' THEN 'storniert'
                   ELSE 'noch nicht beauftragt – Änderungen bitte im Angebot selbst' END
      USING ERRCODE = 'KR409', HINT = 'orderId';
  END IF;

  NEW.name := btrim(NEW.name);
  IF NEW.name = '' THEN
    RAISE EXCEPTION 'Bitte den Gegenstand des Nachtrags angeben' USING ERRCODE = 'KR400', HINT = 'name';
  END IF;
  IF NEW.ordered_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Anordnung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'orderedOn';
  END IF;
  IF NEW.started_on > v_today THEN
    RAISE EXCEPTION 'Der Beginn der Ausführung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'startedOn';
  END IF;

  -- Stand und Daten
  IF NEW.state IN ('announced', 'offered') OR (NEW.state = 'approved' AND NEW.announced_on IS NULL AND NEW.offered_on IS NOT NULL) THEN
    NEW.announced_on := coalesce(NEW.announced_on, NEW.offered_on, v_today);
  END IF;
  IF NEW.state = 'offered' THEN
    NEW.offered_on := coalesce(NEW.offered_on, v_today);
    NEW.response_due := coalesce(NEW.response_due, NEW.offered_on + 14);
  END IF;
  IF NEW.announced_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Ankündigung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'announcedOn';
  END IF;
  IF NEW.offered_on > v_today THEN
    RAISE EXCEPTION 'Das Datum des Angebots liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'offeredOn';
  END IF;
  IF NEW.response_due < NEW.offered_on THEN
    RAISE EXCEPTION 'Die Antwortfrist endet vor dem Angebot' USING ERRCODE = 'KR400', HINT = 'responseDue';
  END IF;
  IF NEW.state IN ('offered', 'approved') AND (TG_OP = 'INSERT' OR OLD.state <> NEW.state)
     AND NOT EXISTS (SELECT 1 FROM change_order_lines WHERE change_order_id = NEW.id AND active) THEN
    RAISE EXCEPTION 'Der Nachtrag hat keine Positionen' USING ERRCODE = 'KR400';
  END IF;
  IF NEW.state = 'approved' THEN
    NEW.approved_on := coalesce(NEW.approved_on, v_today);
    IF NEW.approved_on > v_today THEN
      RAISE EXCEPTION 'Das Datum der Beauftragung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'approvedOn';
    END IF;
  END IF;
  IF NEW.state = 'rejected' THEN
    NEW.rejected_on := coalesce(NEW.rejected_on, v_today);
    IF nullif(btrim(coalesce(NEW.rejection_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Bitte den Grund der Ablehnung eintragen' USING ERRCODE = 'KR400', HINT = 'rejectionReason';
    END IF;
  END IF;
  IF NEW.state = 'draft' THEN
    NEW.approved_on := NULL;
    NEW.rejected_on := NULL;
  END IF;

  -- zusätzliche Leistung (§ 2 Abs. 6 Nr. 1 VOB/B) und Behinderung (§ 6 Abs. 1 VOB/B): vor Beginn ankündigen
  NEW.announcement_late := NEW.kind IN ('added', 'delay') AND NEW.started_on IS NOT NULL AND (NEW.announced_on IS NULL OR NEW.announced_on > NEW.started_on);
  IF NOT NEW.announcement_late THEN NEW.notified_late := false; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER change_order_logic BEFORE INSERT OR UPDATE OR DELETE ON change_orders FOR EACH ROW EXECUTE FUNCTION change_order_logic();
--> statement-breakpoint

-- Beauftragt: Positionen unter der Überschrift „Nachtrag …“ ans Ende des Auftrags; Preise wie vereinbart (von Hand)
CREATE OR REPLACE FUNCTION change_order_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_seq int;
  v_line int;
  l record;
BEGIN
  PERFORM set_config('kraken.change_order_apply', NEW.id::text, true);
  SELECT coalesce(max(sequence), 0) INTO v_seq FROM sale_order_lines WHERE order_id = NEW.order_id;
  v_seq := v_seq + 10;
  INSERT INTO sale_order_lines (order_id, sequence, description, display_type, level, change_order_id, created_by, updated_by)
    VALUES (NEW.order_id, v_seq, left('Nachtrag ' || NEW.number || ': ' || NEW.name || coalesce(' (' || NEW.customer_ref || ')', ''), 500),
            'section', 1, NEW.id, NEW.updated_by, NEW.updated_by);
  FOR l IN SELECT * FROM change_order_lines WHERE change_order_id = NEW.id AND active ORDER BY sequence, id LOOP
    v_seq := v_seq + 10;
    INSERT INTO sale_order_lines (order_id, sequence, position_no, product_id, description, long_text, quantity, uom_id, unit_price, tax_rate,
                                  price_manual, change_order_id, created_by, updated_by)
      VALUES (NEW.order_id, v_seq, l.position_no, l.product_id, l.description, l.long_text, l.quantity, l.uom_id, l.unit_price, l.tax_rate,
              true, NEW.id, NEW.updated_by, NEW.updated_by)
      RETURNING id INTO v_line;
    UPDATE change_order_lines SET order_line_id = v_line WHERE id = l.id;
  END LOOP;
  PERFORM set_config('kraken.change_order_apply', '', true);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER change_order_apply AFTER UPDATE OF state ON change_orders FOR EACH ROW
  WHEN (NEW.state = 'approved' AND OLD.state <> 'approved') EXECUTE FUNCTION change_order_apply();
--> statement-breakpoint

/* ───────────── Positionen ───────────── */

CREATE OR REPLACE FUNCTION change_order_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_number text;
BEGIN
  SELECT c.state, c.number INTO v_state, v_number FROM change_orders c
    WHERE c.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.change_order_id ELSE NEW.change_order_id END;
  -- beim Beauftragen merkt sich die Position ihre Auftragsposition (subtotal ist hier noch nicht berechnet)
  IF TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['order_line_id', 'subtotal', 'updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;
  IF v_state NOT IN ('draft', 'announced', 'offered') THEN
    RAISE EXCEPTION 'Der Nachtrag % ist entschieden – Positionen lassen sich nicht mehr ändern', v_number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND NEW.change_order_id <> OLD.change_order_id THEN
    RAISE EXCEPTION 'Positionen bleiben in ihrem Nachtrag' USING ERRCODE = 'KR400', HINT = 'changeOrderId';
  END IF;
  NEW.description := btrim(NEW.description);
  IF NEW.description = '' THEN
    RAISE EXCEPTION 'Produkt oder Beschreibung angeben' USING ERRCODE = 'KR400', HINT = 'description';
  END IF;
  NEW.order_line_id := CASE WHEN TG_OP = 'UPDATE' THEN OLD.order_line_id END;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER change_order_line_guard BEFORE INSERT OR UPDATE OR DELETE ON change_order_lines FOR EACH ROW EXECUTE FUNCTION change_order_line_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION change_order_amount_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_id int := CASE WHEN TG_OP = 'DELETE' THEN OLD.change_order_id ELSE NEW.change_order_id END;
  v_sum numeric;
BEGIN
  SELECT coalesce(sum(subtotal), 0) INTO v_sum FROM change_order_lines WHERE change_order_id = v_id AND active;
  UPDATE change_orders SET amount = v_sum WHERE id = v_id AND amount <> v_sum;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER change_order_amount_refresh AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, active ON change_order_lines FOR EACH ROW
  EXECUTE FUNCTION change_order_amount_refresh();
--> statement-breakpoint

-- Auftragspositionen aus einem Nachtrag: entstehen nur beim Beauftragen (change_order_apply) und bleiben im Auftrag
CREATE OR REPLACE FUNCTION sale_order_line_change_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.change_order_id IS NOT NULL AND NEW.order_id <> OLD.order_id THEN
    RAISE EXCEPTION 'Positionen aus einem Nachtrag bleiben in ihrem Auftrag' USING ERRCODE = 'KR400', HINT = 'orderId';
  END IF;
  IF NEW.change_order_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.change_order_id IS DISTINCT FROM OLD.change_order_id)
     AND coalesce(current_setting('kraken.change_order_apply', true), '') <> NEW.change_order_id::text THEN
    RAISE EXCEPTION 'Positionen aus einem Nachtrag entstehen nur beim Beauftragen des Nachtrags' USING ERRCODE = 'KR400', HINT = 'changeOrderId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_change_order_guard BEFORE INSERT OR UPDATE OF change_order_id, order_id ON sale_order_lines FOR EACH ROW
  EXECUTE FUNCTION sale_order_line_change_order_guard();
--> statement-breakpoint

/* ───────────── Erinnerungen (täglich) ───────────── */

CREATE OR REPLACE FUNCTION change_order_remind() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
BEGIN
  -- angeboten, Antwortfrist verstrichen: nachfassen (einmal je Frist)
  FOR r IN SELECT c.id, c.number, c.name, c.offered_on, c.response_due, c.amount, c.company_id, p.name AS customer
           FROM change_orders c LEFT JOIN partners p ON p.id = c.partner_id
           WHERE c.active AND c.state = 'offered' AND c.response_due < v_today AND c.notified_due IS DISTINCT FROM c.response_due LOOP
    PERFORM kraken_notify(kraken_users_with('change_order.write', r.company_id), 'Nachtrag ohne Antwort: ' || r.number || ' – ' || coalesce(r.customer, r.name),
      '„' || r.name || '“ über ' || translate(to_char(r.amount, 'FM999,999,990.00'), ',.', '.,') || ' € netto, angeboten am ' || to_char(r.offered_on, 'DD.MM.YYYY')
        || ', Antwort erbeten bis ' || to_char(r.response_due, 'DD.MM.YYYY') || '. Bitte nachfassen. Bei BGB-Verträgen: Hat der Besteller die Änderung angeordnet, '
        || 'dürfen ohne Einigung 80 % des Angebots in Abschlagsrechnungen (§ 650c Abs. 3 BGB).',
      '/m/change_order/' || r.id, 'billing', 'change_order', r.id);
    UPDATE change_orders SET notified_due = r.response_due WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- zusätzliche Leistung bzw. Behinderung begonnen, aber nicht (rechtzeitig) angekündigt: sofort schriftlich nachholen
  FOR r IN SELECT c.id, c.number, c.name, c.kind, c.started_on, c.company_id, p.name AS customer
           FROM change_orders c LEFT JOIN partners p ON p.id = c.partner_id
           WHERE c.active AND c.state = 'draft' AND c.announcement_late AND NOT c.notified_late LOOP
    PERFORM kraken_notify(kraken_users_with('change_order.write', r.company_id), 'Nachtrag nicht angekündigt: ' || r.number || ' – ' || coalesce(r.customer, r.name),
      CASE WHEN r.kind = 'delay' THEN 'Die Behinderung besteht seit ' || to_char(r.started_on, 'DD.MM.YYYY') || ' – bitte unverzüglich schriftlich anzeigen (§ 6 Abs. 1 VOB/B).'
           ELSE 'Mit „' || r.name || '“ wurde am ' || to_char(r.started_on, 'DD.MM.YYYY') || ' begonnen – der Anspruch auf zusätzliche Vergütung muss vor Beginn angekündigt werden (§ 2 Abs. 6 Nr. 1 VOB/B). Bitte sofort „Mehrkosten ankündigen“.' END,
      '/m/change_order/' || r.id, 'billing', 'change_order', r.id);
    UPDATE change_orders SET notified_late = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON change_orders FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('change_order');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON change_order_lines FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('change_order_line');
--> statement-breakpoint

/* ───────────── Datenschutz ───────────── */

CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON change_orders FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
-- Kunde anonymisiert: Namen der Anordnenden und Notizen entfernen (Nachtrag und Beträge bleiben für die Buchhaltung)
CREATE OR REPLACE FUNCTION change_order_partner_anonymized() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_ids int[] := ARRAY(SELECT id FROM change_orders WHERE partner_id = NEW.id);
BEGIN
  UPDATE change_orders SET ordered_by = NULL, notes = NULL, updated_at = now(), updated_by = NEW.updated_by WHERE id = ANY (v_ids);
  PERFORM privacy_scrub_traces('change_order', v_ids);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER change_order_partner_anonymized AFTER UPDATE OF anonymized_at ON partners FOR EACH ROW
  WHEN (OLD.anonymized_at IS NULL AND NEW.anonymized_at IS NOT NULL) EXECUTE FUNCTION change_order_partner_anonymized();
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'change_order.read', 'change_order.create', 'change_order.write', 'change_order.delete',
    'change_order_line.read', 'change_order_line.create', 'change_order_line.write', 'change_order_line.delete']) ORDER BY 1)
  WHERE name IN ('Faktura', 'Vertrieb');
--> statement-breakpoint
-- Projektleitung (Disposition) sieht die Nachträge ihrer Projekte, Node-RED liest
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['change_order.read', 'change_order_line.read']) ORDER BY 1)
  WHERE name IN ('Disposition', 'Prozesse (Node-RED)');
