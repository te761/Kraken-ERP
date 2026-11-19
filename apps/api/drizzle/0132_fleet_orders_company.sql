/* Fuhrpark und Aufträge (Issue #18):
   - Tankkarten-Import nur für Fahrzeuge der eigenen Unternehmen, mehrdeutige Karten/Kennzeichen werden gemeldet,
     „Volltankung“ nur angenommen, wenn die Datei einen Kilometerstand hat; Hinweis an die Verwaltung des Unternehmens
   - unbestätigte Kilometer-Ausreißer bestimmen weder den Fahrzeugstand noch die Prüfung späterer Stände
   - Auftrag und Monteur im selben Unternehmen */

ALTER TABLE "vehicle_odometer" ADD COLUMN "confirmed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
DROP FUNCTION IF EXISTS vehicle_fuel_import(jsonb, int, boolean);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vehicle_fuel_import(p_rows jsonb, p_user int, p_dry boolean, p_companies int[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  x jsonb;
  res jsonb := '[]'::jsonb;
  seen text[] := '{}';
  n_new int := 0; n_merged int := 0; n_dup int := 0; n_none int := 0; n_bad int := 0; n_warn int := 0;
  v_card_id int;
  v_vehicle int;
  v_day date;
  v_liters numeric;
  v_amount numeric;
  v_km int;
  v_ref text;
  v_plate text;
  v_status text;
  v_msg text;
  v_ex_id int;
  v_ex_source text;
  v_key text;
  v_id int;
  v_company int;
  v_stat jsonb;
  v_hits int;
  v_comp int;
BEGIN
  PERFORM set_config('kraken.quiet', 'on', true);
  FOR x IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    v_status := NULL; v_msg := NULL; v_vehicle := NULL; v_card_id := NULL; v_ex_id := NULL; v_ex_source := NULL;
    BEGIN
      v_day := (x ->> 'day')::date;
      v_liters := (x ->> 'liters')::numeric;
      v_amount := (x ->> 'amount')::numeric;
      v_km := nullif(x ->> 'km', '')::int;
    EXCEPTION WHEN OTHERS THEN
      v_status := 'invalid'; v_msg := 'Datum, Menge oder Betrag nicht lesbar';
    END;
    IF v_status IS NULL AND (v_day IS NULL OR v_liters IS NULL OR v_liters <= 0 OR v_amount IS NULL OR v_amount < 0) THEN
      v_status := 'invalid'; v_msg := 'Datum, Menge oder Betrag fehlt oder ist ungültig';
    END IF;
    IF v_status IS NULL AND v_day > kraken_local_day(now()) THEN
      v_status := 'invalid'; v_msg := 'Datum liegt in der Zukunft';
    END IF;
    IF v_status IS NULL THEN
      v_ref := nullif(trim(x ->> 'ref'), '');
      v_plate := upper(regexp_replace(coalesce(x ->> 'plate', ''), '[^A-Za-z0-9ÄÖÜäöü]', '', 'g'));
      -- nur Fahrzeuge der Unternehmen der importierenden Person (Issue #18); mehrere Treffer = nicht eindeutig
      v_hits := 0;
      IF nullif(trim(x ->> 'cardNumber'), '') IS NOT NULL THEN
        SELECT min(c.id), min(c.vehicle_id), count(*) INTO v_card_id, v_vehicle, v_hits FROM vehicle_cards c JOIN vehicles v ON v.id = c.vehicle_id
          WHERE c.active AND v.active AND (v.company_id IS NULL OR v.company_id = ANY (p_companies))
            AND regexp_replace(c.number, '\s', '', 'g') = regexp_replace(x ->> 'cardNumber', '\s', '', 'g');
        IF v_hits > 1 THEN v_card_id := NULL; v_vehicle := NULL; END IF;
      END IF;
      IF v_vehicle IS NULL AND v_hits <= 1 AND v_plate <> '' THEN
        SELECT min(id), count(*) INTO v_vehicle, v_hits FROM vehicles
          WHERE active AND (company_id IS NULL OR company_id = ANY (p_companies))
            AND upper(regexp_replace(coalesce(license_plate, ''), '[^A-Za-z0-9ÄÖÜäöü]', '', 'g')) = v_plate;
        IF v_hits > 1 THEN v_vehicle := NULL; END IF;
      END IF;
      IF v_vehicle IS NULL AND v_hits > 1 THEN
        v_status := 'nomatch'; v_msg := 'Karte bzw. Kennzeichen ist nicht eindeutig (mehrere Fahrzeuge) – von Hand zuordnen';
      ELSIF v_vehicle IS NULL THEN
        v_status := 'nomatch'; v_msg := 'Keine Karte oder kein Kennzeichen passt zu einem Fahrzeug';
      END IF;
    END IF;
    IF v_status IS NULL THEN
      v_key := v_vehicle || '|' || v_day || '|' || v_liters || '|' || v_amount || '|' || coalesce(v_ref, '');
      IF v_key = ANY (seen) THEN
        v_status := 'duplicate'; v_msg := 'Kommt in der Datei doppelt vor';
      ELSE
        seen := seen || v_key;
        -- gleiche Transaktionsnummer, sonst gleicher Tag mit gleicher Menge und gleichem Betrag
        SELECT id, source INTO v_ex_id, v_ex_source FROM vehicle_fuelings
          WHERE vehicle_id = v_vehicle AND active AND v_ref IS NOT NULL AND external_ref = v_ref LIMIT 1;
        IF v_ex_id IS NOT NULL THEN
          v_status := 'duplicate'; v_msg := 'Transaktionsnummer schon importiert';
        ELSE
          SELECT id, source INTO v_ex_id, v_ex_source FROM vehicle_fuelings
            WHERE vehicle_id = v_vehicle AND active AND day = v_day AND abs(liters - v_liters) < 0.05 AND abs(amount - v_amount) < 0.02
              AND NOT (v_ref IS NOT NULL AND external_ref IS NOT NULL AND external_ref <> v_ref) LIMIT 1;
          IF v_ex_id IS NOT NULL THEN
            IF v_ex_source = 'manual' THEN
              v_status := 'merged'; v_msg := 'Von Hand erfasste Tankung ergänzt';
            ELSE
              v_status := 'duplicate'; v_msg := 'Tankung ist schon erfasst';
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
    IF v_status IS NULL THEN
      v_status := 'imported'; v_msg := NULL;
      IF NOT p_dry THEN
        INSERT INTO vehicle_fuelings (vehicle_id, card_id, day, fuel, liters, amount, km, full_tank, station, source, external_ref, created_by, updated_by)
        VALUES (v_vehicle, v_card_id, v_day, nullif(x ->> 'fuel', ''), v_liters, v_amount, v_km, coalesce((x ->> 'fullTank')::boolean, v_km IS NOT NULL),
                left(nullif(trim(x ->> 'station'), ''), 120), 'import', left(v_ref, 80), p_user, p_user);
      END IF;
    ELSIF v_status = 'merged' AND NOT p_dry THEN
      UPDATE vehicle_fuelings SET card_id = coalesce(card_id, v_card_id), external_ref = coalesce(external_ref, left(v_ref, 80)), source = 'both',
             station = coalesce(station, left(nullif(trim(x ->> 'station'), ''), 120)), km = coalesce(km, v_km), updated_by = p_user
        WHERE id = v_ex_id;
    END IF;
    IF v_status = 'imported' THEN n_new := n_new + 1;
    ELSIF v_status = 'merged' THEN n_merged := n_merged + 1;
    ELSIF v_status = 'duplicate' THEN n_dup := n_dup + 1;
    ELSIF v_status = 'nomatch' THEN n_none := n_none + 1;
    ELSE n_bad := n_bad + 1; END IF;
    res := res || jsonb_build_object('line', x -> 'line', 'status', v_status, 'message', v_msg);
  END LOOP;
  PERFORM set_config('kraken.quiet', 'off', true);

  IF NOT p_dry THEN
    SELECT count(*)::int INTO n_warn FROM vehicle_fuelings f
      WHERE f.source IN ('import', 'both') AND f.warning IS NOT NULL AND f.updated_by = p_user AND f.updated_at > now() - interval '1 minute';
    IF n_new + n_merged > 0 THEN
      -- Fuhrparkverwaltung der betroffenen Unternehmen (nicht die aller Unternehmen)
      FOR v_comp IN SELECT DISTINCT company_id FROM vehicle_fuelings
                    WHERE source IN ('import', 'both') AND updated_by = p_user AND updated_at > now() - interval '1 minute' LOOP
        PERFORM kraken_notify(vehicle_managers(v_comp), 'Tankkarten-Abrechnung importiert',
          n_new || ' neu, ' || n_merged || ' ergänzt, ' || n_dup || ' doppelt, ' || n_none || ' ohne Fahrzeug, ' || n_bad || ' ungültig' ||
          CASE WHEN n_warn > 0 THEN ' – ' || n_warn || ' auffällig' ELSE '' END,
          '/m/vehicle_fueling', 'vehicle', 'vehicle_fueling', NULL);
      END LOOP;
    END IF;
  END IF;
  v_stat := jsonb_build_object('imported', n_new, 'merged', n_merged, 'duplicates', n_dup, 'unmatched', n_none, 'invalid', n_bad, 'warnings', n_warn, 'rows', res);
  RETURN v_stat;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vehicle_odometer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prv record;
  nxt record;
  w text[] := '{}';
BEGIN
  IF NEW.km < 0 THEN
    RAISE EXCEPTION 'Der Kilometerstand darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'km';
  END IF;
  IF NEW.day > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id := (SELECT company_id FROM vehicles WHERE id = NEW.vehicle_id); END IF;
  SELECT day, km INTO prv FROM vehicle_odometer
    WHERE vehicle_id = NEW.vehicle_id AND active AND id IS DISTINCT FROM NEW.id AND day <= NEW.day
      -- ein unbestätigter Ausreißer ist kein Maßstab für spätere Stände (Issue #18)
      AND NOT (coalesce(warning, '') LIKE 'Ungewöhnlich%' AND NOT confirmed)
    ORDER BY day DESC, id DESC LIMIT 1;
  SELECT day, km INTO nxt FROM vehicle_odometer
    WHERE vehicle_id = NEW.vehicle_id AND active AND id IS DISTINCT FROM NEW.id AND day > NEW.day
      AND NOT (coalesce(warning, '') LIKE 'Ungewöhnlich%' AND NOT confirmed)
    ORDER BY day, id LIMIT 1;
  IF prv.km IS NOT NULL AND NEW.km < prv.km THEN
    w := w || ('Niedriger als der Stand vom ' || to_char(prv.day, 'DD.MM.YYYY') || ' (' || prv.km || ' km)');
  ELSIF prv.km IS NOT NULL AND (NEW.km - prv.km) > 1500 * greatest(1, NEW.day - prv.day) THEN
    w := w || ('Ungewöhnlich viele Kilometer seit dem ' || to_char(prv.day, 'DD.MM.YYYY') || ' (+' || (NEW.km - prv.km) || ' km)');
  END IF;
  IF nxt.km IS NOT NULL AND NEW.km > nxt.km THEN
    w := w || ('Höher als der spätere Stand vom ' || to_char(nxt.day, 'DD.MM.YYYY') || ' (' || nxt.km || ' km)');
  END IF;
  NEW.warning := left(nullif(array_to_string(w, '; '), ''), 200);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vehicle_odometer_after() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  vid int := CASE WHEN TG_OP = 'DELETE' THEN OLD.vehicle_id ELSE NEW.vehicle_id END;
  cur record;
  vname text;
BEGIN
  SELECT km, day INTO cur FROM vehicle_odometer
    WHERE vehicle_id = vid AND active AND (warning IS NULL OR warning NOT LIKE 'Niedriger%')
      -- unbestätigte Ausreißer („Ungewöhnlich viele Kilometer“) werden nicht zum Fahrzeugstand (Issue #18)
      AND NOT (coalesce(warning, '') LIKE 'Ungewöhnlich%' AND NOT confirmed)
    ORDER BY day DESC, id DESC LIMIT 1;
  UPDATE vehicles SET odometer = cur.km, odometer_day = cur.day
    WHERE id = vid AND (odometer IS DISTINCT FROM cur.km OR odometer_day IS DISTINCT FROM cur.day);
  IF TG_OP <> 'DELETE' AND NEW.warning IS NOT NULL AND NEW.source <> 'fuel' AND (TG_OP = 'INSERT' OR OLD.warning IS DISTINCT FROM NEW.warning)
     AND current_setting('kraken.quiet', true) IS DISTINCT FROM 'on' THEN
    SELECT name INTO vname FROM vehicles WHERE id = vid;
    PERFORM kraken_notify(vehicle_managers(NEW.company_id), 'Auffälliger Kilometerstand: ' || vname,
      to_char(NEW.day, 'DD.MM.YYYY') || ', ' || NEW.km || ' km – ' || NEW.warning, '/m/vehicle_odometer/' || NEW.id, 'vehicle', 'vehicle_odometer', NEW.id);
  END IF;
  PERFORM vehicle_plans_refresh(vid);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.reference := nullif(btrim(NEW.reference), '');
  SELECT company_id INTO NEW.company_id FROM projects WHERE id = NEW.project_id;
  -- Monteur aus demselben Unternehmen wie das Projekt (Issue #18)
  IF NEW.employee_id IS NOT NULL AND NEW.company_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id)
     AND EXISTS (SELECT 1 FROM employees e WHERE e.id = NEW.employee_id AND e.company_id IS DISTINCT FROM NEW.company_id) THEN
    RAISE EXCEPTION 'Der Monteur gehört zu einem anderen Unternehmen als das Projekt' USING ERRCODE = 'KR400', HINT = 'employeeId';
  END IF;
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
