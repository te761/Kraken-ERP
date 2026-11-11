/* ───────────── Kundendienst: Tickets ─────────────
   Phase → Status, Fristen aus der Kategorie (dringend: halbe Zeit), gelöst-Zeitpunkt,
   Benachrichtigung bei neuem Ticket und Erinnerung bei überschrittener Frist. */

ALTER TABLE ticket_stages ADD CONSTRAINT ticket_stages_kind_chk CHECK (kind IN ('new', 'progress', 'waiting', 'solved', 'cancelled'));
--> statement-breakpoint
ALTER TABLE tickets ADD CONSTRAINT tickets_priority_chk CHECK (priority IN ('0', '1', '2', '3'));
--> statement-breakpoint
ALTER TABLE tickets ADD CONSTRAINT tickets_channel_chk CHECK (channel IN ('email', 'web', 'phone', 'manual'));
--> statement-breakpoint
ALTER TABLE tickets ADD CONSTRAINT tickets_contact_chk CHECK (partner_id IS NOT NULL OR contact_email IS NOT NULL OR contact_phone IS NOT NULL OR contact_name IS NOT NULL);
--> statement-breakpoint
ALTER TABLE ticket_categories ADD CONSTRAINT ticket_categories_hours_chk CHECK (coalesce(response_hours, 1) > 0 AND coalesce(resolve_hours, 1) > 0);
--> statement-breakpoint

/* erste aktive Phase einer Art */
CREATE OR REPLACE FUNCTION ticket_stage_of(p_kind text) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT id FROM ticket_stages WHERE active AND kind = p_kind ORDER BY sequence, id LIMIT 1;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_kind text;
  c ticket_categories;
  v_factor numeric;
  v_start timestamptz;
BEGIN
  IF NEW.stage_id IS NULL THEN NEW.stage_id := ticket_stage_of('new'); END IF;
  IF NEW.stage_id IS NULL THEN
    RAISE EXCEPTION 'Es gibt keine aktive Phase „Neu“ für Tickets' USING ERRCODE = 'KR400', HINT = 'stageId';
  END IF;
  SELECT kind INTO v_kind FROM ticket_stages WHERE id = NEW.stage_id;
  NEW.state := v_kind;

  -- gelöst/storniert: Zeitpunkt merken; wieder geöffnet: Frist läuft weiter
  IF v_kind IN ('solved', 'cancelled') THEN
    NEW.solved_at := coalesce(NEW.solved_at, now());
  ELSE
    NEW.solved_at := NULL;
  END IF;

  -- Kontakt aus dem Kunden übernehmen, wenn leer
  IF NEW.partner_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id) THEN
    SELECT coalesce(NEW.contact_email, p.email), coalesce(NEW.contact_phone, p.phone, p.mobile), coalesce(NEW.contact_name, p.name)
      INTO NEW.contact_email, NEW.contact_phone, NEW.contact_name
      FROM partners p WHERE p.id = NEW.partner_id;
  END IF;

  -- Gerät gehört zum Kunden; Vertrag gehört zum Kunden
  IF NEW.device_id IS NOT NULL AND NEW.partner_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM devices d WHERE d.id = NEW.device_id AND d.partner_id IS NOT NULL AND d.partner_id <> NEW.partner_id) THEN
    RAISE EXCEPTION 'Das Gerät gehört einem anderen Kunden' USING ERRCODE = 'KR400', HINT = 'deviceId';
  END IF;
  IF NEW.service_contract_id IS NOT NULL AND NEW.partner_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM service_contracts s WHERE s.id = NEW.service_contract_id AND s.partner_id <> NEW.partner_id) THEN
    RAISE EXCEPTION 'Der Vertrag gehört einem anderen Kunden' USING ERRCODE = 'KR400', HINT = 'serviceContractId';
  END IF;

  -- Kategorie: zuständige Person und Fristen (neu berechnet, solange noch nicht reagiert/gelöst)
  IF NEW.category_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.priority IS DISTINCT FROM OLD.priority) THEN
    SELECT * INTO c FROM ticket_categories WHERE id = NEW.category_id;
    NEW.user_id := coalesce(NEW.user_id, c.user_id);
    v_factor := CASE NEW.priority WHEN '3' THEN 0.5 WHEN '0' THEN 2 ELSE 1 END;
    v_start := CASE WHEN TG_OP = 'INSERT' THEN coalesce(NEW.created_at, now()) ELSE OLD.created_at END;
    IF NEW.first_response_at IS NULL THEN
      NEW.response_due := v_start + make_interval(mins => round(c.response_hours * 60 * v_factor)::int);
    END IF;
    IF NEW.solved_at IS NULL THEN
      NEW.resolve_due := v_start + make_interval(mins => round(c.resolve_hours * 60 * v_factor)::int);
    END IF;
    NEW.escalated := '';
  ELSIF NEW.category_id IS NULL AND TG_OP = 'UPDATE' AND OLD.category_id IS NOT NULL THEN
    NEW.response_due := NULL;
    NEW.resolve_due := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ticket_guard BEFORE INSERT OR UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION ticket_guard();
--> statement-breakpoint

/* Neues Ticket: zuständige Person, sonst alle mit Schreibrecht im Unternehmen */
CREATE OR REPLACE FUNCTION ticket_created() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_users int[];
BEGIN
  v_users := CASE WHEN NEW.user_id IS NOT NULL THEN ARRAY[NEW.user_id] ELSE kraken_users_with('ticket.write', NEW.company_id) END;
  -- wer es selbst anlegt, braucht keine Nachricht
  v_users := array_remove(v_users, NEW.created_by);
  IF coalesce(array_length(v_users, 1), 0) > 0 THEN
    PERFORM kraken_notify(v_users,
      CASE WHEN NEW.priority = '3' THEN 'Dringendes Ticket ' ELSE 'Neues Ticket ' END || NEW.number || ': ' || NEW.name,
      concat_ws(' – ', coalesce((SELECT name FROM partners WHERE id = NEW.partner_id), NEW.contact_name, NEW.contact_email),
        'Reaktion bis ' || to_char(NEW.response_due AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI')),
      '/m/ticket/' || NEW.id, 'ticket_new', 'ticket', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER ticket_created AFTER INSERT ON tickets FOR EACH ROW EXECUTE FUNCTION ticket_created();
--> statement-breakpoint

/* Neu zugewiesen: die neue Person erfährt es */
CREATE OR REPLACE FUNCTION ticket_assigned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id AND NEW.user_id IS DISTINCT FROM NEW.updated_by THEN
    PERFORM kraken_notify(ARRAY[NEW.user_id], 'Ticket ' || NEW.number || ' an dich: ' || NEW.name,
      coalesce((SELECT name FROM partners WHERE id = NEW.partner_id), NEW.contact_name, NEW.contact_email),
      '/m/ticket/' || NEW.id, 'ticket_assigned', 'ticket', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER ticket_assigned AFTER UPDATE OF user_id ON tickets FOR EACH ROW EXECUTE FUNCTION ticket_assigned();
--> statement-breakpoint

/* Fristen überschritten: einmal je Frist erinnern (zuständige Person, sonst alle mit Schreibrecht) */
CREATE OR REPLACE FUNCTION ticket_sla_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_users int[];
  v_kind text;
  n int := 0;
BEGIN
  FOR r IN
    SELECT t.id, t.number, t.name, t.user_id, t.company_id, t.escalated, t.response_due, t.resolve_due, t.first_response_at
    FROM tickets t
    WHERE t.state NOT IN ('solved', 'cancelled')
      AND ((t.first_response_at IS NULL AND t.response_due < now() AND position('r' in t.escalated) = 0)
        OR (t.resolve_due < now() AND position('l' in t.escalated) = 0))
  LOOP
    v_kind := CASE WHEN r.resolve_due < now() AND position('l' in r.escalated) = 0 THEN 'l' ELSE 'r' END;
    v_users := CASE WHEN r.user_id IS NOT NULL THEN ARRAY[r.user_id] ELSE kraken_users_with('ticket.write', r.company_id) END;
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users,
        CASE v_kind WHEN 'l' THEN 'Lösungsfrist überschritten: ' ELSE 'Reaktionsfrist überschritten: ' END || r.number,
        r.name, '/m/ticket/' || r.id, 'ticket_sla', 'ticket', r.id);
    END IF;
    -- eine überschrittene Lösungsfrist schließt die Reaktions-Erinnerung mit ein
    UPDATE tickets SET escalated = CASE WHEN v_kind = 'l' THEN 'rl' ELSE escalated || 'r' END WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON tickets FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('ticket');
--> statement-breakpoint
CREATE INDEX tickets_custom_idx ON tickets USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON tickets FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('ticket');
--> statement-breakpoint

/* Start-Phasen und -Kategorien (frei änderbar), Nummernkreis, Rechte */
INSERT INTO ticket_stages (name, sequence, kind, folded) VALUES
  ('Neu', 10, 'new', false),
  ('In Bearbeitung', 20, 'progress', false),
  ('Wartet auf Kunde', 30, 'waiting', false),
  ('Gelöst', 40, 'solved', false),
  ('Storniert', 50, 'cancelled', true);
--> statement-breakpoint
INSERT INTO ticket_categories (name, response_hours, resolve_hours, sequence) VALUES
  ('Störung', 4, 24, 10),
  ('Anfrage', 24, 72, 20),
  ('Reklamation', 8, 72, 30),
  ('Rechnung', 24, 120, 40);
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('ticket', 'Ticket', 'TK-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['ticket.read', 'ticket.create', 'ticket.write', 'ticket_category.read', 'ticket_stage.read']) ORDER BY 1)
  WHERE name IN ('Disposition', 'Vertrieb');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['ticket.read', 'ticket.create', 'ticket.write', 'ticket_category.read', 'ticket_stage.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
