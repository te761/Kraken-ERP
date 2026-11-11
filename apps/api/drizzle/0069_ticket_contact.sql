/* Ticket: Ansprechpartner nur bei Privatpersonen aus dem Kunden übernehmen */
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
    -- bei Firmen bleibt der Ansprechpartner leer (der Firmenname steht schon am Kunden)
    SELECT coalesce(NEW.contact_email, p.email), coalesce(NEW.contact_phone, p.phone, p.mobile), coalesce(NEW.contact_name, CASE WHEN NOT p.is_company THEN p.name END)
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
UPDATE tickets t SET contact_name = NULL FROM partners p WHERE p.id = t.partner_id AND p.is_company AND t.contact_name = p.name;
