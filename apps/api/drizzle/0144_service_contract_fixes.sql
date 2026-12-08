/* Issue #1: Serviceverträge

   1. Kündigung zurücknehmen stellt das Ende vor der Kündigung wieder her (end_before_notice). Vorher blieb ein wegen
      verpasster Frist verschobenes Ende stehen, und der Vertrag lief unbemerkt ein Jahr länger.
   2. Verträge, die sich von selbst verlängern, erinnern 30 Tage vor Ablauf der Kündigungsfrist (renew_reminded_for:
      einmal je Laufzeitende).
   3./4. Preisanpassung (Server, src/contracts): verpasste Stichtage in einem Durchgang, Hinweis vorab, und gerechnet
      wird mit dem ungerundeten Preis (price_exact), gerundet nur für die Anzeige und die Rechnung. */

ALTER TABLE service_contracts ADD COLUMN end_before_notice date;
--> statement-breakpoint
ALTER TABLE service_contracts ADD COLUMN renew_reminded_for date;
--> statement-breakpoint
ALTER TABLE service_contracts ADD COLUMN price_adjust_reminded_for date;
--> statement-breakpoint
ALTER TABLE service_contract_lines ADD COLUMN price_exact numeric(18, 6);
--> statement-breakpoint

/* Preis von Hand geändert: der ungerundete Wert gilt nicht mehr */
CREATE OR REPLACE FUNCTION service_contract_line_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.price_exact IS NOT NULL AND NEW.unit_price IS DISTINCT FROM round(NEW.price_exact, 2) THEN
    NEW.price_exact := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER service_contract_line_price BEFORE INSERT OR UPDATE OF unit_price, price_exact ON service_contract_lines
  FOR EACH ROW EXECUTE FUNCTION service_contract_line_price();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION service_contract_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p partners;
BEGIN
  IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id THEN
    SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
    IF NEW.site_street IS NULL AND NEW.site_city IS NULL THEN
      NEW.site_street := p.street;
      NEW.site_zip := p.zip;
      NEW.site_city := p.city;
    END IF;
    NEW.payment_term_days := coalesce(NEW.payment_term_days, p.payment_term_days);
    NEW.company_id := coalesce(NEW.company_id, p.company_id);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('draft', 'active') THEN NEW.state := 'draft'; END IF;
  ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'draft' AND NEW.state IN ('active', 'cancelled'))
         OR (OLD.state = 'active' AND NEW.state IN ('notice', 'ended'))
         OR (OLD.state = 'notice' AND NEW.state IN ('active', 'ended'))) THEN
      RAISE EXCEPTION 'Statuswechsel von „%“ nach „%“ ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NEW.start_date IS DISTINCT FROM OLD.start_date THEN
    RAISE EXCEPTION 'Der Beginn eines laufenden Vertrags lässt sich nicht ändern' USING ERRCODE = 'KR409', HINT = 'startDate';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state IN ('ended', 'cancelled') AND (NEW.billing_months, NEW.service_months, NEW.end_date, NEW.partner_id)
     IS DISTINCT FROM (OLD.billing_months, OLD.service_months, OLD.end_date, OLD.partner_id) THEN
    RAISE EXCEPTION 'Der Vertrag ist beendet' USING ERRCODE = 'KR409', HINT = 'state';
  END IF;

  -- Aktivieren: Laufzeitende und erste Termine
  IF NEW.state = 'active' AND (TG_OP = 'INSERT' OR OLD.state = 'draft') THEN
    NEW.end_date := CASE WHEN NEW.min_term_months > 0 THEN kraken_end_plus_months(NEW.start_date - 1, NEW.min_term_months) END;
    IF NEW.billing_months > 0 AND NEW.next_invoice_on IS NULL THEN
      NEW.next_invoice_on := CASE NEW.billing_mode WHEN 'advance' THEN NEW.start_date
                                                   ELSE (NEW.start_date + make_interval(months => NEW.billing_months))::date END;
    END IF;
    IF NEW.service_months > 0 AND NEW.next_service_on IS NULL THEN
      NEW.next_service_on := (NEW.start_date + make_interval(months => NEW.service_months))::date;
    END IF;
  END IF;
  IF NEW.billing_months = 0 THEN NEW.next_invoice_on := NULL; END IF;
  IF NEW.service_months = 0 THEN NEW.next_service_on := NULL; END IF;

  -- Kündigung: frühestes Ende berechnen
  IF NEW.state = 'notice' AND TG_OP = 'UPDATE' AND OLD.state = 'active' THEN
    IF NEW.notice_received_on IS NULL THEN
      RAISE EXCEPTION 'Bitte angeben, wann die Kündigung eingegangen ist' USING ERRCODE = 'KR400', HINT = 'noticeReceivedOn';
    END IF;
    NEW.end_before_notice := OLD.end_date;   -- für die Rücknahme merken
    NEW.end_date := service_contract_notice_end(OLD.end_date, NEW.renew_months, NEW.notice_days, NEW.notice_received_on);
  END IF;
  IF NEW.state = 'active' AND TG_OP = 'UPDATE' AND OLD.state = 'notice' THEN
    -- Kündigung zurückgenommen: das Ende vor der Kündigung gilt wieder (bei verpasster Frist war es verschoben;
    -- liegt es inzwischen zurück, verlängert der Tageslauf wie gewohnt)
    -- (Kündigungen von vor dieser Migration haben keinen gemerkten Wert: dann unbefristet → leer, sonst bleibt es)
    NEW.end_date := CASE WHEN OLD.end_before_notice IS NOT NULL THEN OLD.end_before_notice
                         WHEN NEW.min_term_months = 0 THEN NULL ELSE OLD.end_date END;
    NEW.notice_received_on := NULL;
    NEW.end_before_notice := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.end_date IS DISTINCT FROM OLD.end_date THEN NEW.end_reminded := false; END IF;

  NEW.amount_per_year := CASE WHEN NEW.billing_months > 0 THEN round(NEW.amount_per_period * 12 / NEW.billing_months, 2) ELSE NEW.amount_per_period END;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION service_contracts_daily() RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  r record;
  e date;
  v_users int[];
  renewed int := 0;
  ended int := 0;
  reminded int := 0;
  renew_reminded int := 0;
BEGIN
  FOR r IN SELECT id, end_date, renew_months FROM service_contracts
           WHERE state = 'active' AND renew_months > 0 AND end_date IS NOT NULL AND end_date < current_date LOOP
    e := r.end_date;
    WHILE e < current_date LOOP e := kraken_end_plus_months(e, r.renew_months); END LOOP;
    UPDATE service_contracts SET end_date = e, updated_at = now() WHERE id = r.id;
    renewed := renewed + 1;
  END LOOP;

  UPDATE service_contracts SET state = 'ended', updated_at = now()
  WHERE state IN ('active', 'notice') AND end_date IS NOT NULL AND end_date < current_date AND (state = 'notice' OR renew_months = 0)
    AND (next_invoice_on IS NULL OR end_date < current_date - 60);
  GET DIAGNOSTICS ended = ROW_COUNT;

  FOR r IN SELECT c.id, c.number, c.name, c.end_date, c.user_id, c.company_id, p.name AS customer
           FROM service_contracts c JOIN partners p ON p.id = c.partner_id
           WHERE c.state IN ('active', 'notice') AND c.end_date IS NOT NULL AND NOT c.end_reminded
             AND (c.state = 'notice' OR c.renew_months = 0) AND c.end_date - 60 <= current_date LOOP
    v_users := CASE WHEN r.user_id IS NOT NULL THEN ARRAY[r.user_id] ELSE kraken_users_with('service_contract.write', r.company_id) END;
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users, 'Vertrag endet am ' || to_char(r.end_date, 'DD.MM.YYYY') || ': ' || r.number,
        r.name || ' – ' || r.customer || '. Verlängerung oder Folgevertrag anbieten?', '/m/service_contract/' || r.id,
        'service_contract_end', 'service_contract', r.id);
    END IF;
    UPDATE service_contracts SET end_reminded = true WHERE id = r.id;
    reminded := reminded + 1;
  END LOOP;

  -- Verlängert sich von selbst: Erinnerung 30 Tage vor Ablauf der Kündigungsfrist (einmal je Laufzeitende),
  -- damit Preisanpassung, neues Angebot oder Kündigung noch möglich sind
  FOR r IN SELECT c.id, c.number, c.name, c.end_date, c.renew_months, c.end_date - c.notice_days AS deadline, c.user_id, c.company_id, p.name AS customer
           FROM service_contracts c JOIN partners p ON p.id = c.partner_id
           WHERE c.state = 'active' AND c.renew_months > 0 AND c.end_date IS NOT NULL
             AND c.renew_reminded_for IS DISTINCT FROM c.end_date
             AND c.end_date - c.notice_days - 30 <= current_date AND c.end_date - c.notice_days >= current_date LOOP
    v_users := CASE WHEN r.user_id IS NOT NULL THEN ARRAY[r.user_id] ELSE kraken_users_with('service_contract.write', r.company_id) END;
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users, 'Vertrag verlängert sich am ' || to_char(r.end_date + 1, 'DD.MM.YYYY') || ': ' || r.number,
        r.name || ' – ' || r.customer || '. Verlängert sich um ' || r.renew_months || ' Monate, kündbar bis '
          || to_char(r.deadline, 'DD.MM.YYYY') || '. Preis anpassen oder neues Angebot?', '/m/service_contract/' || r.id,
        'service_contract_end', 'service_contract', r.id);
    END IF;
    UPDATE service_contracts SET renew_reminded_for = r.end_date WHERE id = r.id;
    renew_reminded := renew_reminded + 1;
  END LOOP;
  RETURN jsonb_build_object('renewed', renewed, 'ended', ended, 'reminded', reminded, 'renewReminded', renew_reminded);
END $$;
