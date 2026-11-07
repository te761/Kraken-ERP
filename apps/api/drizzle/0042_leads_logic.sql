/* Vertrieb: Leads (Anfragen von Privat- und Geschäftskunden) bis zum Auftrag.
   Phase → Status und Wahrscheinlichkeit, Pflichtangaben, Vorrücken bei Vor-Ort-Termin/Angebot,
   gewonnen beim Beauftragen eines Angebots (andere Varianten verfallen), verloren storniert offene Angebote,
   Wahlpositionen zählen nicht zur Angebotssumme und entfallen beim Beauftragen, Wiedervorlagen erinnern. */

ALTER TABLE lead_stages ADD CONSTRAINT lead_stages_kind_ck CHECK (kind IN ('open', 'visit', 'quote', 'won', 'lost'));
--> statement-breakpoint
ALTER TABLE lead_stages ADD CONSTRAINT lead_stages_probability_ck CHECK (probability BETWEEN 0 AND 100);
--> statement-breakpoint
ALTER TABLE leads ADD CONSTRAINT leads_customer_type_ck CHECK (customer_type IN ('private', 'business'));
--> statement-breakpoint
ALTER TABLE leads ADD CONSTRAINT leads_state_ck CHECK (state IN ('open', 'won', 'lost'));
--> statement-breakpoint
ALTER TABLE leads ADD CONSTRAINT leads_probability_ck CHECK (probability BETWEEN 0 AND 100);
--> statement-breakpoint
CREATE INDEX sale_orders_lead_idx ON sale_orders (lead_id) WHERE lead_id IS NOT NULL;
--> statement-breakpoint

/* erste aktive Phase einer Art (für open: die erste offene überhaupt) */
CREATE OR REPLACE FUNCTION lead_stage_of(p_kind text) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT id FROM lead_stages
  WHERE active AND (kind = p_kind OR (p_kind = 'open' AND kind IN ('open', 'visit', 'quote')))
  ORDER BY sequence, id LIMIT 1;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION lead_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p partners;
  parent_name text;
  st lead_stages;
  target lead_stages;
  v_area text;
BEGIN
  -- Kontaktdaten aus dem Kontakt übernehmen, wo die Anfrage nichts sagt; Art folgt dem Kontakt
  IF NEW.partner_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id) THEN
    SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
    SELECT name INTO parent_name FROM partners WHERE id = p.parent_id;
    NEW.customer_type := CASE WHEN p.is_company OR p.parent_id IS NOT NULL THEN 'business' ELSE 'private' END;
    IF p.is_company THEN
      NEW.company_name := coalesce(NEW.company_name, p.name);
    ELSE
      NEW.contact_name := coalesce(NEW.contact_name, p.name);
      NEW.company_name := coalesce(NEW.company_name, parent_name);
    END IF;
    NEW.email := coalesce(NEW.email, p.email);
    NEW.phone := coalesce(NEW.phone, p.phone, p.mobile);
    IF NEW.street IS NULL AND NEW.city IS NULL THEN
      NEW.street := p.street;
      NEW.zip := p.zip;
      NEW.city := p.city;
    END IF;
    NEW.company_id := coalesce(NEW.company_id, p.company_id);
  END IF;
  NEW.contact_name := nullif(btrim(NEW.contact_name), '');
  NEW.company_name := nullif(btrim(NEW.company_name), '');
  IF NEW.partner_id IS NULL AND NEW.contact_name IS NULL AND NEW.company_name IS NULL THEN
    RAISE EXCEPTION 'Bitte einen Kontakt wählen oder einen Namen angeben' USING ERRCODE = 'KR400', HINT = 'contactName';
  END IF;
  IF NEW.partner_id IS NULL AND NEW.customer_type = 'business' AND NEW.company_name IS NULL THEN
    RAISE EXCEPTION 'Bei Geschäftskunden bitte die Firma angeben' USING ERRCODE = 'KR400', HINT = 'companyName';
  END IF;
  IF nullif(btrim(NEW.name), '') IS NULL THEN
    SELECT name INTO v_area FROM business_areas WHERE id = NEW.business_area_id;
    NEW.name := concat_ws(' – ', v_area, coalesce(NEW.company_name, NEW.contact_name));
  END IF;

  -- Phase: Standard die erste; Vor-Ort-Termin rückt vor
  IF NEW.stage_id IS NULL THEN NEW.stage_id := lead_stage_of('open'); END IF;
  IF NEW.stage_id IS NULL THEN
    RAISE EXCEPTION 'Es ist keine Phase für Leads angelegt' USING ERRCODE = 'KR400', HINT = 'stageId';
  END IF;
  SELECT * INTO st FROM lead_stages WHERE id = NEW.stage_id;
  IF NEW.site_visit_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.site_visit_at IS NULL) AND st.kind IN ('open') THEN
    SELECT * INTO target FROM lead_stages WHERE id = lead_stage_of('visit');
    IF target.id IS NOT NULL AND target.sequence > st.sequence THEN
      NEW.stage_id := target.id;
      st := target;
    END IF;
  END IF;

  NEW.state := CASE st.kind WHEN 'won' THEN 'won' WHEN 'lost' THEN 'lost' ELSE 'open' END;
  IF TG_OP = 'INSERT' OR NEW.stage_id IS DISTINCT FROM OLD.stage_id THEN
    NEW.probability := CASE NEW.state WHEN 'won' THEN 100 WHEN 'lost' THEN 0 ELSE st.probability END;
  END IF;

  IF NEW.state = 'lost' AND NEW.lost_reason_id IS NULL THEN
    RAISE EXCEPTION 'Bitte angeben, warum der Lead verloren ist („Verloren“)' USING ERRCODE = 'KR400', HINT = 'lostReasonId';
  END IF;
  IF NEW.state = 'won' AND NEW.partner_id IS NULL THEN
    RAISE EXCEPTION 'Für einen gewonnenen Lead braucht es einen Kontakt – zuerst ein Angebot erstellen oder einen Kontakt wählen'
      USING ERRCODE = 'KR400', HINT = 'partnerId';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = 'won' AND NEW.state <> 'won' AND EXISTS (SELECT 1 FROM sale_orders WHERE id = OLD.order_id AND state IN ('confirmed', 'done')) THEN
      RAISE EXCEPTION 'Der Lead ist mit einem beauftragten Auftrag gewonnen – erst den Auftrag stornieren' USING ERRCODE = 'KR409', HINT = 'stageId';
    END IF;
    IF OLD.state = 'lost' AND NEW.state <> 'lost' THEN
      NEW.lost_reason_id := NULL;
      NEW.lost_note := NULL;
    END IF;
    IF NEW.next_action_on IS DISTINCT FROM OLD.next_action_on THEN NEW.reminded_on := NULL; END IF;
  END IF;
  IF NEW.state = 'open' THEN
    NEW.closed_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state THEN
    NEW.closed_at := now();
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lead_guard BEFORE INSERT OR UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION lead_guard();
--> statement-breakpoint

/* Verloren → offene Angebote des Leads stornieren */
CREATE OR REPLACE FUNCTION lead_closed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'lost' AND OLD.state <> 'lost' THEN
    UPDATE sale_orders SET state = 'cancel', updated_at = now() WHERE lead_id = NEW.id AND state IN ('draft', 'sent');
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- ohne Spaltenliste: den Status setzt der Guard aus der Phase, er steht also nie selbst im UPDATE
CREATE TRIGGER lead_closed AFTER UPDATE ON leads FOR EACH ROW WHEN (NEW.state IS DISTINCT FROM OLD.state) EXECUTE FUNCTION lead_closed();
--> statement-breakpoint

/* Angebotssumme des Leads = höchstes gültiges Angebot (Varianten werden nicht addiert);
   gibt es eins, ist das auch der erwartete Umsatz */
CREATE OR REPLACE FUNCTION lead_quote_refresh(lid int) RETURNS void LANGUAGE sql AS $$
  UPDATE leads l SET quoted_amount = q.amount,
    expected_revenue = CASE WHEN q.amount > 0 THEN q.amount ELSE l.expected_revenue END
  FROM (SELECT coalesce(max(amount_untaxed), 0) AS amount FROM sale_orders WHERE lead_id = lid AND state <> 'cancel' AND active) q
  WHERE l.id = lid AND l.quoted_amount IS DISTINCT FROM q.amount;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION sale_order_lead_sync() RETURNS trigger LANGUAGE plpgsql AS $$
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
    -- Beauftragt → Lead gewonnen, andere Varianten verfallen
    IF l.state <> 'won' THEN
      UPDATE leads SET stage_id = lead_stage_of('won'), order_id = NEW.id,
        project_id = coalesce(project_id, NEW.project_id), partner_id = coalesce(partner_id, NEW.partner_id), updated_at = now()
      WHERE id = l.id;
    END IF;
    UPDATE sale_orders SET state = 'cancel', updated_at = now() WHERE lead_id = NEW.lead_id AND id <> NEW.id AND state IN ('draft', 'sent');
  ELSIF NEW.project_id IS NOT NULL AND l.order_id = NEW.id AND l.project_id IS NULL THEN
    UPDATE leads SET project_id = NEW.project_id, updated_at = now() WHERE id = l.id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_lead_sync AFTER INSERT OR UPDATE OF state, amount_untaxed, lead_id, project_id, active ON sale_orders
  FOR EACH ROW EXECUTE FUNCTION sale_order_lead_sync();
--> statement-breakpoint

/* Wahlpositionen zählen nicht zur Auftragssumme */
CREATE OR REPLACE FUNCTION sale_order_amounts(oid int) RETURNS void LANGUAGE sql AS $$
  UPDATE sale_orders o SET
    amount_untaxed = coalesce((SELECT sum(subtotal) FROM sale_order_lines WHERE order_id = oid AND active AND NOT optional), 0),
    amount_invoiced = coalesce((
      SELECT sum(il.subtotal) FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE i.kind = 'invoice' AND i.state IN ('posted', 'paid') AND il.active
        AND (il.order_line_id IN (SELECT id FROM sale_order_lines WHERE order_id = oid) OR (il.order_line_id IS NULL AND i.order_id = oid))
    ), 0)
  WHERE o.id = oid;
$$;
--> statement-breakpoint
DROP TRIGGER sale_order_line_changed ON sale_order_lines;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, discount, order_id, active, optional ON sale_order_lines
  FOR EACH ROW EXECUTE FUNCTION sale_order_line_changed();
--> statement-breakpoint

/* Wiedervorlagen: am Tag der Wiedervorlage einmal erinnern (Verantwortliche/r, sonst alle mit lead.write) */
CREATE OR REPLACE FUNCTION lead_followup_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_users int[];
  n int := 0;
BEGIN
  FOR r IN
    SELECT l.id, l.name, l.next_action, l.next_action_on, l.user_id, l.company_id, coalesce(l.company_name, l.contact_name) AS who
    FROM leads l
    WHERE l.active AND l.state = 'open' AND l.next_action_on IS NOT NULL AND l.next_action_on <= current_date AND l.reminded_on IS NULL
  LOOP
    v_users := CASE WHEN r.user_id IS NOT NULL THEN ARRAY[r.user_id] ELSE kraken_users_with('lead.write', r.company_id) END;
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users,
        CASE WHEN r.next_action_on < current_date THEN 'Wiedervorlage überfällig: ' ELSE 'Wiedervorlage heute: ' END || r.name,
        concat_ws(' – ', coalesce(r.next_action, 'Nachfassen'), r.who, 'seit ' || to_char(r.next_action_on, 'DD.MM.YYYY')),
        '/m/lead/' || r.id, 'lead_followup', 'lead', r.id);
      n := n + 1;
    END IF;
    UPDATE leads SET reminded_on = current_date WHERE id = r.id;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON leads FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('lead');
--> statement-breakpoint

/* ───────────── Start-Phasen, Quellen, Verlustgründe (frei änderbar), Nummernkreis, Rechte ───────────── */

INSERT INTO lead_stages (name, sequence, kind, probability, folded) VALUES
  ('Neu', 10, 'open', 10, false),
  ('Vor-Ort-Termin', 20, 'visit', 30, false),
  ('Angebot', 30, 'quote', 50, false),
  ('Verhandlung', 40, 'quote', 70, false),
  ('Gewonnen', 50, 'won', 100, false),
  ('Verloren', 60, 'lost', 0, true);
--> statement-breakpoint
INSERT INTO lead_sources (name, sequence) VALUES
  ('Website', 10), ('Telefon', 20), ('E-Mail', 30), ('Empfehlung', 40), ('Bestandskunde', 50),
  ('Messe / Veranstaltung', 60), ('Vergleichsportal', 70), ('Ausschreibung', 80);
--> statement-breakpoint
INSERT INTO lead_lost_reasons (name, sequence) VALUES
  ('Preis zu hoch', 10), ('Anderer Anbieter', 20), ('Projekt verschoben', 30), ('Förderung / Finanzierung fehlt', 40),
  ('Technisch nicht machbar', 50), ('Keine Rückmeldung', 60), ('Kein Bedarf mehr', 70);
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('lead', 'Lead', 'LD-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['lead.read', 'lead_stage.read', 'lead_source.read', 'lead_lost_reason.read']) ORDER BY 1)
  WHERE name IN ('Faktura', 'Prozesse (Node-RED)');
