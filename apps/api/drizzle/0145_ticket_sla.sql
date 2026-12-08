/* Issue #4: Tickets

   1. „Dringend“ über „Meine Tickets“ nur, wenn das Team es erlaubt (ticket_teams.requester_urgent).
   2. Geschäftszeiten je Team (hours_from/hours_to, work_days, Feiertage des Bundeslands des Unternehmens): Fristen
      zählen nur in dieser Zeit. Ohne Geschäftszeiten laufen sie wie bisher rund um die Uhr.
   3. Wieder geöffnet: neue Lösungsfrist ab dem Wiederöffnen (tickets.reopened_at) statt sofort „überschritten“. */

ALTER TABLE ticket_teams ADD COLUMN requester_urgent boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE ticket_teams ADD COLUMN hours_from varchar(5);
--> statement-breakpoint
ALTER TABLE ticket_teams ADD COLUMN hours_to varchar(5);
--> statement-breakpoint
ALTER TABLE ticket_teams ADD COLUMN work_days varchar(7) NOT NULL DEFAULT '12345';
--> statement-breakpoint
ALTER TABLE ticket_teams ADD COLUMN skip_holidays boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE ticket_teams ADD CONSTRAINT ticket_teams_hours_ck CHECK (
  (hours_from IS NULL AND hours_to IS NULL)
  OR (hours_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND hours_to ~ '^([01][0-9]|2[0-4]):[0-5][0-9]$' AND hours_from < hours_to));
--> statement-breakpoint
ALTER TABLE ticket_teams ADD CONSTRAINT ticket_teams_work_days_ck CHECK (work_days ~ '^[1-7]{1,7}$');
--> statement-breakpoint
ALTER TABLE tickets ADD COLUMN reopened_at timestamptz;
--> statement-breakpoint

/* Frist: p_start + p_mins Minuten, gezählt in den Geschäftszeiten des Teams (deutsche Zeit) */
CREATE OR REPLACE FUNCTION ticket_due(p_start timestamptz, p_mins int, p_team int, p_company int) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE
  tm ticket_teams;
  st text;
  t timestamp;          -- Ortszeit
  d date;
  s timestamp;
  e timestamp;
  left_m numeric;
  avail numeric;
  n int := 0;
BEGIN
  IF p_start IS NULL OR p_mins IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO tm FROM ticket_teams WHERE id = p_team;
  IF tm.hours_from IS NULL THEN
    RETURN p_start + make_interval(mins => p_mins);      -- rund um die Uhr
  END IF;
  SELECT holiday_state INTO st FROM companies WHERE id = coalesce(p_company, tm.company_id);
  t := p_start AT TIME ZONE 'Europe/Berlin';
  left_m := p_mins;
  LOOP
    d := t::date;
    IF position(extract(isodow FROM d)::text IN tm.work_days) > 0
       AND NOT (tm.skip_holidays AND st IS NOT NULL AND kraken_holiday(d, st) IS NOT NULL) THEN
      s := d + tm.hours_from::interval;
      e := d + tm.hours_to::interval;
      IF t < s THEN t := s; END IF;
      IF t < e THEN
        avail := extract(epoch FROM e - t) / 60;
        IF left_m <= avail THEN
          RETURN (t + make_interval(secs => left_m * 60)) AT TIME ZONE 'Europe/Berlin';
        END IF;
        left_m := left_m - avail;
      END IF;
    END IF;
    t := (d + 1)::timestamp;
    n := n + 1;
    IF n > 800 THEN RETURN p_start + make_interval(mins => p_mins); END IF;   -- keine Arbeitstage: Notausgang
  END LOOP;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_kind text;
  c ticket_categories;
  v_factor numeric;
  v_start timestamptz;
  v_cat_team int;
  v_reopened boolean := false;
  v_urgent_ok boolean;
BEGIN
  IF NEW.stage_id IS NULL THEN NEW.stage_id := ticket_stage_of('new'); END IF;
  IF NEW.stage_id IS NULL THEN
    RAISE EXCEPTION 'Es gibt keine aktive Phase „Neu“ für Tickets' USING ERRCODE = 'KR400', HINT = 'stageId';
  END IF;
  SELECT kind INTO v_kind FROM ticket_stages WHERE id = NEW.stage_id;
  NEW.state := v_kind;

  -- gelöst/storniert: Zeitpunkt merken; wieder geöffnet: neue Lösungsfrist ab dem Wiederöffnen (unten)
  IF v_kind IN ('solved', 'cancelled') THEN
    NEW.solved_at := coalesce(NEW.solved_at, now());
  ELSE
    NEW.solved_at := NULL;
    IF TG_OP = 'UPDATE' AND OLD.state IN ('solved', 'cancelled') THEN
      v_reopened := true;
      NEW.reopened_at := now();
    END IF;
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

  -- „Dringend“ halbiert die Fristen und alarmiert das ganze Team: über „Meine Tickets“ nur, wenn das Team es erlaubt
  -- (das Team kann die Priorität jederzeit ändern; die Fristen werden dann neu berechnet)
  -- (nur beim Melden: danach ändert die Priorität nur das Team)
  IF TG_OP = 'INSERT' AND NEW.channel = 'portal' AND NEW.priority = '3' THEN
    SELECT requester_urgent INTO v_urgent_ok FROM ticket_teams WHERE id = NEW.team_id;
    IF NOT coalesce(v_urgent_ok, false) THEN
      RAISE EXCEPTION '„Ich kann nicht arbeiten“ (dringend) ist bei diesem Team nicht vorgesehen – bitte „Behindert meine Arbeit“ wählen oder anrufen'
        USING ERRCODE = 'KR400', HINT = 'priority';
    END IF;
  END IF;

  -- Kategorie: zuständige Person und Fristen (neu berechnet, solange noch nicht reagiert/gelöst; nach dem Wiederöffnen
  -- läuft die Lösungsfrist neu ab diesem Zeitpunkt). Gezählt wird in den Geschäftszeiten des Teams, falls eingetragen.
  IF NEW.category_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.priority IS DISTINCT FROM OLD.priority
      OR v_reopened OR NEW.team_id IS DISTINCT FROM OLD.team_id) THEN
    SELECT * INTO c FROM ticket_categories WHERE id = NEW.category_id;
    NEW.user_id := coalesce(NEW.user_id, c.user_id);
    v_factor := CASE NEW.priority WHEN '3' THEN 0.5 WHEN '0' THEN 2 ELSE 1 END;
    v_start := CASE WHEN TG_OP = 'INSERT' THEN coalesce(NEW.created_at, now()) ELSE OLD.created_at END;
    IF NEW.first_response_at IS NULL THEN
      NEW.response_due := ticket_due(v_start, round(c.response_hours * 60 * v_factor)::int, NEW.team_id, NEW.company_id);
    END IF;
    IF NEW.solved_at IS NULL THEN
      NEW.resolve_due := ticket_due(coalesce(NEW.reopened_at, v_start), round(c.resolve_hours * 60 * v_factor)::int, NEW.team_id, NEW.company_id);
    END IF;
    NEW.escalated := '';
  ELSIF NEW.category_id IS NULL AND TG_OP = 'UPDATE' AND OLD.category_id IS NOT NULL THEN
    NEW.response_due := NULL;
    NEW.resolve_due := NULL;
  END IF;
  RETURN NEW;
END $$;
