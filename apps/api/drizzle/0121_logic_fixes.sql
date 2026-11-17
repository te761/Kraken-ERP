/* Korrekturen aus der Logik-Prüfung (Issues #16, #19, #25):
   - Leistungsbonus: Wer die Tagesleistung erbracht hat, gibt sie nicht selbst frei (wie bei Urlaub, Spesen, Bestellungen)
   - Serviceverträge: ein Vertrag endet erst, wenn die letzte fällige Rechnung (nachträgliche Abrechnung) erzeugt ist
   - Bestellung: Wareneingang vor „bestellt“ setzt die Bestellung beim Wechsel auf „bestellt“ sofort auf „geliefert“ */

CREATE OR REPLACE FUNCTION work_output_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ename text;
  tname text;
  t_target int;
  t_rate numeric;
  u_rate numeric;
  recalc boolean := true;
  absent numeric;
BEGIN
  IF NEW.day > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.exported_in IS NOT NULL AND (OLD.quantity, OLD.state, OLD.day, OLD.employee_id, OLD.project_id, OLD.unit_type_id, OLD.bonus_amount) IS DISTINCT FROM (NEW.quantity, NEW.state, NEW.day, NEW.employee_id, NEW.project_id, NEW.unit_type_id, NEW.bonus_amount) THEN
      RAISE EXCEPTION 'Schon an die Lohnabrechnung übergeben – nicht mehr änderbar' USING ERRCODE = 'KR409', HINT = 'quantity';
    END IF;
    IF OLD.state = 'approved' AND NEW.state = 'approved' THEN
      IF (OLD.quantity, OLD.day, OLD.employee_id, OLD.project_id, OLD.unit_type_id) IS DISTINCT FROM (NEW.quantity, NEW.day, NEW.employee_id, NEW.project_id, NEW.unit_type_id) THEN
        RAISE EXCEPTION 'Freigegebene Leistung lässt sich nicht ändern – bitte erst die Freigabe zurücknehmen' USING ERRCODE = 'KR409', HINT = 'quantity';
      END IF;
      recalc := false;
    END IF;
  END IF;
  SELECT full_name, company_id INTO ename, NEW.company_id FROM employees WHERE id = NEW.employee_id;
  SELECT name, bonus_rate INTO tname, u_rate FROM work_unit_types WHERE id = NEW.unit_type_id;
  NEW.name := ename || ' – ' || tname || ' – ' || to_char(NEW.day, 'DD.MM.YYYY');
  IF recalc THEN
    SELECT per_day, bonus_rate INTO t_target, t_rate FROM work_targets t
    WHERE t.employee_id = NEW.employee_id AND t.project_id = NEW.project_id AND t.unit_type_id = NEW.unit_type_id AND t.active
      AND t.valid_from <= NEW.day AND (t.valid_to IS NULL OR t.valid_to >= NEW.day)
    ORDER BY t.valid_from DESC LIMIT 1;
    -- Abwesenheit: ganzer Tag → keine Vorgabe (kein Bonus), halber Tag → halbe Vorgabe
    IF t_target IS NOT NULL THEN
      SELECT coalesce(sum(CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END), 0) INTO absent FROM leaves l
      WHERE l.employee_id = NEW.employee_id AND l.active AND l.state = 'approved' AND NEW.day BETWEEN l.date_from AND l.date_to;
      IF absent >= 1 THEN t_target := NULL;
      ELSIF absent > 0 THEN t_target := ceil(t_target / 2.0)::int;
      END IF;
    END IF;
    NEW.target := t_target;
    NEW.bonus_rate := coalesce(t_rate, u_rate, 0);
    IF t_target IS NULL THEN
      NEW.bonus_amount := 0;
    ELSE
      NEW.bonus_amount := round(greatest(0, NEW.quantity - t_target) * NEW.bonus_rate, 2);
    END IF;
  END IF;
  -- Vier-Augen-Prinzip: die eigene Tagesleistung gibt man nicht selbst frei
  IF NEW.state = 'approved' AND (TG_OP = 'INSERT' OR OLD.state <> 'approved') THEN
    IF NEW.approved_by IS NOT NULL AND EXISTS (SELECT 1 FROM employees e WHERE e.id = NEW.employee_id AND e.user_id = NEW.approved_by) THEN
      RAISE EXCEPTION 'Die eigene Tagesleistung gibt eine andere Person frei' USING ERRCODE = 'KR409', HINT = 'state';
    END IF;
    IF NEW.approved_at IS NULL THEN NEW.approved_at := now(); END IF;
  END IF;
  IF NEW.state = 'entered' THEN NEW.approved_by := NULL; NEW.approved_at := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* Verträge beenden erst, wenn keine Rechnung mehr aussteht. Die Rechnung für den letzten Zeitraum einer nachträglichen
   Abrechnung wird am Tag nach dem Ende fällig – an dem Tag, an dem der Vertrag sonst auf „beendet“ springt. Der Tageslauf
   erzeugt die Rechnung nach dieser Funktion; am nächsten Tag ist `next_invoice_on` leer und der Vertrag endet.
   Hängt eine Rechnung länger als 60 Tage fest, endet er trotzdem. */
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
  RETURN jsonb_build_object('renewed', renewed, 'ended', ended, 'reminded', reminded);
END $$;
--> statement-breakpoint

/* Bestellung: beim Wechsel auf „bestellt“ den Wareneingang neu bewerten (Ware kann schon vorher gekommen sein) */
CREATE OR REPLACE FUNCTION purchase_order_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rl int;
BEGIN
  FOR rl IN SELECT DISTINCT request_line_id FROM purchase_order_lines WHERE order_id = NEW.id AND request_line_id IS NOT NULL LOOP
    PERFORM material_line_refresh(rl);
  END LOOP;
  IF NEW.state = 'sent' AND OLD.state IS DISTINCT FROM 'sent' THEN
    PERFORM purchase_receipt_refresh(NEW.id);
  END IF;
  RETURN NULL;
END $$;
