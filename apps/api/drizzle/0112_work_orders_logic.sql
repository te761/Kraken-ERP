ALTER TABLE work_orders ADD CONSTRAINT work_orders_ck CHECK (state IN ('open', 'assigned', 'done') AND units BETWEEN 1 AND 10000 AND attempts >= 0);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.reference := nullif(btrim(NEW.reference), '');
  SELECT company_id INTO NEW.company_id FROM projects WHERE id = NEW.project_id;
  IF NEW.state <> 'done' THEN
    IF NEW.employee_id IS NULL THEN
      NEW.state := 'open';
      NEW.planned_day := NULL;
    ELSE
      NEW.state := 'assigned';
    END IF;
    NEW.done_day := NULL;
    NEW.done_at := NULL;
  ELSE
    IF NEW.employee_id IS NULL THEN
      RAISE EXCEPTION 'Erledigt geht nur mit zugeteiltem Monteur' USING ERRCODE = 'KR400', HINT = 'employee_id';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND OLD.employee_id IS DISTINCT FROM NEW.employee_id THEN
      RAISE EXCEPTION 'Erledigter Auftrag lässt sich nicht umteilen – bitte erst auf offen setzen' USING ERRCODE = 'KR409', HINT = 'employee_id';
    END IF;
    NEW.done_day := coalesce(NEW.done_day, kraken_local_day(now()));
    IF NEW.done_day > kraken_local_day(now()) THEN
      RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'done_day';
    END IF;
    NEW.done_at := coalesce(NEW.done_at, now());
  END IF;
  NEW.name := coalesce(nullif(concat_ws(' – ', NEW.reference, nullif(concat_ws(', ', NEW.street, nullif(concat_ws(' ', NEW.zip, NEW.city), '')), '')), ''), 'Auftrag');
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_order_guard BEFORE INSERT OR UPDATE ON work_orders FOR EACH ROW EXECUTE FUNCTION work_order_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_order_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'done' THEN
    RAISE EXCEPTION 'Erledigte Aufträge bleiben erhalten – bitte erst auf offen setzen' USING ERRCODE = 'KR409';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_order_no_delete BEFORE DELETE ON work_orders FOR EACH ROW EXECUTE FUNCTION work_order_no_delete();
--> statement-breakpoint

-- Tagesleistung eines Monteurs = Summe der an dem Tag erledigten Aufträge (Einheiten)
CREATE OR REPLACE FUNCTION work_order_output_sync(p_emp int, p_project int, p_type int, p_day date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  q int;
  oid int;
  ostate text;
  oqty int;
BEGIN
  IF p_emp IS NULL OR p_day IS NULL THEN RETURN; END IF;
  SELECT coalesce(sum(units), 0)::int INTO q FROM work_orders
  WHERE employee_id = p_emp AND project_id = p_project AND unit_type_id = p_type AND state = 'done' AND done_day = p_day AND active;
  SELECT id, state, quantity INTO oid, ostate, oqty FROM work_outputs
  WHERE employee_id = p_emp AND project_id = p_project AND unit_type_id = p_type AND day = p_day LIMIT 1;
  IF oid IS NULL THEN
    IF q > 0 THEN
      INSERT INTO work_outputs (employee_id, project_id, unit_type_id, day, quantity, note) VALUES (p_emp, p_project, p_type, p_day, q, 'aus erledigten Aufträgen');
    END IF;
  ELSIF oqty IS DISTINCT FROM q THEN
    IF ostate = 'approved' THEN
      RAISE EXCEPTION 'Die Leistung dieses Tages ist schon freigegeben – bitte die Disposition fragen' USING ERRCODE = 'KR409';
    END IF;
    UPDATE work_outputs SET quantity = q, active = true WHERE id = oid;
  END IF;
  PERFORM work_quota_refresh(p_project, p_type);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_order_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.state = 'done' THEN
    PERFORM work_order_output_sync(OLD.employee_id, OLD.project_id, OLD.unit_type_id, OLD.done_day);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.state = 'done' THEN
    PERFORM work_order_output_sync(NEW.employee_id, NEW.project_id, NEW.unit_type_id, NEW.done_day);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER work_order_after AFTER INSERT OR UPDATE ON work_orders FOR EACH ROW EXECUTE FUNCTION work_order_after();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON work_orders FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('work_order');
--> statement-breakpoint

-- Disposition: Aufträge einem Monteur zuteilen (optional mit Tag) oder in den Pool zurückgeben (Monteur leer)
CREATE OR REPLACE FUNCTION work_order_assign(p_ids int[], p_employee int, p_day date) RETURNS int LANGUAGE plpgsql AS $$
DECLARE n int;
BEGIN
  IF p_employee IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employees WHERE id = p_employee AND active) THEN
    RAISE EXCEPTION 'Monteur nicht gefunden' USING ERRCODE = 'KR400', HINT = 'employee_id';
  END IF;
  UPDATE work_orders SET employee_id = p_employee, planned_day = CASE WHEN p_employee IS NULL THEN NULL ELSE p_day END
  WHERE id = ANY (p_ids) AND state IN ('open', 'assigned') AND active;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
--> statement-breakpoint

-- Monteur: Rückmeldung erledigt / nicht erledigt (mit Grund, der Auftrag geht zurück in den Pool)
CREATE OR REPLACE FUNCTION work_order_report(p_id int, p_employee int, p_done boolean, p_reason text, p_day date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  cur_state text;
  cur_emp int;
  reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
  SELECT state, employee_id INTO cur_state, cur_emp FROM work_orders WHERE id = p_id AND active FOR UPDATE;
  IF NOT FOUND OR cur_state <> 'assigned' OR cur_emp IS DISTINCT FROM p_employee THEN
    RAISE EXCEPTION 'Der Auftrag ist dir nicht (mehr) zugeteilt' USING ERRCODE = 'KR409';
  END IF;
  IF p_done THEN
    UPDATE work_orders SET state = 'done', done_day = coalesce(p_day, kraken_local_day(now())) WHERE id = p_id;
  ELSE
    IF reason IS NULL OR length(reason) < 3 THEN
      RAISE EXCEPTION 'Bitte einen Grund angeben, warum der Auftrag nicht erledigt werden konnte' USING ERRCODE = 'KR400', HINT = 'reason';
    END IF;
    UPDATE work_orders SET state = 'open', employee_id = NULL, planned_day = NULL, not_done_reason = left(reason, 300), not_done_at = now(), attempts = attempts + 1 WHERE id = p_id;
  END IF;
END $$;
--> statement-breakpoint

-- Monteur nimmt die Meldung „erledigt“ zurück (nur eigene, höchstens 7 Tage alt)
CREATE OR REPLACE FUNCTION work_order_reopen(p_id int, p_employee int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  cur_state text;
  cur_emp int;
  d date;
BEGIN
  SELECT state, employee_id, done_day INTO cur_state, cur_emp, d FROM work_orders WHERE id = p_id AND active FOR UPDATE;
  IF NOT FOUND OR cur_state <> 'done' OR cur_emp IS DISTINCT FROM p_employee THEN
    RAISE EXCEPTION 'Der Auftrag ist nicht als erledigt von dir gemeldet' USING ERRCODE = 'KR409';
  END IF;
  IF d < kraken_local_day(now()) - 7 THEN
    RAISE EXCEPTION 'Zurücknehmen geht nur für die letzten 7 Tage – bitte die Disposition fragen' USING ERRCODE = 'KR409';
  END IF;
  UPDATE work_orders SET state = 'assigned' WHERE id = p_id;
END $$;
--> statement-breakpoint

-- Rechte: Disposition und Personal pflegen die Aufträge
UPDATE roles SET permissions = permissions || ARRAY['work_order.read', 'work_order.create', 'work_order.write', 'work_order.delete']
WHERE name IN ('Disposition', 'Personal') AND NOT permissions @> ARRAY['work_order.read'];
