-- Fuhrpark: Tankkarten, Tankungen (Verbrauch, Kosten je km, Auffälligkeiten), Kilometerstand, Wartungsintervalle, Verträge aller Art

ALTER TABLE vehicle_cards ADD CONSTRAINT vehicle_cards_kind_ck CHECK (kind IN ('fuel', 'service', 'charge', 'toll', 'other'));
--> statement-breakpoint
ALTER TABLE vehicle_fuelings ADD CONSTRAINT vehicle_fuelings_source_ck CHECK (source IN ('manual', 'import', 'both'));
--> statement-breakpoint
ALTER TABLE vehicle_fuelings ADD CONSTRAINT vehicle_fuelings_fuel_ck CHECK (fuel IS NULL OR fuel IN ('diesel', 'petrol', 'electric', 'hybrid', 'lpg'));
--> statement-breakpoint
ALTER TABLE vehicles ADD CONSTRAINT vehicles_fuel_type_ck CHECK (fuel_type IS NULL OR fuel_type IN ('diesel', 'petrol', 'electric', 'hybrid', 'lpg'));
--> statement-breakpoint
ALTER TABLE vehicle_contracts ADD CONSTRAINT vehicle_contracts_period_ck CHECK (cost_period IN ('month', 'quarter', 'half', 'year', 'once'));
--> statement-breakpoint
ALTER TABLE vehicle_service_plans ADD CONSTRAINT vehicle_service_plans_state_ck CHECK (state IN ('ok', 'due', 'overdue'));
--> statement-breakpoint
ALTER TABLE vehicle_odometer ADD CONSTRAINT vehicle_odometer_source_ck CHECK (source IN ('manual', 'fuel', 'service'));
--> statement-breakpoint
ALTER TABLE vehicle_odometer ADD CONSTRAINT vehicle_odometer_fueling_fk FOREIGN KEY (fueling_id) REFERENCES vehicle_fuelings (id) ON DELETE CASCADE;
--> statement-breakpoint

INSERT INTO vehicle_contract_types (name, sequence, notice_days) VALUES
  ('Leasing', 10, 90), ('Finanzierung', 20, 90), ('Kfz-Haftpflicht', 30, 30), ('Vollkasko', 40, 30), ('Teilkasko', 50, 30),
  ('Kfz-Steuer', 60, NULL), ('Service- / Wartungsvertrag', 70, 30), ('Garantieverlängerung', 80, NULL), ('Miete', 90, 30),
  ('Schutzbrief / Pannenhilfe', 100, 30), ('Maut / Vignette', 110, NULL), ('Reifenservice', 120, NULL), ('Sonstiges', 999, NULL)
  ON CONFLICT (name) DO NOTHING;
--> statement-breakpoint

-- Empfänger für Meldungen: Fuhrparkverwaltung der Firma (Recht vehicle.write), sonst Administratoren
CREATE OR REPLACE FUNCTION vehicle_managers(p_company int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN cardinality(kraken_users_with('vehicle.write', p_company)) > 0 THEN kraken_users_with('vehicle.write', p_company)
              ELSE kraken_users_with('*', p_company) END
$$;
--> statement-breakpoint

-- ───────────── Verträge ─────────────
CREATE OR REPLACE FUNCTION vehicle_contract_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v record;
  t record;
  f numeric;
BEGIN
  SELECT company_id INTO v FROM vehicles WHERE id = NEW.vehicle_id;
  IF NEW.company_id IS NULL THEN NEW.company_id := v.company_id; END IF;
  IF NEW.start_date IS NOT NULL AND NEW.end_date IS NOT NULL AND NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'Das Vertragsende liegt vor dem Beginn' USING ERRCODE = 'KR400', HINT = 'endDate';
  END IF;
  IF NEW.cost IS NOT NULL AND NEW.cost < 0 THEN
    RAISE EXCEPTION 'Der Betrag darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'cost';
  END IF;
  IF NEW.notice_days IS NOT NULL AND NEW.notice_days < 0 THEN
    RAISE EXCEPTION 'Die Kündigungsfrist darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'noticeDays';
  END IF;
  IF NEW.km_per_year IS NOT NULL AND NEW.km_per_year <= 0 THEN
    RAISE EXCEPTION 'Die Kilometer je Jahr müssen größer als 0 sein' USING ERRCODE = 'KR400', HINT = 'kmPerYear';
  END IF;
  IF NEW.notice_days IS NULL AND (TG_OP = 'INSERT') THEN
    SELECT notice_days INTO t FROM vehicle_contract_types WHERE id = NEW.type_id;
    NEW.notice_days := t.notice_days;
  END IF;
  f := CASE NEW.cost_period WHEN 'month' THEN 12 WHEN 'quarter' THEN 4 WHEN 'half' THEN 2 WHEN 'year' THEN 1 ELSE NULL END;
  NEW.yearly_cost := CASE WHEN NEW.cost IS NULL OR f IS NULL THEN NULL ELSE round(NEW.cost * f, 2) END;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_contract_guard BEFORE INSERT OR UPDATE ON vehicle_contracts FOR EACH ROW EXECUTE FUNCTION vehicle_contract_guard();
--> statement-breakpoint

-- ───────────── Karten ─────────────
CREATE OR REPLACE FUNCTION vehicle_card_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.number := regexp_replace(trim(NEW.number), '\s+', ' ', 'g');
  NEW.provider := trim(NEW.provider);
  IF NEW.number = '' THEN
    RAISE EXCEPTION 'Bitte die Kartennummer angeben' USING ERRCODE = 'KR400', HINT = 'number';
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id := (SELECT company_id FROM vehicles WHERE id = NEW.vehicle_id); END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_card_guard BEFORE INSERT OR UPDATE ON vehicle_cards FOR EACH ROW EXECUTE FUNCTION vehicle_card_guard();
--> statement-breakpoint

-- ───────────── Wartungsintervalle ─────────────
CREATE OR REPLACE FUNCTION vehicle_plan_state(p_next_km int, p_next_day date, p_odo int, p_warn_km int, p_warn_days int) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN (p_next_km IS NOT NULL AND p_odo IS NOT NULL AND p_odo >= p_next_km) OR (p_next_day IS NOT NULL AND p_next_day < kraken_local_day(now())) THEN 'overdue'
    WHEN (p_next_km IS NOT NULL AND p_odo IS NOT NULL AND p_odo >= p_next_km - p_warn_km) OR (p_next_day IS NOT NULL AND p_next_day <= kraken_local_day(now()) + p_warn_days) THEN 'due'
    ELSE 'ok' END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vehicle_plan_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v record;
BEGIN
  SELECT odometer, company_id INTO v FROM vehicles WHERE id = NEW.vehicle_id;
  IF NEW.interval_km IS NULL AND NEW.interval_days IS NULL THEN
    RAISE EXCEPTION 'Bitte einen Abstand in Kilometern und/oder Tagen angeben' USING ERRCODE = 'KR400', HINT = 'intervalKm';
  END IF;
  IF NEW.interval_km IS NOT NULL AND NEW.interval_km <= 0 THEN
    RAISE EXCEPTION 'Der Abstand in Kilometern muss größer als 0 sein' USING ERRCODE = 'KR400', HINT = 'intervalKm';
  END IF;
  IF NEW.interval_days IS NOT NULL AND NEW.interval_days <= 0 THEN
    RAISE EXCEPTION 'Der Abstand in Tagen muss größer als 0 sein' USING ERRCODE = 'KR400', HINT = 'intervalDays';
  END IF;
  IF NEW.warn_km < 0 OR NEW.warn_days < 0 THEN
    RAISE EXCEPTION 'Die Vorwarnung darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'warnKm';
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- ohne Angabe „zuletzt“ rechnet der Abstand ab jetzt
    IF NEW.interval_km IS NOT NULL AND NEW.last_km IS NULL THEN NEW.last_km := v.odometer; END IF;
    IF NEW.interval_days IS NOT NULL AND NEW.last_day IS NULL THEN NEW.last_day := kraken_local_day(now()); END IF;
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id := v.company_id; END IF;
  NEW.next_km := CASE WHEN NEW.interval_km IS NOT NULL AND NEW.last_km IS NOT NULL THEN NEW.last_km + NEW.interval_km END;
  NEW.next_day := CASE WHEN NEW.interval_days IS NOT NULL AND NEW.last_day IS NOT NULL THEN NEW.last_day + NEW.interval_days END;
  NEW.state := vehicle_plan_state(NEW.next_km, NEW.next_day, v.odometer, NEW.warn_km, NEW.warn_days);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_plan_guard BEFORE INSERT OR UPDATE ON vehicle_service_plans FOR EACH ROW EXECUTE FUNCTION vehicle_plan_guard();
--> statement-breakpoint

-- ───────────── Kilometerstand ─────────────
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
    WHERE vehicle_id = NEW.vehicle_id AND active AND id IS DISTINCT FROM NEW.id AND day <= NEW.day ORDER BY day DESC, id DESC LIMIT 1;
  SELECT day, km INTO nxt FROM vehicle_odometer
    WHERE vehicle_id = NEW.vehicle_id AND active AND id IS DISTINCT FROM NEW.id AND day > NEW.day ORDER BY day, id LIMIT 1;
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
CREATE TRIGGER vehicle_odometer_guard BEFORE INSERT OR UPDATE ON vehicle_odometer FOR EACH ROW EXECUTE FUNCTION vehicle_odometer_guard();
--> statement-breakpoint

-- Pläne neu bewerten, wenn sich der Kilometerstand ändert; fällige melden
CREATE OR REPLACE FUNCTION vehicle_plans_refresh(p_vehicle int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE vehicle_service_plans p SET state = vehicle_plan_state(p.next_km, p.next_day, v.odometer, p.warn_km, p.warn_days)
    FROM vehicles v WHERE v.id = p.vehicle_id AND p.vehicle_id = p_vehicle AND p.active
      AND p.state IS DISTINCT FROM vehicle_plan_state(p.next_km, p.next_day, v.odometer, p.warn_km, p.warn_days);
  PERFORM fleet_remind(p_vehicle);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vehicle_odometer_after() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  vid int := CASE WHEN TG_OP = 'DELETE' THEN OLD.vehicle_id ELSE NEW.vehicle_id END;
  cur record;
  vname text;
BEGIN
  SELECT km, day INTO cur FROM vehicle_odometer
    WHERE vehicle_id = vid AND active AND (warning IS NULL OR warning NOT LIKE 'Niedriger%') ORDER BY day DESC, id DESC LIMIT 1;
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
CREATE TRIGGER vehicle_odometer_after AFTER INSERT OR UPDATE OR DELETE ON vehicle_odometer FOR EACH ROW EXECUTE FUNCTION vehicle_odometer_after();
--> statement-breakpoint

-- ───────────── Tankungen ─────────────
CREATE OR REPLACE FUNCTION vehicle_fueling_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v record;
  cd record;
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NEW; END IF; -- Neuberechnung durch vehicle_fuel_recalc
  IF NEW.liters <= 0 THEN
    RAISE EXCEPTION 'Die Menge muss größer als 0 sein' USING ERRCODE = 'KR400', HINT = 'liters';
  END IF;
  IF NEW.amount < 0 THEN
    RAISE EXCEPTION 'Der Betrag darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'amount';
  END IF;
  IF NEW.km IS NOT NULL AND NEW.km < 0 THEN
    RAISE EXCEPTION 'Der Kilometerstand darf nicht negativ sein' USING ERRCODE = 'KR400', HINT = 'km';
  END IF;
  IF NEW.day > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
  END IF;
  SELECT fuel_type, company_id INTO v FROM vehicles WHERE id = NEW.vehicle_id;
  NEW.fuel := coalesce(NEW.fuel, v.fuel_type);
  IF NEW.company_id IS NULL THEN NEW.company_id := v.company_id; END IF;
  IF NEW.card_id IS NOT NULL THEN
    SELECT vehicle_id INTO cd FROM vehicle_cards WHERE id = NEW.card_id;
    IF cd.vehicle_id IS DISTINCT FROM NEW.vehicle_id THEN
      RAISE EXCEPTION 'Diese Karte gehört zu einem anderen Fahrzeug' USING ERRCODE = 'KR400', HINT = 'cardId';
    END IF;
  END IF;
  -- Duplikate: der Import prüft selbst (und führt mit manuellen Einträgen zusammen)
  IF NEW.active AND NEW.source <> 'import' AND EXISTS (
       SELECT 1 FROM vehicle_fuelings f
       WHERE f.vehicle_id = NEW.vehicle_id AND f.active AND f.day = NEW.day AND abs(f.liters - NEW.liters) < 0.05 AND abs(f.amount - NEW.amount) < 0.02
         AND f.id IS DISTINCT FROM NEW.id) THEN
    RAISE EXCEPTION 'Diese Tankung ist schon erfasst (gleicher Tag, gleiche Menge und gleicher Betrag)' USING ERRCODE = 'KR409', HINT = 'liters';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_fueling_guard BEFORE INSERT OR UPDATE ON vehicle_fuelings FOR EACH ROW EXECUTE FUNCTION vehicle_fueling_guard();
--> statement-breakpoint

-- Verbrauch je 100 km, Kosten je km und Auffälligkeiten für alle Tankungen eines Fahrzeugs neu berechnen.
-- Verbrauch: Menge seit der vorigen Volltankung (einschließlich dieser) geteilt durch die gefahrenen Kilometer.
CREATE OR REPLACE FUNCTION vehicle_fuel_recalc(p_vehicle int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v record;
  prev_full int;
  acc_l numeric := 0;
  acc_a numeric := 0;
  last_km int;
  cons numeric;
  cpk numeric;
  med numeric;
  cnt int;
  lo numeric;
  hi numeric;
  ppl numeric;
  fuel text;
  w text[];
  neww text;
  valid date;
BEGIN
  SELECT id, name, type, fuel_type, company_id INTO v FROM vehicles WHERE id = p_vehicle;
  IF v.id IS NULL THEN RETURN; END IF;

  FOR r IN SELECT id, day, km, liters, amount, full_tank, consumption, cost_per_km FROM vehicle_fuelings WHERE vehicle_id = p_vehicle AND active ORDER BY day, id LOOP
    acc_l := acc_l + r.liters;
    acc_a := acc_a + r.amount;
    cons := NULL;
    cpk := NULL;
    IF r.full_tank AND r.km IS NOT NULL THEN
      IF prev_full IS NOT NULL AND r.km > prev_full THEN
        cons := round(acc_l / (r.km - prev_full) * 100, 2);
        cpk := round(acc_a / (r.km - prev_full), 3);
      END IF;
      prev_full := r.km;
      acc_l := 0;
      acc_a := 0;
    END IF;
    IF cons IS DISTINCT FROM r.consumption OR cpk IS DISTINCT FROM r.cost_per_km THEN
      UPDATE vehicle_fuelings SET consumption = cons, cost_per_km = cpk WHERE id = r.id;
    END IF;
  END LOOP;
  UPDATE vehicle_fuelings SET consumption = NULL, cost_per_km = NULL WHERE vehicle_id = p_vehicle AND NOT active AND (consumption IS NOT NULL OR cost_per_km IS NOT NULL);

  last_km := NULL;
  FOR r IN SELECT f.*, c.valid_until AS card_valid FROM vehicle_fuelings f LEFT JOIN vehicle_cards c ON c.id = f.card_id WHERE f.vehicle_id = p_vehicle AND f.active ORDER BY f.day, f.id LOOP
    w := '{}';
    fuel := coalesce(r.fuel, v.fuel_type, 'diesel');
    IF r.km IS NOT NULL THEN
      IF last_km IS NOT NULL AND r.km <= last_km THEN
        w := w || ('Kilometerstand nicht höher als bei der Tankung davor (' || last_km || ' km)');
      END IF;
      last_km := r.km;
    END IF;
    lo := NULL; hi := NULL;
    IF fuel = 'electric' THEN
      IF v.type IN ('car', 'van') THEN lo := 8; hi := 45; ELSIF v.type = 'truck' THEN lo := 60; hi := 200; END IF;
      ppl := r.amount / r.liters;
      IF r.amount > 0 AND (ppl < 0.05 OR ppl > 1.5) THEN w := w || ('Preis je kWh (' || replace(to_char(ppl, 'FM990.00'), '.', ',') || ' €) unplausibel'); END IF;
    ELSE
      IF v.type IN ('car', 'van') THEN lo := 3; hi := 25; ELSIF v.type = 'truck' THEN lo := 12; hi := 60; END IF;
      ppl := r.amount / r.liters;
      IF r.amount > 0 AND (ppl < 0.8 OR ppl > 3.5) THEN w := w || ('Preis je Liter (' || replace(to_char(ppl, 'FM990.00'), '.', ',') || ' €) unplausibel'); END IF;
    END IF;
    IF r.consumption IS NOT NULL THEN
      IF lo IS NOT NULL AND (r.consumption < lo OR r.consumption > hi) THEN
        w := w || ('Verbrauch ' || replace(to_char(r.consumption, 'FM990.0'), '.', ',') || ' je 100 km ist unplausibel');
      ELSE
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY consumption), count(*) INTO med, cnt
          FROM vehicle_fuelings WHERE vehicle_id = p_vehicle AND active AND consumption IS NOT NULL AND id <> r.id;
        IF cnt >= 3 AND med > 0 AND abs(r.consumption - med) / med > 0.4 THEN
          w := w || ('Verbrauch ' || replace(to_char(r.consumption, 'FM990.0'), '.', ',') || ' weicht um ' || round(abs(r.consumption - med) / med * 100) || ' % vom üblichen ab');
        END IF;
      END IF;
    END IF;
    IF (v.type IN ('car', 'van') AND r.liters > 120) OR (v.type = 'truck' AND r.liters > 700) THEN
      w := w || ('Menge ' || replace(to_char(r.liters, 'FM990.0'), '.', ',') || ' ungewöhnlich hoch');
    END IF;
    IF r.card_valid IS NOT NULL AND r.card_valid < r.day THEN
      w := w || 'Karte war am Tankdatum abgelaufen'::text;
    END IF;
    neww := left(nullif(array_to_string(w, '; '), ''), 200);
    IF neww IS DISTINCT FROM r.warning THEN
      UPDATE vehicle_fuelings SET warning = neww WHERE id = r.id;
      IF neww IS NOT NULL AND current_setting('kraken.quiet', true) IS DISTINCT FROM 'on' THEN
        PERFORM kraken_notify(vehicle_managers(v.company_id), 'Auffällige Tankung: ' || v.name,
          to_char(r.day, 'DD.MM.YYYY') || ' – ' || neww, '/m/vehicle_fueling/' || r.id, 'vehicle', 'vehicle_fueling', r.id);
      END IF;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vehicle_fueling_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM vehicle_fuel_recalc(OLD.vehicle_id);
    RETURN NULL;
  END IF;
  IF NEW.km IS NOT NULL AND NEW.active THEN
    INSERT INTO vehicle_odometer (vehicle_id, day, km, source, employee_id, fueling_id, company_id)
    VALUES (NEW.vehicle_id, NEW.day, NEW.km, 'fuel', NEW.employee_id, NEW.id, NEW.company_id)
    ON CONFLICT (fueling_id) DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, day = EXCLUDED.day, km = EXCLUDED.km, active = true;
  ELSE
    DELETE FROM vehicle_odometer WHERE fueling_id = NEW.id;
  END IF;
  PERFORM vehicle_fuel_recalc(NEW.vehicle_id);
  IF TG_OP = 'UPDATE' AND OLD.vehicle_id <> NEW.vehicle_id THEN PERFORM vehicle_fuel_recalc(OLD.vehicle_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_fueling_after AFTER INSERT OR UPDATE OR DELETE ON vehicle_fuelings FOR EACH ROW EXECUTE FUNCTION vehicle_fueling_after();
--> statement-breakpoint

-- ───────────── Import von Kartenabrechnungen ─────────────
-- p_rows: [{ line, day, cardNumber, plate, liters, amount, km, fuel, station, ref }]; Zuordnung über Kartennummer, sonst Kennzeichen.
CREATE OR REPLACE FUNCTION vehicle_fuel_import(p_rows jsonb, p_user int, p_dry boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql AS $$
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
      IF nullif(trim(x ->> 'cardNumber'), '') IS NOT NULL THEN
        SELECT id, vehicle_id INTO v_card_id, v_vehicle FROM vehicle_cards
          WHERE active AND regexp_replace(number, '\s', '', 'g') = regexp_replace(x ->> 'cardNumber', '\s', '', 'g') LIMIT 1;
      END IF;
      IF v_vehicle IS NULL AND v_plate <> '' THEN
        SELECT id INTO v_vehicle FROM vehicles WHERE active AND upper(regexp_replace(coalesce(license_plate, ''), '[^A-Za-z0-9ÄÖÜäöü]', '', 'g')) = v_plate LIMIT 1;
      END IF;
      IF v_vehicle IS NULL THEN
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
        VALUES (v_vehicle, v_card_id, v_day, nullif(x ->> 'fuel', ''), v_liters, v_amount, v_km, coalesce((x ->> 'fullTank')::boolean, true),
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
      PERFORM kraken_notify(vehicle_managers(NULL), 'Tankkarten-Abrechnung importiert',
        n_new || ' neu, ' || n_merged || ' ergänzt, ' || n_dup || ' doppelt, ' || n_none || ' ohne Fahrzeug, ' || n_bad || ' ungültig' ||
        CASE WHEN n_warn > 0 THEN ' – ' || n_warn || ' auffällig' ELSE '' END,
        '/m/vehicle_fueling', 'vehicle', 'vehicle_fueling', NULL);
    END IF;
  END IF;
  v_stat := jsonb_build_object('imported', n_new, 'merged', n_merged, 'duplicates', n_dup, 'unmatched', n_none, 'invalid', n_bad, 'warnings', n_warn, 'rows', res);
  RETURN v_stat;
END $$;
--> statement-breakpoint

-- ───────────── Erinnerungen ─────────────
CREATE OR REPLACE FUNCTION fleet_remind(p_vehicle int DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
  v_users int[];
  v_body text;
BEGIN
  IF p_vehicle IS NULL THEN
    UPDATE vehicle_service_plans p SET state = vehicle_plan_state(p.next_km, p.next_day, v.odometer, p.warn_km, p.warn_days)
      FROM vehicles v WHERE v.id = p.vehicle_id AND p.active
        AND p.state IS DISTINCT FROM vehicle_plan_state(p.next_km, p.next_day, v.odometer, p.warn_km, p.warn_days);
  END IF;

  -- Wartung fällig (nach Kilometern oder Datum)
  FOR r IN SELECT p.id, p.name, p.state, p.next_km, p.next_day, v.name AS vname, v.odometer, v.company_id, emp.user_id AS driver_user
           FROM vehicle_service_plans p JOIN vehicles v ON v.id = p.vehicle_id LEFT JOIN employees emp ON emp.id = v.driver_id
           WHERE p.active AND v.active AND p.state IN ('due', 'overdue') AND (p_vehicle IS NULL OR p.vehicle_id = p_vehicle)
             AND NOT EXISTS (SELECT 1 FROM vehicle_reminders x WHERE x.kind = CASE p.state WHEN 'overdue' THEN 'planov' ELSE 'plan' END AND x.target_id = p.id AND x.sent_on > v_today - 7) LOOP
    v_body := '';
    IF r.next_km IS NOT NULL THEN v_body := 'bei ' || r.next_km || ' km' || CASE WHEN r.odometer IS NOT NULL THEN ' (jetzt ' || r.odometer || ' km)' ELSE '' END; END IF;
    IF r.next_day IS NOT NULL THEN v_body := v_body || CASE WHEN v_body = '' THEN '' ELSE ', ' END || 'bis ' || to_char(r.next_day, 'DD.MM.YYYY'); END IF;
    v_users := ARRAY(SELECT DISTINCT unnest(vehicle_managers(r.company_id) || CASE WHEN r.driver_user IS NOT NULL THEN ARRAY[r.driver_user] ELSE '{}'::int[] END));
    PERFORM kraken_notify(v_users, CASE r.state WHEN 'overdue' THEN 'Überfällig: ' ELSE 'Bald fällig: ' END || r.name || ' – ' || r.vname, v_body,
      '/m/vehicle_service_plan/' || r.id, 'vehicle', 'vehicle_service_plan', r.id);
    INSERT INTO vehicle_reminders (kind, target_id, sent_on) VALUES (CASE r.state WHEN 'overdue' THEN 'planov' ELSE 'plan' END, r.id, v_today)
      ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  IF p_vehicle IS NOT NULL THEN RETURN n; END IF;

  -- Karten, die ablaufen
  FOR r IN SELECT c.id, c.provider, c.number, c.valid_until, v.name AS vname, v.company_id, emp.user_id AS driver_user
           FROM vehicle_cards c JOIN vehicles v ON v.id = c.vehicle_id LEFT JOIN employees emp ON emp.id = v.driver_id
           WHERE c.active AND v.active AND c.valid_until IS NOT NULL AND c.valid_until <= v_today + 30 AND c.valid_until >= v_today - 30
             AND NOT EXISTS (SELECT 1 FROM vehicle_reminders x WHERE x.kind = 'card' AND x.target_id = c.id AND x.sent_on > v_today - 14) LOOP
    v_users := ARRAY(SELECT DISTINCT unnest(vehicle_managers(r.company_id) || CASE WHEN r.driver_user IS NOT NULL THEN ARRAY[r.driver_user] ELSE '{}'::int[] END));
    PERFORM kraken_notify(v_users, CASE WHEN r.valid_until < v_today THEN 'Karte abgelaufen: ' ELSE 'Karte läuft ab: ' END || r.provider || ' – ' || r.vname,
      'Karte ' || r.number || ' gültig bis ' || to_char(r.valid_until, 'DD.MM.YYYY'), '/m/vehicle_card/' || r.id, 'vehicle', 'vehicle_card', r.id);
    INSERT INTO vehicle_reminders (kind, target_id, sent_on) VALUES ('card', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  -- Verträge: rechtzeitig vor Ende bzw. vor Ablauf der Kündigungsfrist
  FOR r IN SELECT c.id, c.name, c.end_date, c.notice_days, c.auto_renew, v.name AS vname, v.company_id, t.name AS tname
           FROM vehicle_contracts c JOIN vehicles v ON v.id = c.vehicle_id JOIN vehicle_contract_types t ON t.id = c.type_id
           WHERE c.active AND v.active AND c.end_date IS NOT NULL AND c.end_date >= v_today
             AND v_today >= c.end_date - coalesce(c.notice_days, 0) - 30
             AND NOT EXISTS (SELECT 1 FROM vehicle_reminders x WHERE x.kind = 'contract' AND x.target_id = c.id AND x.sent_on > v_today - 14) LOOP
    v_body := 'Ende am ' || to_char(r.end_date, 'DD.MM.YYYY');
    IF r.notice_days IS NOT NULL THEN
      v_body := v_body || ', kündigen bis ' || to_char(r.end_date - r.notice_days, 'DD.MM.YYYY');
      IF r.auto_renew THEN v_body := v_body || ' (sonst Verlängerung)'; END IF;
    END IF;
    PERFORM kraken_notify(vehicle_managers(r.company_id), r.tname || ' läuft aus: ' || r.name || ' – ' || r.vname, v_body, '/m/vehicle_contract/' || r.id, 'vehicle', 'vehicle_contract', r.id);
    INSERT INTO vehicle_reminders (kind, target_id, sent_on) VALUES ('contract', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  -- Kilometerstand lange nicht gemeldet
  FOR r IN SELECT v.id, v.name, v.odometer_day, emp.user_id AS driver_user
           FROM vehicles v JOIN employees emp ON emp.id = v.driver_id
           WHERE v.active AND v.type IN ('car', 'van', 'truck') AND emp.user_id IS NOT NULL AND v.odometer_day IS NOT NULL AND v.odometer_day <= v_today - 30
             AND NOT EXISTS (SELECT 1 FROM vehicle_reminders x WHERE x.kind = 'km' AND x.target_id = v.id AND x.sent_on > v_today - 30) LOOP
    PERFORM kraken_notify(ARRAY[r.driver_user], 'Bitte Kilometerstand melden: ' || r.name,
      'Der letzte Stand ist vom ' || to_char(r.odometer_day, 'DD.MM.YYYY'), '/fuhrpark', 'vehicle', 'vehicle', r.id);
    INSERT INTO vehicle_reminders (kind, target_id, sent_on) VALUES ('km', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

-- ───────────── Ereignisse für Node-RED ─────────────
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vehicle_fuelings FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vehicle_fueling');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vehicle_odometer FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vehicle_odometer');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vehicle_contracts FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vehicle_contract');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vehicle_service_plans FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vehicle_service_plan');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON vehicle_cards FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('vehicle_card');
--> statement-breakpoint

-- ───────────── Rechte ─────────────
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['fleet.self']) ORDER BY 1)
  WHERE 'expense.self' = ANY (permissions) OR 'vehicle.read' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'vehicle_card.read', 'vehicle_card.create', 'vehicle_card.write', 'vehicle_card.delete',
    'vehicle_fueling.read', 'vehicle_fueling.create', 'vehicle_fueling.write', 'vehicle_fueling.delete',
    'vehicle_odometer.read', 'vehicle_odometer.create', 'vehicle_odometer.write', 'vehicle_odometer.delete',
    'vehicle_service_plan.read', 'vehicle_service_plan.create', 'vehicle_service_plan.write', 'vehicle_service_plan.delete',
    'vehicle_contract.read', 'vehicle_contract.create', 'vehicle_contract.write', 'vehicle_contract.delete',
    'vehicle_contract_type.read', 'vehicle_contract_type.create', 'vehicle_contract_type.write', 'vehicle_contract_type.delete']) ORDER BY 1)
  WHERE 'vehicle.write' = ANY (permissions);
