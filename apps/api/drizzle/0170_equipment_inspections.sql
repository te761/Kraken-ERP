/* Prüfpflichtige Arbeitsmittel (Arbeitssicherheit): elektrische Geräte nach DGUV Vorschrift 3, Leitern, Anschlagmittel,
   PSA gegen Absturz, Feuerlöscher …
   - equipment_kinds   Geräteart mit Prüfverfahren, Prüffrist (Monate), kürzerer Frist auf Baustellen, Grundlage und Prüfer;
                       die Datenbank führt die Fehlerquote der letzten 12 Monate (Grundlage für längere Fristen)
   - equipment         Arbeitsmittel mit Inventarnummer, bei wem es ist (Mitarbeiter, Fahrzeug, Projekt, Lagerort),
                       Schutzklasse und Leitungslänge (Grenzwerte), letzter Prüfung, nächster Fälligkeit und Zustand
   - equipment_tests   Prüfprotokoll: Datum, Art, Prüfer, Prüfgerät, Sicht- und Funktionsprüfung, Messwerte, Ergebnis
   Regeln in der Datenbank: Fälligkeit aus Prüfung und Frist; überfällige, nicht bestandene und defekt gemeldete
   Arbeitsmittel sind gesperrt und dürfen nicht ausgegeben werden; Messwerte außerhalb der Grenzwerte (DIN EN 50699)
   nur mit Begründung als „bestanden“; Erinnerungen an Prüfverantwortliche (wöchentlich) und an die, die es haben. */

CREATE TABLE equipment_kinds (
  id serial PRIMARY KEY,
  name varchar(150) NOT NULL,
  method varchar(12) NOT NULL DEFAULT 'visual',
  interval_months integer NOT NULL,
  site_interval_months integer,
  basis varchar(300),
  tester varchar(200),
  user_check varchar(300),
  sequence integer NOT NULL DEFAULT 10,
  tests_12m integer NOT NULL DEFAULT 0,
  failed_12m integer NOT NULL DEFAULT 0,
  error_rate numeric(5,1),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT equipment_kinds_method_ck CHECK (method IN ('electrical', 'rcd', 'visual')),
  CONSTRAINT equipment_kinds_interval_ck CHECK (interval_months BETWEEN 1 AND 120 AND (site_interval_months IS NULL OR site_interval_months BETWEEN 1 AND interval_months))
);
--> statement-breakpoint

CREATE TABLE equipment (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL,
  name varchar(200) NOT NULL,
  display_name varchar(240),
  kind_id integer NOT NULL REFERENCES equipment_kinds(id),
  manufacturer varchar(100),
  model varchar(100),
  serial_number varchar(100),
  protection_class varchar(3),
  cable_length_m numeric(6,1),
  heating boolean NOT NULL DEFAULT false,
  power_kw numeric(7,2),
  purchased_on date,
  in_service_on date,
  first_due date,
  use_area varchar(10) NOT NULL DEFAULT 'site',
  interval_months integer,
  interval_effective integer,
  employee_id integer REFERENCES employees(id),
  vehicle_id integer REFERENCES vehicles(id),
  project_id integer REFERENCES projects(id),
  location varchar(200),
  last_test_on date,
  last_result varchar(10),
  next_due date,
  state varchar(10) NOT NULL DEFAULT 'unknown',
  blocked boolean NOT NULL DEFAULT false,
  defect_reported_at timestamptz,
  defect_reported_by integer REFERENCES users(id),
  defect_note text,
  retired_on date,
  retired_reason varchar(300),
  notified_state varchar(10),
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT equipment_class_ck CHECK (protection_class IS NULL OR protection_class IN ('I', 'II', 'III')),
  CONSTRAINT equipment_area_ck CHECK (use_area IN ('site', 'workshop', 'office')),
  CONSTRAINT equipment_interval_ck CHECK (interval_months IS NULL OR interval_months BETWEEN 1 AND 120),
  CONSTRAINT equipment_values_ck CHECK ((cable_length_m IS NULL OR cable_length_m >= 0) AND (power_kw IS NULL OR power_kw >= 0)),
  CONSTRAINT equipment_state_ck CHECK (state IN ('ok', 'due', 'overdue', 'failed', 'defect', 'unknown', 'retired')),
  CONSTRAINT equipment_result_ck CHECK (last_result IS NULL OR last_result IN ('passed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX equipment_number_idx ON equipment (company_id, number);
--> statement-breakpoint
CREATE INDEX equipment_employee_idx ON equipment (employee_id);
--> statement-breakpoint
CREATE INDEX equipment_vehicle_idx ON equipment (vehicle_id);
--> statement-breakpoint
CREATE INDEX equipment_project_idx ON equipment (project_id);
--> statement-breakpoint
CREATE INDEX equipment_due_idx ON equipment (next_due) WHERE active;
--> statement-breakpoint

CREATE TABLE equipment_tests (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  equipment_id integer NOT NULL REFERENCES equipment(id),
  tested_on date NOT NULL,
  test_type varchar(10) NOT NULL DEFAULT 'repeat',
  method varchar(12),
  tester_name varchar(150) NOT NULL,
  tester_user_id integer REFERENCES users(id),
  tester_partner_id integer REFERENCES partners(id),
  instrument varchar(150),
  visual_ok boolean,
  function_ok boolean,
  pe_resistance numeric(8,3),
  insulation numeric(9,2),
  pe_current numeric(8,3),
  touch_current numeric(8,3),
  rcd_trip_ms numeric(7,1),
  rcd_trip_ma numeric(7,1),
  limits_ok boolean,
  limit_notes text,
  result varchar(10) NOT NULL,
  defects text,
  next_due date,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT equipment_tests_type_ck CHECK (test_type IN ('initial', 'repeat', 'repair')),
  CONSTRAINT equipment_tests_result_ck CHECK (result IN ('passed', 'failed')),
  CONSTRAINT equipment_tests_values_ck CHECK (
    (pe_resistance IS NULL OR pe_resistance >= 0) AND (insulation IS NULL OR insulation >= 0) AND (pe_current IS NULL OR pe_current >= 0)
    AND (touch_current IS NULL OR touch_current >= 0) AND (rcd_trip_ms IS NULL OR rcd_trip_ms >= 0) AND (rcd_trip_ma IS NULL OR rcd_trip_ma >= 0))
);
--> statement-breakpoint
CREATE INDEX equipment_tests_equipment_idx ON equipment_tests (equipment_id, tested_on DESC);
--> statement-breakpoint
CREATE INDEX equipment_tests_partner_idx ON equipment_tests (tester_partner_id);
--> statement-breakpoint

-- letzte Sammel-Erinnerung je Unternehmen an die Prüfverantwortlichen
CREATE TABLE equipment_reminders (
  company_id integer PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  sent_on date NOT NULL,
  overdue integer NOT NULL DEFAULT 0
);
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES
  ('equipment', 'Arbeitsmittel (Inventarnummer)', 'BM-', 5, 1),
  ('equipment_test', 'Prüfprotokoll', 'PP-', 5, 1)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

-- Vorgaben (Richtwerte – die Fristen legt das Unternehmen in der Gefährdungsbeurteilung fest und kann sie hier ändern)
INSERT INTO equipment_kinds (name, method, interval_months, site_interval_months, basis, tester, user_check, sequence) VALUES
  ('Ortsveränderliches elektrisches Gerät', 'electrical', 6, 3,
   'DGUV Vorschrift 3 § 5 (Richtwert 6 Monate, auf Baustellen 3 Monate); Prüfung nach DIN EN 50699 (VDE 0702)',
   'Elektrofachkraft oder elektrotechnisch unterwiesene Person mit geeignetem Prüfgerät', 'Vor jeder Benutzung auf sichtbare Schäden prüfen', 10),
  ('Verlängerungs- und Geräteanschlussleitung, Kabeltrommel, Mehrfachsteckdose', 'electrical', 6, 3,
   'DGUV Vorschrift 3 § 5 (Richtwert 6 Monate, auf Baustellen 3 Monate); Prüfung nach DIN EN 50699 (VDE 0702)',
   'Elektrofachkraft oder elektrotechnisch unterwiesene Person mit geeignetem Prüfgerät', 'Vor jeder Benutzung auf sichtbare Schäden prüfen', 20),
  ('Fehlerstrom-Schutzeinrichtung (RCD) in nichtstationärer Anlage, z. B. Baustromverteiler', 'rcd', 1, NULL,
   'DGUV Vorschrift 3: Wirksamkeit mindestens monatlich', 'Elektrofachkraft oder elektrotechnisch unterwiesene Person mit geeignetem Prüfgerät',
   'Arbeitstäglich Prüftaste betätigen', 30),
  ('Leiter, Tritt', 'visual', 12, NULL, 'BetrSichV § 14; DGUV Information 208-016', 'Zur Prüfung befähigte Person', 'Vor jeder Benutzung auf Schäden prüfen', 40),
  ('Anschlagmittel (Hebebänder, Rundschlingen, Ketten, Seile)', 'visual', 12, NULL, 'BetrSichV § 14', 'Zur Prüfung befähigte Person', 'Vor jeder Benutzung auf Schäden prüfen', 50),
  ('Persönliche Schutzausrüstung gegen Absturz', 'visual', 12, NULL, 'DGUV Regel 112-198 (mindestens alle 12 Monate)', 'Sachkundige Person',
   'Vor jeder Benutzung Sichtprüfung durch den Benutzer', 60),
  ('Feuerlöscher', 'visual', 24, NULL, 'ASR A2.2 (mindestens alle 2 Jahre)', 'Sachkundiger nach DIN 14406-4', NULL, 70);
--> statement-breakpoint

/* ───────────── Fristen, Grenzwerte und Zustand ───────────── */

-- Prüffrist in Monaten: eigene Frist am Arbeitsmittel, sonst die der Geräteart (auf Baustellen die kürzere, falls angegeben)
CREATE OR REPLACE FUNCTION equipment_interval(p_kind int, p_months int, p_area text) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT coalesce(p_months, CASE WHEN p_area = 'site' THEN coalesce(k.site_interval_months, k.interval_months) ELSE k.interval_months END)
  FROM equipment_kinds k WHERE k.id = p_kind
$$;
--> statement-breakpoint

-- Zustand: ausgesondert, defekt gemeldet, nicht bestanden, unbekannt (nie geprüft, kein Inbetriebnahmedatum),
-- überfällig, bald fällig (7 Tage bei Fristen bis 3 Monate, sonst 30 Tage), in Ordnung
CREATE OR REPLACE FUNCTION equipment_state(p_active boolean, p_defect timestamptz, p_result text, p_due date, p_months int, p_today date)
RETURNS varchar LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN NOT p_active THEN 'retired'
    WHEN p_defect IS NOT NULL THEN 'defect'
    WHEN p_result = 'failed' THEN 'failed'
    WHEN p_due IS NULL THEN 'unknown'
    WHEN p_due < p_today THEN 'overdue'
    WHEN p_due <= p_today + CASE WHEN coalesce(p_months, 12) <= 3 THEN 7 ELSE 30 END THEN 'due'
    ELSE 'ok' END
$$;
--> statement-breakpoint

-- Grenzwerte der Wiederholungsprüfung (DIN EN 50699 / VDE 0702):
--   Schutzleiterwiderstand (Schutzklasse I) 0,3 Ω bis 5 m Leitung, je weitere 7,5 m + 0,1 Ω, höchstens 1 Ω
--   Isolationswiderstand Schutzklasse I 1 MΩ (mit Heizelementen 0,3 MΩ), Schutzklasse II 2 MΩ
--   Schutzleiterstrom (Schutzklasse I) 3,5 mA, Geräte mit Heizelementen über 3,5 kW 1 mA je kW, höchstens 10 mA
--   Berührungsstrom 0,5 mA
CREATE OR REPLACE FUNCTION equipment_limits(p_class text, p_len numeric, p_heating boolean, p_kw numeric) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'peResistanceMax', CASE WHEN p_class = 'I' THEN least(1.0, 0.3 + 0.1 * greatest(0, ceil((coalesce(p_len, 0) - 5) / 7.5))) END,
    'insulationMin', CASE p_class WHEN 'I' THEN CASE WHEN p_heating THEN 0.3 ELSE 1.0 END WHEN 'II' THEN 2.0 END,
    'peCurrentMax', CASE WHEN p_class = 'I' THEN CASE WHEN p_heating AND coalesce(p_kw, 0) > 3.5 THEN least(10.0, p_kw) ELSE 3.5 END END,
    'touchCurrentMax', CASE WHEN p_class IN ('I', 'II') THEN 0.5 END))
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_de_dec(x numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT replace(trim_scale(x)::text, '.', ',')
$$;
--> statement-breakpoint

-- Messwerte außerhalb der Grenzwerte als Text (NULL = alles im Rahmen oder nichts gemessen)
CREATE OR REPLACE FUNCTION equipment_limit_notes(p_limits jsonb, p_pe numeric, p_iso numeric, p_ipe numeric, p_ib numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(concat_ws('; ',
    CASE WHEN p_pe > (p_limits ->> 'peResistanceMax')::numeric THEN 'Schutzleiterwiderstand ' || kraken_de_dec(p_pe) || ' Ω > ' || kraken_de_dec((p_limits ->> 'peResistanceMax')::numeric) || ' Ω' END,
    CASE WHEN p_iso < (p_limits ->> 'insulationMin')::numeric THEN 'Isolationswiderstand ' || kraken_de_dec(p_iso) || ' MΩ < ' || kraken_de_dec((p_limits ->> 'insulationMin')::numeric) || ' MΩ' END,
    CASE WHEN p_ipe > (p_limits ->> 'peCurrentMax')::numeric THEN 'Schutzleiterstrom ' || kraken_de_dec(p_ipe) || ' mA > ' || kraken_de_dec((p_limits ->> 'peCurrentMax')::numeric) || ' mA' END,
    CASE WHEN p_ib > (p_limits ->> 'touchCurrentMax')::numeric THEN 'Berührungsstrom ' || kraken_de_dec(p_ib) || ' mA > ' || kraken_de_dec((p_limits ->> 'touchCurrentMax')::numeric) || ' mA' END), '')
$$;
--> statement-breakpoint

-- Arbeitsmittel: Frist, Fälligkeit ohne Prüfung (ab Inbetriebnahme), Zustand, Sperre; gesperrte nicht ausgeben
CREATE OR REPLACE FUNCTION equipment_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_months int;
  v_field text;
BEGIN
  NEW.number := btrim(NEW.number);
  NEW.display_name := NEW.number || ' ' || NEW.name;
  v_months := equipment_interval(NEW.kind_id, NEW.interval_months, NEW.use_area);
  NEW.interval_effective := v_months;
  IF NEW.last_test_on IS NULL THEN
    -- noch keine Prüfung erfasst: übernommene Fälligkeit (z. B. aus der bisherigen Liste), sonst ab Inbetriebnahme
    NEW.next_due := coalesce(NEW.first_due, (NEW.in_service_on + make_interval(months => v_months))::date);
  ELSIF TG_OP = 'UPDATE' AND NEW.last_result = 'passed' AND NEW.last_test_on IS NOT DISTINCT FROM OLD.last_test_on
        AND (NEW.kind_id, NEW.interval_months, NEW.use_area) IS DISTINCT FROM (OLD.kind_id, OLD.interval_months, OLD.use_area) THEN
    -- andere Frist: Fälligkeit ab der letzten Prüfung neu
    NEW.next_due := (NEW.last_test_on + make_interval(months => v_months))::date;
  END IF;
  IF NEW.active THEN
    NEW.retired_on := NULL;
  ELSE
    NEW.retired_on := coalesce(NEW.retired_on, kraken_local_day(now()));
    NEW.employee_id := NULL;
    NEW.vehicle_id := NULL;
    NEW.project_id := NULL;
  END IF;
  IF NEW.defect_reported_at IS NULL THEN
    NEW.defect_reported_by := NULL;
    NEW.defect_note := NULL;
  END IF;
  NEW.state := equipment_state(NEW.active, NEW.defect_reported_at, NEW.last_result, NEW.next_due, v_months, kraken_local_day(now()));
  NEW.blocked := NEW.state IN ('overdue', 'failed', 'defect');
  IF NEW.state NOT IN ('due', 'overdue') THEN NEW.notified_state := NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.blocked THEN
    v_field := CASE
      WHEN NEW.employee_id IS NOT NULL AND NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN 'employeeId'
      WHEN NEW.vehicle_id IS NOT NULL AND NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id THEN 'vehicleId'
      WHEN NEW.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id THEN 'projectId' END;
    IF v_field IS NOT NULL THEN
      RAISE EXCEPTION '% ist gesperrt (%) und darf nicht ausgegeben werden – erst prüfen lassen', NEW.number,
        CASE NEW.state WHEN 'overdue' THEN 'Prüfung überfällig seit ' || to_char(NEW.next_due, 'DD.MM.YYYY') WHEN 'failed' THEN 'Prüfung nicht bestanden' ELSE 'defekt gemeldet' END
        USING ERRCODE = 'KR409', HINT = v_field;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER equipment_logic BEFORE INSERT OR UPDATE ON equipment FOR EACH ROW EXECUTE FUNCTION equipment_logic();
--> statement-breakpoint

-- Defekt gemeldet: sofort an die Prüfverantwortlichen
CREATE OR REPLACE FUNCTION equipment_defect_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_users int[];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.defect_reported_at IS NOT DISTINCT FROM NEW.defect_reported_at THEN RETURN NULL; END IF;
  v_users := ARRAY(SELECT DISTINCT unnest(kraken_users_with('equipment_test.create', NEW.company_id) || kraken_users_with('equipment.write', NEW.company_id)));
  v_users := array_remove(v_users, NEW.defect_reported_by);
  PERFORM kraken_notify(v_users, 'Defekt gemeldet: ' || NEW.name || ' (' || NEW.number || ')',
    coalesce(NEW.defect_note, '') || CASE WHEN NEW.defect_reported_by IS NOT NULL THEN E'\n– ' || (SELECT name FROM users WHERE id = NEW.defect_reported_by) ELSE '' END,
    '/m/equipment/' || NEW.id, 'safety', 'equipment', NEW.id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER equipment_defect_notify AFTER INSERT OR UPDATE OF defect_reported_at ON equipment FOR EACH ROW
  WHEN (NEW.defect_reported_at IS NOT NULL) EXECUTE FUNCTION equipment_defect_notify();
--> statement-breakpoint

-- Prüfung: Unternehmen und Verfahren vom Arbeitsmittel, Pflichtangaben, Grenzwerte, nächste Fälligkeit
CREATE OR REPLACE FUNCTION equipment_test_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e record;
  v_limits jsonb;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.equipment_id IS DISTINCT FROM OLD.equipment_id THEN
    RAISE EXCEPTION 'Eine Prüfung gehört fest zu ihrem Arbeitsmittel' USING ERRCODE = 'KR400', HINT = 'equipmentId';
  END IF;
  SELECT x.*, k.method AS kind_method, equipment_interval(x.kind_id, x.interval_months, x.use_area) AS months
    INTO e FROM equipment x JOIN equipment_kinds k ON k.id = x.kind_id WHERE x.id = NEW.equipment_id;
  NEW.company_id := e.company_id;
  NEW.method := e.kind_method;
  IF NEW.tested_on > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Prüfdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'testedOn';
  END IF;
  IF nullif(btrim(NEW.tester_name), '') IS NULL THEN
    RAISE EXCEPTION 'Bitte den Namen des Prüfers eintragen' USING ERRCODE = 'KR400', HINT = 'testerName';
  END IF;
  IF NEW.result = 'failed' AND nullif(btrim(NEW.defects), '') IS NULL THEN
    RAISE EXCEPTION 'Bitte die festgestellten Mängel eintragen' USING ERRCODE = 'KR400', HINT = 'defects';
  END IF;
  IF NEW.result = 'passed' AND (NEW.visual_ok IS FALSE OR NEW.function_ok IS FALSE) THEN
    RAISE EXCEPTION 'Sicht- oder Funktionsprüfung nicht bestanden – bitte „nicht bestanden“ wählen' USING ERRCODE = 'KR400', HINT = 'result';
  END IF;
  -- Grenzwerte nur bei elektrischer Prüfung
  IF e.kind_method = 'electrical' THEN
    v_limits := equipment_limits(e.protection_class, e.cable_length_m, e.heating, e.power_kw);
    NEW.limit_notes := equipment_limit_notes(v_limits, NEW.pe_resistance, NEW.insulation, NEW.pe_current, NEW.touch_current);
    NEW.limits_ok := CASE WHEN num_nonnulls(NEW.pe_resistance, NEW.insulation, NEW.pe_current, NEW.touch_current) = 0 THEN NULL ELSE NEW.limit_notes IS NULL END;
    IF NEW.result = 'passed' AND NEW.limit_notes IS NOT NULL AND nullif(btrim(NEW.notes), '') IS NULL THEN
      RAISE EXCEPTION 'Messwert außerhalb des Grenzwerts (%): „nicht bestanden“ wählen oder in den Bemerkungen begründen', NEW.limit_notes
        USING ERRCODE = 'KR400', HINT = 'notes';
    END IF;
  ELSE
    NEW.limit_notes := NULL;
    NEW.limits_ok := NULL;
  END IF;
  IF NEW.result = 'passed' THEN
    IF NEW.next_due IS NULL OR (TG_OP = 'UPDATE' AND NEW.tested_on IS DISTINCT FROM OLD.tested_on AND NEW.next_due IS NOT DISTINCT FROM OLD.next_due) THEN
      NEW.next_due := (NEW.tested_on + make_interval(months => e.months))::date;
    END IF;
    IF NEW.next_due <= NEW.tested_on THEN
      RAISE EXCEPTION 'Die nächste Prüfung muss nach dem Prüfdatum liegen' USING ERRCODE = 'KR400', HINT = 'nextDue';
    END IF;
  ELSE
    NEW.next_due := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER equipment_test_logic BEFORE INSERT OR UPDATE ON equipment_tests FOR EACH ROW EXECUTE FUNCTION equipment_test_logic();
--> statement-breakpoint

-- Letzte (gültige) Prüfung an das Arbeitsmittel; eine bestandene Prüfung nach der Defektmeldung hebt die Meldung auf
CREATE OR REPLACE FUNCTION equipment_refresh(p_id int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t record;
BEGIN
  SELECT tested_on, result, next_due INTO t FROM equipment_tests WHERE equipment_id = p_id AND active ORDER BY tested_on DESC, id DESC LIMIT 1;
  -- ohne Prüfung rechnet equipment_logic die Fälligkeit wieder aus Übernahme bzw. Inbetriebnahme
  UPDATE equipment e SET
    last_test_on = t.tested_on,
    last_result = t.result,
    next_due = CASE WHEN t.result = 'passed' THEN t.next_due END,
    defect_reported_at = CASE WHEN t.result = 'passed' AND t.tested_on >= kraken_local_day(e.defect_reported_at) THEN NULL ELSE e.defect_reported_at END
  WHERE e.id = p_id;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION equipment_test_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM equipment_refresh(OLD.equipment_id); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR (NEW.tested_on, NEW.result, NEW.next_due, NEW.active) IS DISTINCT FROM (OLD.tested_on, OLD.result, OLD.next_due, OLD.active)) THEN
    PERFORM equipment_refresh(NEW.equipment_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER equipment_test_after AFTER INSERT OR UPDATE OR DELETE ON equipment_tests FOR EACH ROW EXECUTE FUNCTION equipment_test_after();
--> statement-breakpoint

-- Andere Frist an der Geräteart: Fälligkeiten der Arbeitsmittel ohne eigene Frist neu
CREATE OR REPLACE FUNCTION equipment_kind_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE equipment SET
    next_due = CASE WHEN last_test_on IS NOT NULL AND last_result = 'passed'
                    THEN (last_test_on + make_interval(months => equipment_interval(kind_id, interval_months, use_area)))::date ELSE next_due END
  WHERE kind_id = NEW.id AND interval_months IS NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER equipment_kind_changed AFTER UPDATE OF interval_months, site_interval_months ON equipment_kinds FOR EACH ROW
  WHEN ((OLD.interval_months, OLD.site_interval_months) IS DISTINCT FROM (NEW.interval_months, NEW.site_interval_months))
  EXECUTE FUNCTION equipment_kind_changed();
--> statement-breakpoint

/* ───────────── Erinnerungen (täglich ab 6 Uhr) ───────────── */

CREATE OR REPLACE FUNCTION equipment_remind() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
  v_users int[];
  v_last record;
BEGIN
  -- Zustand hängt vom Datum ab
  UPDATE equipment e SET state = equipment_state(e.active, e.defect_reported_at, e.last_result, e.next_due, e.interval_effective, v_today)
  WHERE e.active AND e.state IS DISTINCT FROM equipment_state(e.active, e.defect_reported_at, e.last_result, e.next_due, e.interval_effective, v_today);

  -- Fehlerquote der Wiederholungsprüfungen der letzten 12 Monate je Geräteart
  UPDATE equipment_kinds k SET tests_12m = c.total, failed_12m = c.failed,
    error_rate = CASE WHEN c.total > 0 THEN round(100.0 * c.failed / c.total, 1) END
  FROM (
    SELECT k2.id, count(t.id)::int AS total, count(t.id) FILTER (WHERE t.result = 'failed')::int AS failed
    FROM equipment_kinds k2
    LEFT JOIN equipment x ON x.kind_id = k2.id
    LEFT JOIN equipment_tests t ON t.equipment_id = x.id AND t.active AND t.test_type = 'repeat' AND t.tested_on > v_today - 365
    GROUP BY k2.id
  ) c
  WHERE c.id = k.id AND (k.tests_12m, k.failed_12m) IS DISTINCT FROM (c.total, c.failed);

  -- An die, die es haben (Mitarbeiter oder Fahrer des Fahrzeugs): einmal je Stufe (bald fällig, überfällig)
  FOR r IN SELECT e.id, e.number, e.name, e.state, e.next_due,
                  ARRAY(SELECT DISTINCT u FROM unnest(ARRAY[emp.user_id, drv.user_id]) u WHERE u IS NOT NULL) AS users
           FROM equipment e
           LEFT JOIN employees emp ON emp.id = e.employee_id
           LEFT JOIN vehicles v ON v.id = e.vehicle_id
           LEFT JOIN employees drv ON drv.id = v.driver_id
           WHERE e.active AND e.state IN ('due', 'overdue') AND e.notified_state IS DISTINCT FROM e.state
             AND (emp.user_id IS NOT NULL OR drv.user_id IS NOT NULL) LOOP
    PERFORM kraken_notify(r.users,
      CASE r.state WHEN 'overdue' THEN 'Gesperrt: ' ELSE 'Prüfung fällig: ' END || r.name || ' (' || r.number || ')',
      CASE r.state WHEN 'overdue' THEN 'Prüfung überfällig seit ' || to_char(r.next_due, 'DD.MM.YYYY') || ' – nicht mehr benutzen und zur Prüfung abgeben'
                   ELSE 'Bitte bis ' || to_char(r.next_due, 'DD.MM.YYYY') || ' zur Prüfung abgeben' END,
      '/m/equipment/' || r.id, 'safety', 'equipment', r.id);
    UPDATE equipment SET notified_state = r.state WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- An die Prüfverantwortlichen: Übersicht je Unternehmen, wöchentlich oder sobald mehr überfällig sind
  FOR r IN SELECT e.company_id,
                  count(*) FILTER (WHERE e.state = 'overdue')::int AS overdue,
                  count(*) FILTER (WHERE e.state = 'due')::int AS due,
                  count(*) FILTER (WHERE e.state IN ('failed', 'defect'))::int AS blocked,
                  count(*) FILTER (WHERE e.state = 'unknown')::int AS unknown
           FROM equipment e WHERE e.active AND e.company_id IS NOT NULL
           GROUP BY e.company_id
           HAVING count(*) FILTER (WHERE e.state IN ('overdue', 'due', 'failed', 'defect', 'unknown')) > 0 LOOP
    SELECT * INTO v_last FROM equipment_reminders WHERE company_id = r.company_id;
    CONTINUE WHEN v_last.sent_on IS NOT NULL AND v_last.sent_on > v_today - 7 AND r.overdue <= v_last.overdue;
    v_users := kraken_users_with('equipment_test.create', r.company_id);
    IF cardinality(v_users) = 0 THEN v_users := kraken_users_with('equipment.write', r.company_id); END IF;
    PERFORM kraken_notify(v_users, 'Prüfungen der Arbeitsmittel: ' || r.overdue || ' überfällig, ' || r.due || ' bald fällig',
      concat_ws(', ', CASE WHEN r.blocked > 0 THEN r.blocked || ' defekt oder nicht bestanden' END,
                      CASE WHEN r.unknown > 0 THEN r.unknown || ' ohne Prüfdatum' END),
      '/pruefungen', 'safety', 'equipment', NULL);
    INSERT INTO equipment_reminders (company_id, sent_on, overdue) VALUES (r.company_id, v_today, r.overdue)
      ON CONFLICT (company_id) DO UPDATE SET sent_on = EXCLUDED.sent_on, overdue = EXCLUDED.overdue;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

-- ───────────── Ereignisse für Node-RED ─────────────
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON equipment FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('equipment');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON equipment_tests FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('equipment_test');
--> statement-breakpoint

-- ───────────── Rechte ─────────────
-- Arbeitssicherheit: alles; Lager: Arbeitsmittel pflegen und ausgeben; Disposition und Nur Lesen: alle sehen;
-- Monteure: die eigenen sehen und Defekte melden
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'equipment.read', 'equipment.create', 'equipment.write', 'equipment.delete',
    'equipment_test.read', 'equipment_test.create', 'equipment_test.write', 'equipment_test.delete',
    'equipment_kind.read', 'equipment_kind.create', 'equipment_kind.write', 'equipment_kind.delete']) ORDER BY 1)
  WHERE 'injury.create' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['equipment.read', 'equipment.create', 'equipment.write', 'equipment_test.read', 'equipment_kind.read']) ORDER BY 1)
  WHERE 'stock_move.create' = ANY (permissions) AND 'cable_piece.create' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['equipment.read', 'equipment.all', 'equipment_test.read', 'equipment_kind.read']) ORDER BY 1)
  WHERE 'assignment.create' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['equipment.read', 'equipment_test.read']) ORDER BY 1)
  WHERE 'work_report.create' = ANY (permissions) AND 'attendance.self' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['equipment.read', 'equipment.all', 'equipment_test.read', 'equipment_kind.read']) ORDER BY 1)
  WHERE name = 'Nur Lesen';
-- die neue Rolle „Prüfer Arbeitsmittel“ legt der Start an (db/seed.ts)
