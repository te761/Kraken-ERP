-- Spesen: Verpflegungspauschalen, Auslöse, Fahrtkosten, Auslagen mit Beleg.
-- Alles Rechnen und Prüfen passiert hier; die Oberfläche zeigt nur an.

-- Satz zu einem Code am Stichtag: Satz des Unternehmens vor allgemeinem, jüngster Gültigkeitsbeginn zuerst
CREATE OR REPLACE FUNCTION expense_rate(p_code text, p_day date, p_company int) RETURNS expense_rates LANGUAGE sql STABLE AS $$
  SELECT r.* FROM expense_rates r
  WHERE r.code = p_code AND r.active AND r.valid_from <= p_day AND (r.company_id IS NULL OR r.company_id = p_company)
  ORDER BY (r.company_id IS NULL), r.valid_from DESC LIMIT 1
$$;
--> statement-breakpoint

-- gesetzliche Sätze ab 2020 (§ 9 Abs. 4a EStG, Fahrtkosten § 9 Abs. 1 Nr. 4a EStG); Lohnarten trägt das Büro ein
INSERT INTO expense_rates (code, name, kind, unit, amount, sequence) VALUES
  ('meal_8h',     'Verpflegung: mehr als 8 Stunden abwesend', 'meal',    'day', 14,   10),
  ('meal_24h',    'Verpflegung: 24 Stunden abwesend',         'meal',    'day', 28,   20),
  ('meal_travel', 'Verpflegung: An- oder Abreisetag',         'meal',    'day', 14,   30),
  ('mileage_car', 'Fahrt mit privatem Pkw',                   'mileage', 'km',  0.30, 40),
  ('receipt',     'Auslagenersatz gegen Beleg',               'receipt', 'eur', 0,    50);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION expense_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  emp_user int;
  r expense_rates;
  rb expense_rates;
  recalc boolean;
  h numeric;
  cut numeric := 0;
  proj_user int;
  mgr_user int;
  today date := kraken_local_day(now());
  km text;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  emp_user := e.user_id;
  NEW.company_id := e.company_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Übergabe an die Lohnabrechnung bleibt alles, wie es war
    IF OLD.exported_in IS NOT NULL THEN
      IF (to_jsonb(NEW) - 'updated_at' - 'updated_by') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by') THEN
        RAISE EXCEPTION 'Dieser Eintrag ist schon an die Lohnabrechnung übergeben und lässt sich nicht mehr ändern' USING ERRCODE = 'KR409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'draft' AND NEW.state IN ('submitted', 'cancelled'))
      OR (OLD.state = 'submitted' AND NEW.state IN ('approved', 'rejected', 'draft'))
      OR (OLD.state = 'rejected' AND NEW.state = 'draft')
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state <> 'draft' AND
       (NEW.employee_id, NEW.kind, NEW.day, NEW.project_id, NEW.trip, NEW.time_from, NEW.time_to, NEW.breakfast, NEW.lunch, NEW.dinner,
        NEW.rate_id, NEW.quantity, NEW.from_place, NEW.to_place, NEW.category, NEW.merchant, NEW.receipt_amount, NEW.description)
       IS DISTINCT FROM
       (OLD.employee_id, OLD.kind, OLD.day, OLD.project_id, OLD.trip, OLD.time_from, OLD.time_to, OLD.breakfast, OLD.lunch, OLD.dinner,
        OLD.rate_id, OLD.quantity, OLD.from_place, OLD.to_place, OLD.category, OLD.merchant, OLD.receipt_amount, OLD.description) THEN
      RAISE EXCEPTION 'Nach dem Einreichen lässt sich der Eintrag nicht mehr ändern – bitte zurückziehen und dann ändern' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Eigene Spesen kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
    IF NEW.state = 'draft' AND OLD.state <> 'draft' THEN
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
    END IF;
    -- der Ablehnungsgrund bleibt beim Überarbeiten stehen und verschwindet mit dem erneuten Einreichen
    IF NEW.state = 'submitted' AND OLD.state <> 'submitted' THEN NEW.reject_reason := NULL; END IF;
    recalc := OLD.state = 'draft';
  ELSE
    IF NEW.state NOT IN ('draft', 'submitted') THEN NEW.state := 'draft'; END IF;
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.reject_reason := NULL;
    NEW.exported_in := NULL;
    recalc := true;
  END IF;

  IF recalc THEN
    IF NEW.day > today THEN
      RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
    END IF;
    NEW.hours := NULL;

    IF NEW.kind = 'meal' THEN
      IF NEW.trip IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, wie lange Sie unterwegs waren' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = NEW.employee_id AND l.active AND l.state = 'approved'
                 AND l.day_part = 'full' AND NEW.day BETWEEN l.date_from AND l.date_to) THEN
        RAISE EXCEPTION 'An diesem Tag ist eine Abwesenheit (Urlaub, Krankheit …) eingetragen' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF EXISTS (SELECT 1 FROM expenses x WHERE x.employee_id = NEW.employee_id AND x.day = NEW.day AND x.kind = 'meal' AND x.active
                 AND x.state IN ('draft', 'submitted', 'approved') AND x.id <> coalesce(NEW.id, 0)) THEN
        RAISE EXCEPTION 'Für diesen Tag gibt es schon eine Verpflegungspauschale' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF NEW.trip = 'day' THEN
        IF NEW.time_from IS NULL OR NEW.time_to IS NULL THEN
          RAISE EXCEPTION 'Bitte Abfahrt und Rückkehr angeben' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        IF NEW.time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR NEW.time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
          RAISE EXCEPTION 'Uhrzeit bitte als HH:MM angeben, z. B. 06:30' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        h := extract(epoch FROM (NEW.time_to::time - NEW.time_from::time)) / 3600;
        IF h <= 0 THEN
          RAISE EXCEPTION 'Die Rückkehr liegt vor der Abfahrt (eintägig, bis 23:59 Uhr)' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        NEW.hours := round(h, 1);
        IF h <= 8 THEN
          RAISE EXCEPTION 'Bei höchstens 8 Stunden Abwesenheit gibt es keine Pauschale' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        r := expense_rate('meal_8h', NEW.day, NEW.company_id);
      ELSIF NEW.trip IN ('arrival', 'departure') THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_travel', NEW.day, NEW.company_id);
      ELSIF NEW.trip = 'full' THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_24h', NEW.day, NEW.company_id);
      ELSE
        RAISE EXCEPTION 'Unbekannte Art der Abwesenheit' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Satz der Verpflegungspauschale (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      -- gestellte Mahlzeiten kürzen um 20 % (Frühstück) bzw. 40 % (Mittag, Abend) der 24-Stunden-Pauschale
      rb := expense_rate('meal_24h', NEW.day, NEW.company_id);
      cut := (CASE WHEN NEW.breakfast THEN 0.2 ELSE 0 END + CASE WHEN NEW.lunch THEN 0.4 ELSE 0 END + CASE WHEN NEW.dinner THEN 0.4 ELSE 0 END)
             * coalesce(rb.amount, r.amount);
      NEW.rate_id := r.id;
      NEW.quantity := 1;
      NEW.amount := greatest(round(r.amount - cut, 2), 0);
      NEW.taxfree_amount := NEW.amount;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := 'Verpflegung ' || to_char(NEW.day, 'DD.MM.YYYY') || CASE NEW.trip WHEN 'arrival' THEN ' (Anreise)' WHEN 'departure' THEN ' (Abreise)' WHEN 'full' THEN ' (ganztägig)' ELSE '' END;

    ELSIF NEW.kind = 'tariff' THEN
      SELECT * INTO r FROM expense_rates WHERE id = NEW.rate_id;
      IF r.id IS NULL OR r.kind <> 'tariff' OR NOT r.active THEN
        RAISE EXCEPTION 'Bitte eine Auslöse wählen' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      IF r.valid_from > NEW.day OR (r.company_id IS NOT NULL AND r.company_id <> NEW.company_id) THEN
        RAISE EXCEPTION 'Dieser Satz gilt an dem Tag nicht' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <= 0 OR NEW.quantity > 31 THEN
        RAISE EXCEPTION 'Anzahl bitte zwischen 0,01 und 31' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      NEW.amount := round(r.amount * NEW.quantity, 2);
      NEW.taxfree_amount := round(least(coalesce(r.taxfree_amount, r.amount), r.amount) * NEW.quantity, 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := r.name || ' ' || to_char(NEW.day, 'DD.MM.YYYY');

    ELSIF NEW.kind = 'mileage' THEN
      r := expense_rate('mileage_car', NEW.day, NEW.company_id);
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Kilometersatz (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.quantity IS NULL OR NEW.quantity <= 0 OR NEW.quantity > 5000 THEN
        RAISE EXCEPTION 'Kilometer bitte zwischen 0,1 und 5000' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      IF coalesce(trim(NEW.from_place), '') = '' OR coalesce(trim(NEW.to_place), '') = '' THEN
        RAISE EXCEPTION 'Bitte Start und Ziel der Fahrt angeben' USING ERRCODE = 'KR400', HINT = 'fromPlace';
      END IF;
      NEW.rate_id := r.id;
      NEW.amount := round(NEW.quantity * r.amount, 2);
      NEW.taxfree_amount := round(NEW.quantity * least(coalesce(r.taxfree_amount, r.amount), r.amount), 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      km := replace(trim(to_char(NEW.quantity, 'FM99990.0')), '.', ',');
      NEW.name := 'Fahrt ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || km || ' km)';

    ELSIF NEW.kind = 'receipt' THEN
      IF NEW.category IS NULL OR NEW.category NOT IN ('fuel', 'parking', 'material', 'purchase', 'other') THEN
        RAISE EXCEPTION 'Bitte angeben, wofür der Beleg ist' USING ERRCODE = 'KR400', HINT = 'category';
      END IF;
      IF NEW.receipt_amount IS NULL OR NEW.receipt_amount <= 0 OR NEW.receipt_amount > 50000 THEN
        RAISE EXCEPTION 'Betrag bitte größer als 0 und höchstens 50.000 €' USING ERRCODE = 'KR400', HINT = 'receiptAmount';
      END IF;
      r := expense_rate('receipt', NEW.day, NEW.company_id);
      NEW.rate_id := r.id;
      NEW.amount := NEW.receipt_amount;
      NEW.taxfree_amount := NEW.receipt_amount;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.quantity := NULL; NEW.from_place := NULL; NEW.to_place := NULL;
      NEW.name := 'Beleg ' || CASE NEW.category WHEN 'fuel' THEN 'Tanken' WHEN 'parking' THEN 'Parken/Maut' WHEN 'material' THEN 'Material/Werkzeug'
                                                 WHEN 'purchase' THEN 'Einkauf für die Firma' ELSE 'Sonstiges' END
                  || ' ' || replace(to_char(NEW.receipt_amount, 'FM999990.00'), '.', ',') || ' € ' || to_char(NEW.day, 'DD.MM.YYYY');
    ELSE
      RAISE EXCEPTION 'Unbekannte Art von Spesen' USING ERRCODE = 'KR400', HINT = 'kind';
    END IF;
  END IF;

  -- Einreichen: Beleg dabei? Wer prüft?
  IF NEW.state = 'submitted' AND (TG_OP = 'INSERT' OR OLD.state <> 'submitted') THEN
    IF NEW.kind = 'receipt' AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.model = 'expense' AND a.record_id = NEW.id) THEN
      RAISE EXCEPTION 'Bitte das Foto oder die Datei des Belegs anhängen' USING ERRCODE = 'KR400';
    END IF;
    SELECT pe.user_id INTO proj_user FROM projects p JOIN employees pe ON pe.id = p.manager_id WHERE p.id = NEW.project_id AND pe.active;
    SELECT m.user_id INTO mgr_user FROM employees m WHERE m.id = e.manager_id AND m.active;
    NEW.approver_id := (SELECT c FROM unnest(ARRAY[proj_user, e.leave_approver_id, mgr_user]) WITH ORDINALITY AS t(c, n)
                        WHERE c IS NOT NULL AND c IS DISTINCT FROM emp_user ORDER BY n LIMIT 1);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_guard BEFORE INSERT OR UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION expense_guard();
--> statement-breakpoint

-- Löschen nur im Entwurf (sonst stornieren)
CREATE OR REPLACE FUNCTION expense_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'draft' OR OLD.exported_in IS NOT NULL THEN
    RAISE EXCEPTION 'Eingereichte Spesen lassen sich nicht löschen – bitte stornieren' USING ERRCODE = 'KR409';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_no_delete BEFORE DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION expense_no_delete();
--> statement-breakpoint

-- Benachrichtigungen: zur Prüfung an die Prüferin/den Prüfer, Entscheidung an die Person
CREATE OR REPLACE FUNCTION expense_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  who int[];
  emp_user int;
  emp_name text;
BEGIN
  SELECT user_id, full_name INTO emp_user, emp_name FROM employees WHERE id = NEW.employee_id;
  IF NEW.state = 'submitted' AND (TG_OP = 'INSERT' OR OLD.state <> 'submitted') THEN
    who := CASE WHEN NEW.approver_id IS NOT NULL THEN ARRAY[NEW.approver_id] ELSE kraken_users_with('expense.approve', NEW.company_id) END;
    IF cardinality(who) = 0 THEN who := kraken_users_with('*', NEW.company_id); END IF;
    PERFORM kraken_notify(who, 'Spesen zu prüfen: ' || emp_name, NEW.name || ' – ' || replace(to_char(NEW.amount, 'FM999990.00'), '.', ',') || ' €', '/spesen/pruefen', 'expense', 'expense', NEW.id);
  ELSIF TG_OP = 'UPDATE' AND NEW.state IN ('approved', 'rejected') AND OLD.state <> NEW.state AND emp_user IS NOT NULL THEN
    PERFORM kraken_notify(ARRAY[emp_user],
      CASE NEW.state WHEN 'approved' THEN 'Spesen genehmigt' ELSE 'Spesen abgelehnt' END,
      NEW.name || CASE WHEN NEW.state = 'rejected' THEN ': ' || NEW.reject_reason ELSE '' END, '/spesen', 'expense', 'expense', NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER expense_notify AFTER INSERT OR UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION expense_notify();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('expense');
--> statement-breakpoint

-- Rechte: wer sich selbst Urlaub eintragen darf, darf auch Spesen eintragen; Personal verwaltet und prüft alles
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['expense.self']) ORDER BY 1)
  WHERE 'leave.self' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'expense.read', 'expense.create', 'expense.write', 'expense.delete', 'expense.approve',
    'expense_rate.read', 'expense_rate.create', 'expense_rate.write', 'expense_rate.delete']) ORDER BY 1)
  WHERE 'leave.approve' = ANY (permissions);
