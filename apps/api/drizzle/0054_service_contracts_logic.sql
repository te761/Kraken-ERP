/* Serviceverträge: Laufzeit, Verlängerung, Kündigung, Beträge, Statusfolge.
   Rechnungen und Termin-Aufgaben legt der Server an (src/contracts); hier stehen die Regeln. */

ALTER TABLE service_contracts ADD CONSTRAINT service_contracts_state_ck CHECK (state IN ('draft', 'active', 'notice', 'ended', 'cancelled'));
--> statement-breakpoint
ALTER TABLE service_contracts ADD CONSTRAINT service_contracts_billing_mode_ck CHECK (billing_mode IN ('advance', 'arrears'));
--> statement-breakpoint
ALTER TABLE service_contracts ADD CONSTRAINT service_contracts_months_ck CHECK (
  billing_months IN (0, 1, 2, 3, 4, 6, 12, 24) AND service_months IN (0, 1, 2, 3, 4, 6, 12, 18, 24, 36, 48, 60)
  AND min_term_months BETWEEN 0 AND 120 AND renew_months BETWEEN 0 AND 60
  AND notice_days BETWEEN 0 AND 730 AND service_lead_days BETWEEN 0 AND 365);
--> statement-breakpoint
CREATE INDEX tasks_service_contract_idx ON tasks (service_contract_id) WHERE service_contract_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX invoices_service_contract_idx ON invoices (service_contract_id) WHERE service_contract_id IS NOT NULL;
--> statement-breakpoint

/* Datum + Monate, Monatsenden bleiben Monatsenden (31.12. + 12 = 31.12., 30.06. + 6 = 31.12.) */
CREATE OR REPLACE FUNCTION kraken_end_plus_months(d date, m int) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT ((d + 1) + make_interval(months => m))::date - 1;
$$;
--> statement-breakpoint

/* Frühestes Vertragsende bei Kündigung am p_received */
CREATE OR REPLACE FUNCTION service_contract_notice_end(p_end date, p_renew int, p_notice int, p_received date) RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  e date := p_end;
  n int := 0;
BEGIN
  IF e IS NULL THEN
    -- unbefristet: Frist ab Eingang, zum Monatsende
    RETURN (date_trunc('month', p_received + p_notice) + interval '1 month - 1 day')::date;
  END IF;
  WHILE e - p_notice < p_received LOOP
    IF p_renew <= 0 THEN RETURN e; END IF;          -- endet ohnehin zu diesem Datum
    e := kraken_end_plus_months(e, p_renew);       -- Frist verpasst: bis zum Ende der Verlängerung
    n := n + 1;
    EXIT WHEN n > 100;
  END LOOP;
  RETURN e;
END $$;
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
    NEW.end_date := service_contract_notice_end(OLD.end_date, NEW.renew_months, NEW.notice_days, NEW.notice_received_on);
  END IF;
  IF NEW.state = 'active' AND TG_OP = 'UPDATE' AND OLD.state = 'notice' THEN
    NEW.notice_received_on := NULL;   -- Kündigung zurückgenommen
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.end_date IS DISTINCT FROM OLD.end_date THEN NEW.end_reminded := false; END IF;

  NEW.amount_per_year := CASE WHEN NEW.billing_months > 0 THEN round(NEW.amount_per_period * 12 / NEW.billing_months, 2) ELSE NEW.amount_per_period END;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER service_contract_guard BEFORE INSERT OR UPDATE ON service_contracts FOR EACH ROW EXECUTE FUNCTION service_contract_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION service_contract_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  cid int := CASE WHEN TG_OP = 'DELETE' THEN OLD.contract_id ELSE NEW.contract_id END;
BEGIN
  UPDATE service_contracts c SET amount_per_period = s.total
  FROM (SELECT coalesce(sum(subtotal), 0) AS total FROM service_contract_lines WHERE contract_id = cid AND active) s
  WHERE c.id = cid AND c.amount_per_period IS DISTINCT FROM s.total;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER service_contract_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, active, contract_id ON service_contract_lines
  FOR EACH ROW EXECUTE FUNCTION service_contract_line_changed();
--> statement-breakpoint

/* Täglich: verlängern, beenden, an auslaufende Verträge erinnern */
CREATE OR REPLACE FUNCTION service_contracts_daily() RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  r record;
  e date;
  v_users int[];
  renewed int := 0;
  ended int := 0;
  reminded int := 0;
BEGIN
  FOR r IN SELECT id, end_date, renew_months FROM service_contracts
           WHERE state = 'active' AND renew_months > 0 AND end_date IS NOT NULL AND end_date < current_date LOOP
    e := r.end_date;
    WHILE e < current_date LOOP e := kraken_end_plus_months(e, r.renew_months); END LOOP;
    UPDATE service_contracts SET end_date = e, updated_at = now() WHERE id = r.id;
    renewed := renewed + 1;
  END LOOP;

  UPDATE service_contracts SET state = 'ended', updated_at = now()
  WHERE state IN ('active', 'notice') AND end_date IS NOT NULL AND end_date < current_date AND (state = 'notice' OR renew_months = 0);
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
  RETURN jsonb_build_object('renewed', renewed, 'ended', ended, 'reminded', reminded);
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON service_contracts FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('service_contract');
--> statement-breakpoint
CREATE INDEX service_contracts_custom_idx ON service_contracts USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON service_contracts FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('service_contract');
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('service_contract', 'Servicevertrag', 'SV-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['service_contract.read', 'service_contract.create', 'service_contract.write', 'service_contract_line.read', 'service_contract_line.create', 'service_contract_line.write', 'service_contract_line.delete']) ORDER BY 1)
  WHERE name IN ('Faktura', 'Vertrieb');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['service_contract.read']) ORDER BY 1)
  WHERE name IN ('Prozesse (Node-RED)', 'Disposition');
