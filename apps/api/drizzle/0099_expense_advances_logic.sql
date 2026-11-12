-- Reisekostenvorschuss: beantragen → Prüfung → Auszahlung und Verrechnung mit der Reise über die Lohnabrechnung (DATEV LODAS)

INSERT INTO expense_rates (code, name, kind, unit, amount, sequence) VALUES
  ('advance',        'Reisekostenvorschuss: Auszahlung',  'advance', 'eur', 0, 60),
  ('advance_offset', 'Reisekostenvorschuss: Verrechnung', 'advance', 'eur', 0, 61);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION expense_advance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  t expense_trips;
  emp_user int;
  proj_user int;
  mgr_user int;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  emp_user := e.user_id;
  NEW.company_id := e.company_id;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.exported_in IS NOT NULL THEN
      -- nach der Auszahlung ändert sich nur noch die Verrechnung
      IF (to_jsonb(NEW) - 'updated_at' - 'updated_by' - 'settled_in') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by' - 'settled_in') THEN
        RAISE EXCEPTION 'Dieser Vorschuss ist schon über die Lohnabrechnung ausgezahlt und lässt sich nicht mehr ändern' USING ERRCODE = 'KR409';
      END IF;
      IF NEW.settled_in IS NOT NULL AND OLD.settled_in IS NOT NULL AND NEW.settled_in <> OLD.settled_in THEN
        RAISE EXCEPTION 'Dieser Vorschuss ist schon verrechnet' USING ERRCODE = 'KR409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.settled_in IS NOT NULL AND OLD.settled_in IS NULL THEN
      RAISE EXCEPTION 'Verrechnet werden kann nur ein ausgezahlter Vorschuss' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'requested' AND NEW.state IN ('approved', 'rejected', 'cancelled'))
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state <> 'requested' AND (NEW.amount, NEW.trip_id, NEW.employee_id, NEW.reason) IS DISTINCT FROM (OLD.amount, OLD.trip_id, OLD.employee_id, OLD.reason) THEN
      RAISE EXCEPTION 'Nach der Entscheidung lässt sich der Vorschuss nicht mehr ändern' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.exported_in IS NOT NULL AND OLD.exported_in IS NULL AND NEW.state <> 'approved' THEN
      RAISE EXCEPTION 'Ausgezahlt werden kann nur ein genehmigter Vorschuss' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Den eigenen Vorschuss kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
    RETURN NEW;
  END IF;

  -- neu: nur zu einer eigenen, noch nicht abgerechneten geplanten Reise
  SELECT * INTO t FROM expense_trips WHERE id = NEW.trip_id AND active;
  IF t.id IS NULL OR t.employee_id <> NEW.employee_id THEN
    RAISE EXCEPTION 'Diese Dienstreise gehört nicht zu dieser Person' USING ERRCODE = 'KR400', HINT = 'tripId';
  END IF;
  IF NOT t.planned THEN
    RAISE EXCEPTION 'Für eine schon abgerechnete Reise gibt es keinen Vorschuss mehr' USING ERRCODE = 'KR409', HINT = 'tripId';
  END IF;
  IF NEW.amount IS NULL OR NEW.amount < 1 OR NEW.amount > 10000 THEN
    RAISE EXCEPTION 'Vorschuss bitte zwischen 1 und 10.000 €' USING ERRCODE = 'KR400', HINT = 'amount';
  END IF;
  NEW.state := 'requested';
  NEW.decided_by := NULL; NEW.decided_at := NULL; NEW.reject_reason := NULL; NEW.exported_in := NULL; NEW.settled_in := NULL;
  NEW.name := 'Vorschuss ' || t.name;
  SELECT pe.user_id INTO proj_user FROM projects p JOIN employees pe ON pe.id = p.manager_id WHERE p.id = t.project_id AND pe.active;
  SELECT m.user_id INTO mgr_user FROM employees m WHERE m.id = e.manager_id AND m.active;
  NEW.approver_id := (SELECT c FROM unnest(ARRAY[proj_user, e.leave_approver_id, mgr_user]) WITH ORDINALITY AS x(c, n)
                      WHERE c IS NOT NULL AND c IS DISTINCT FROM emp_user ORDER BY n LIMIT 1);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_advance_guard BEFORE INSERT OR UPDATE ON expense_advances FOR EACH ROW EXECUTE FUNCTION expense_advance_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION expense_advance_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Ein Vorschuss lässt sich nicht löschen – bitte zurückziehen (stornieren)' USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_advance_no_delete BEFORE DELETE ON expense_advances FOR EACH ROW EXECUTE FUNCTION expense_advance_no_delete();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION expense_advance_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  who int[];
  emp_user int;
  emp_name text;
  amt text := replace(to_char(NEW.amount, 'FM999990.00'), '.', ',') || ' €';
BEGIN
  SELECT user_id, full_name INTO emp_user, emp_name FROM employees WHERE id = NEW.employee_id;
  IF TG_OP = 'INSERT' THEN
    who := CASE WHEN NEW.approver_id IS NOT NULL THEN ARRAY[NEW.approver_id] ELSE kraken_users_with('expense.approve', NEW.company_id) END;
    IF cardinality(who) = 0 THEN who := kraken_users_with('*', NEW.company_id); END IF;
    PERFORM kraken_notify(who, 'Reisekostenvorschuss zu prüfen: ' || emp_name, NEW.name || ' – ' || amt, '/spesen/pruefen', 'expense', 'expense_advance', NEW.id);
  ELSIF NEW.state <> OLD.state AND NEW.state IN ('approved', 'rejected') AND emp_user IS NOT NULL THEN
    PERFORM kraken_notify(ARRAY[emp_user],
      CASE NEW.state WHEN 'approved' THEN 'Vorschuss genehmigt – wird mit der nächsten Lohnabrechnung ausgezahlt' ELSE 'Vorschuss abgelehnt' END,
      NEW.name || ' – ' || amt || CASE WHEN NEW.state = 'rejected' THEN ': ' || NEW.reject_reason ELSE '' END, '/spesen', 'expense', 'expense_advance', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_advance_notify AFTER INSERT OR UPDATE ON expense_advances FOR EACH ROW EXECUTE FUNCTION expense_advance_notify();
--> statement-breakpoint

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['expense_advance.read', 'expense_advance.create', 'expense_advance.write']) ORDER BY 1)
  WHERE 'expense.approve' = ANY (permissions) AND NOT ('*' = ANY (permissions));
