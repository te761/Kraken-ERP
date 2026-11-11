/* ───────────── Ticket-Teams je Abteilung (extern: Kunden, intern: Mitarbeitende, z. B. IT) ───────────── */

ALTER TABLE tickets DROP CONSTRAINT tickets_channel_chk;
--> statement-breakpoint
ALTER TABLE tickets ADD CONSTRAINT tickets_channel_chk CHECK (channel IN ('email', 'web', 'phone', 'manual', 'portal'));
--> statement-breakpoint
ALTER TABLE tickets DROP CONSTRAINT tickets_contact_chk;
--> statement-breakpoint
ALTER TABLE tickets ADD CONSTRAINT tickets_contact_chk CHECK (partner_id IS NOT NULL OR requester_id IS NOT NULL OR contact_email IS NOT NULL OR contact_phone IS NOT NULL OR contact_name IS NOT NULL);
--> statement-breakpoint
ALTER TABLE ticket_teams ADD CONSTRAINT ticket_teams_email_chk CHECK (email IS NULL OR email = lower(btrim(email)));
--> statement-breakpoint

/* Wer zu einem Team gehört: Mitglieder, Leitung und (falls gesetzt) alle Benutzer der Abteilung */
CREATE OR REPLACE FUNCTION ticket_team_users(p_team int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT x.uid), '{}') FROM (
    SELECT m.user_id AS uid FROM ticket_team_members m WHERE m.team_id = p_team
    UNION SELECT t.leader_id FROM ticket_teams t WHERE t.id = p_team AND t.leader_id IS NOT NULL
    UNION SELECT e.user_id FROM ticket_teams t JOIN employees e ON e.department_id = t.department_id AND e.active
      WHERE t.id = p_team AND e.user_id IS NOT NULL
  ) x JOIN users u ON u.id = x.uid AND u.active;
$$;
--> statement-breakpoint

/* Wer von einem Ticket erfährt: Bearbeiter/in, sonst das Team, sonst alle mit Schreibrecht */
CREATE OR REPLACE FUNCTION ticket_audience(p_user int, p_team int, p_company int) RETURNS int[] LANGUAGE plpgsql STABLE AS $$
DECLARE
  v int[];
BEGIN
  IF p_user IS NOT NULL THEN RETURN ARRAY[p_user]; END IF;
  IF p_team IS NOT NULL THEN
    v := ticket_team_users(p_team);
    IF coalesce(array_length(v, 1), 0) > 0 THEN RETURN v; END IF;
  END IF;
  RETURN kraken_users_with('ticket.write', p_company);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_kind text;
  c ticket_categories;
  v_factor numeric;
  v_start timestamptz;
  v_cat_team int;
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
    -- bei Firmen bleibt der Ansprechpartner leer (der Firmenname steht schon am Kunden)
    SELECT coalesce(NEW.contact_email, p.email), coalesce(NEW.contact_phone, p.phone, p.mobile), coalesce(NEW.contact_name, CASE WHEN NOT p.is_company THEN p.name END)
      INTO NEW.contact_email, NEW.contact_phone, NEW.contact_name
      FROM partners p WHERE p.id = NEW.partner_id;
  END IF;

  -- interne Anliegen: Kontakt aus dem Benutzer (dienstliche E-Mail aus dem Mitarbeiter, sonst Anmeldename)
  IF NEW.requester_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.requester_id IS DISTINCT FROM OLD.requester_id) THEN
    SELECT coalesce(NEW.contact_name, u.name),
           coalesce(NEW.contact_email, e.work_email, CASE WHEN u.login LIKE '%@%' THEN u.login END),
           coalesce(NEW.contact_phone, e.mobile, e.work_phone)
      INTO NEW.contact_name, NEW.contact_email, NEW.contact_phone
      FROM users u LEFT JOIN LATERAL (SELECT * FROM employees x WHERE x.user_id = u.id ORDER BY x.id LIMIT 1) e ON true
      WHERE u.id = NEW.requester_id;
  END IF;

  -- Team aus der Kategorie; Kategorie muss zum Team passen
  IF NEW.category_id IS NOT NULL THEN
    SELECT team_id INTO v_cat_team FROM ticket_categories WHERE id = NEW.category_id;
    IF NEW.team_id IS NULL THEN
      NEW.team_id := v_cat_team;
    ELSIF v_cat_team IS NOT NULL AND v_cat_team <> NEW.team_id THEN
      RAISE EXCEPTION 'Die Kategorie gehört zu einem anderen Team' USING ERRCODE = 'KR400', HINT = 'categoryId';
    END IF;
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

CREATE OR REPLACE FUNCTION ticket_created() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_users int[];
BEGIN
  v_users := array_remove(ticket_audience(NEW.user_id, NEW.team_id, NEW.company_id), NEW.created_by);
  IF coalesce(array_length(v_users, 1), 0) > 0 THEN
    PERFORM kraken_notify(v_users,
      CASE WHEN NEW.priority = '3' THEN 'Dringendes Ticket ' ELSE 'Neues Ticket ' END || NEW.number || ': ' || NEW.name,
      concat_ws(' – ', (SELECT name FROM ticket_teams WHERE id = NEW.team_id),
        coalesce((SELECT name FROM partners WHERE id = NEW.partner_id), NEW.contact_name, NEW.contact_email),
        'Reaktion bis ' || to_char(NEW.response_due AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI')),
      '/m/ticket/' || NEW.id, 'ticket_new', 'ticket', NEW.id);
  END IF;
  -- für jemand anderen angelegt (z. B. Anruf bei der IT): die Person erfährt die Nummer
  IF NEW.requester_id IS NOT NULL AND NEW.requester_id IS DISTINCT FROM NEW.created_by THEN
    PERFORM kraken_notify(ARRAY[NEW.requester_id], 'Ticket ' || NEW.number || ' für dich angelegt: ' || NEW.name,
      (SELECT name FROM ticket_teams WHERE id = NEW.team_id), '/tickets/' || NEW.id, 'ticket_mine', 'ticket', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

/* Anfragende Person erfährt, wenn ihr Ticket gelöst ist oder auf sie wartet */
CREATE OR REPLACE FUNCTION ticket_requester_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- eine Antwort aus dem Ticket benachrichtigt selbst (mit Text) – dann hier nicht doppelt
  IF NEW.requester_id IS NOT NULL AND NEW.state IS DISTINCT FROM OLD.state AND NEW.state IN ('solved', 'waiting')
     AND NEW.requester_id IS DISTINCT FROM NEW.updated_by
     AND coalesce(current_setting('kraken.ticket_replied', true), '') <> NEW.id::text THEN
    PERFORM kraken_notify(ARRAY[NEW.requester_id],
      CASE NEW.state WHEN 'solved' THEN 'Ticket gelöst: ' ELSE 'Rückfrage zu deinem Ticket: ' END || NEW.number,
      NEW.name, '/tickets/' || NEW.id, 'ticket_mine', 'ticket', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER ticket_requester_state AFTER UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION ticket_requester_state();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION ticket_sla_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_users int[];
  v_kind text;
  n int := 0;
BEGIN
  FOR r IN
    SELECT t.id, t.number, t.name, t.user_id, t.team_id, t.company_id, t.escalated, t.resolve_due
    FROM tickets t
    WHERE t.state NOT IN ('solved', 'cancelled')
      AND ((t.first_response_at IS NULL AND t.response_due < now() AND position('r' in t.escalated) = 0)
        OR (t.resolve_due < now() AND position('l' in t.escalated) = 0))
  LOOP
    v_kind := CASE WHEN r.resolve_due < now() AND position('l' in r.escalated) = 0 THEN 'l' ELSE 'r' END;
    v_users := ticket_audience(r.user_id, r.team_id, r.company_id);
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users,
        CASE v_kind WHEN 'l' THEN 'Lösungsfrist überschritten: ' ELSE 'Reaktionsfrist überschritten: ' END || r.number,
        r.name, '/m/ticket/' || r.id, 'ticket_sla', 'ticket', r.id);
    END IF;
    UPDATE tickets SET escalated = CASE WHEN v_kind = 'l' THEN 'rl' ELSE escalated || 'r' END WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON ticket_teams FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('ticket_team');
--> statement-breakpoint

/* Start: Team Kundendienst (extern) mit den bisherigen Kategorien und Tickets, Team IT (intern) */
INSERT INTO ticket_teams (name, internal, sequence, description) VALUES
  ('Kundendienst', false, 10, 'Anliegen von Kunden: Störungen, Anfragen, Reklamationen, Rechnungsfragen'),
  ('IT', true, 20, 'Computer, Drucker, Programme, Zugänge und Berechtigungen, Netzwerk und Telefon');
--> statement-breakpoint
UPDATE ticket_categories SET team_id = (SELECT id FROM ticket_teams WHERE name = 'Kundendienst') WHERE team_id IS NULL;
--> statement-breakpoint
INSERT INTO ticket_categories (name, response_hours, resolve_hours, sequence, team_id)
SELECT c.name, c.r, c.l, c.s, t.id FROM ticket_teams t,
  (VALUES ('Gerät defekt (Computer, Drucker, Handy)', 4, 24, 10), ('Programm / Fehlermeldung', 8, 40, 20),
          ('Zugang und Berechtigung', 4, 16, 30), ('Netzwerk und Telefon', 2, 8, 40), ('Neues Gerät oder Programm', 24, 120, 50)) AS c(name, r, l, s)
WHERE t.name = 'IT';
--> statement-breakpoint
-- die Trigger nicht auslösen (keine Benachrichtigungen, Fristen bleiben)
ALTER TABLE tickets DISABLE TRIGGER USER;
--> statement-breakpoint
UPDATE tickets SET team_id = (SELECT id FROM ticket_teams WHERE name = 'Kundendienst') WHERE team_id IS NULL;
--> statement-breakpoint
ALTER TABLE tickets ENABLE TRIGGER USER;
--> statement-breakpoint
INSERT INTO ticket_team_members (team_id, user_id)
SELECT t.id, ur.user_id FROM ticket_teams t, user_roles ur JOIN roles r ON r.id = ur.role_id AND r.name = 'Kundendienst'
WHERE t.name = 'Kundendienst' ON CONFLICT DO NOTHING;
--> statement-breakpoint

/* Rollen: „Kundendienst“ heißt jetzt „Tickets bearbeiten“ (Sichtbarkeit über die Teams); alle melden Anliegen */
UPDATE roles SET name = 'Tickets bearbeiten',
  description = 'Tickets der eigenen Teams bearbeiten (Kundendienst, IT, Hausverwaltung …), antworten, Einsätze vor Ort anstoßen; Teams, Kategorien und Phasen pflegen. Welche Tickets man sieht, bestimmen die Teams.',
  permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['ticket_team.read', 'ticket_team.create', 'ticket_team.write', 'department.read']) ORDER BY 1)
  WHERE name = 'Kundendienst';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['ticket.self']) ORDER BY 1)
  WHERE NOT ('*' = ANY (permissions)) AND name NOT IN ('Prozesse (Node-RED)', 'Zeiterfassung (Terminal)');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['ticket_team.read']) ORDER BY 1)
  WHERE name IN ('Prozesse (Node-RED)', 'Disposition', 'Vertrieb');
--> statement-breakpoint
UPDATE dashboards SET app = 'Tickets', name = 'Übersicht Tickets', seed_key = 'app:Tickets' WHERE seed_key = 'app:Kundendienst';
--> statement-breakpoint
UPDATE ticket_stages SET name = 'Wartet auf Rückmeldung' WHERE name = 'Wartet auf Kunde' AND kind = 'waiting';
