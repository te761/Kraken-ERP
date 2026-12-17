/* Führerscheinkontrolle (Fuhrpark): Wer Firmenfahrzeuge fahren lässt, muss sich regelmäßig davon überzeugen, dass die
   Fahrer eine gültige Fahrerlaubnis haben (Halterhaftung § 21 Abs. 1 Nr. 2 StVG; üblich und von Versicherern erwartet:
   Vorlage des Originals mindestens halbjährlich).
   - driver_licenses        Führerschein je Mitarbeiter: Klassen, Befristungen (Dokument, Klassen C/D, Schlüsselzahl 95),
                            eigene Kontrollfrist; Stand, Fälligkeit und Sperre pflegt die Datenbank
   - driver_license_checks  Kontrolle: Datum, Art (Original / elektronisch), Ergebnis, Prüfer
   - companies.license_check_months   Frist des Unternehmens (Standard 6 Monate)
   - vehicles.required_license_class  nötige Klasse; ein neuer Fahrer braucht dann einen geprüften Führerschein mit ihr
   Regeln: ohne Kontrolle, überfällig, nicht in Ordnung oder abgelaufen = gesperrt (darf keinem Fahrzeug als Fahrer
   zugeordnet werden); Erinnerungen an die Fahrer und wöchentlich an die Fuhrparkverantwortlichen. */

ALTER TABLE companies ADD COLUMN license_check_months smallint NOT NULL DEFAULT 6;
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_license_check_months_ck CHECK (license_check_months BETWEEN 1 AND 24);
--> statement-breakpoint
ALTER TABLE vehicles ADD COLUMN required_license_class varchar(4);
--> statement-breakpoint

-- Fahrerlaubnisklassen (FeV § 6 Abs. 1) in der Reihenfolge des Führerscheins
CREATE OR REPLACE FUNCTION license_class_list() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['AM', 'A1', 'A2', 'A', 'B', 'BE', 'C1', 'C1E', 'C', 'CE', 'D1', 'D1E', 'D', 'DE', 'L', 'T']
$$;
--> statement-breakpoint
ALTER TABLE vehicles ADD CONSTRAINT vehicles_required_license_class_ck CHECK (required_license_class IS NULL OR required_license_class = ANY (license_class_list()));
--> statement-breakpoint

CREATE TABLE driver_licenses (
  id serial PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  display_name varchar(200),
  license_number varchar(40),
  classes text[] NOT NULL DEFAULT '{}'::text[],
  issued_on date,
  issuing_authority varchar(150),
  card_valid_until date,
  heavy_valid_until date,
  code95_until date,
  restrictions varchar(200),
  interval_months smallint,
  interval_effective smallint,
  last_check_on date,
  last_result varchar(10),
  next_check_due date,
  state varchar(10) NOT NULL DEFAULT 'unknown',
  blocked boolean NOT NULL DEFAULT false,
  notified_state varchar(10),
  notified_expiry date,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT driver_licenses_classes_ck CHECK (classes <@ license_class_list()),
  CONSTRAINT driver_licenses_interval_ck CHECK (interval_months IS NULL OR interval_months BETWEEN 1 AND 24),
  CONSTRAINT driver_licenses_state_ck CHECK (state IN ('ok', 'due', 'overdue', 'invalid', 'expired', 'unknown', 'inactive')),
  CONSTRAINT driver_licenses_result_ck CHECK (last_result IS NULL OR last_result IN ('valid', 'invalid'))
);
--> statement-breakpoint
-- je Mitarbeiter ein gültiger Eintrag (ein neues Dokument: Daten ändern; alte Einträge archiviert bleiben erhalten)
CREATE UNIQUE INDEX driver_licenses_employee_uq ON driver_licenses (employee_id) WHERE active;
--> statement-breakpoint
CREATE INDEX driver_licenses_due_idx ON driver_licenses (next_check_due) WHERE active;
--> statement-breakpoint

CREATE TABLE driver_license_checks (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  license_id integer NOT NULL REFERENCES driver_licenses(id),
  employee_id integer REFERENCES employees(id),
  checked_on date NOT NULL,
  method varchar(12) NOT NULL DEFAULT 'original',
  result varchar(10) NOT NULL,
  checker_name varchar(150) NOT NULL,
  checker_user_id integer REFERENCES users(id),
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT driver_license_checks_method_ck CHECK (method IN ('original', 'electronic')),
  CONSTRAINT driver_license_checks_result_ck CHECK (result IN ('valid', 'invalid'))
);
--> statement-breakpoint
CREATE INDEX driver_license_checks_license_idx ON driver_license_checks (license_id, checked_on);
--> statement-breakpoint
CREATE INDEX driver_license_checks_employee_idx ON driver_license_checks (employee_id);
--> statement-breakpoint

-- letzte Sammel-Erinnerung je Unternehmen an die Fuhrparkverantwortlichen
CREATE TABLE driver_license_reminders (
  company_id integer PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  sent_on date NOT NULL,
  overdue integer NOT NULL DEFAULT 0
);
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('driver_license_check', 'Führerscheinkontrolle', 'FK-', 5, 1)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* ───────────── Klassen: was schließt was ein (FeV § 6 Abs. 3) ───────────── */

-- Alle Klassen, die die eingetragenen Klassen berechtigen – einschließlich der Bedingungen („sofern … D1“)
CREATE OR REPLACE FUNCTION license_classes_expand(p_classes text[]) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v text[] := coalesce(p_classes, '{}');
  i int;
BEGIN
  FOR i IN 1..2 LOOP
    IF 'A' = ANY (v) THEN v := v || ARRAY['A2', 'A1', 'AM']; END IF;
    IF 'A2' = ANY (v) THEN v := v || ARRAY['A1', 'AM']; END IF;
    IF 'A1' = ANY (v) THEN v := v || ARRAY['AM']; END IF;
    IF 'B' = ANY (v) THEN v := v || ARRAY['AM', 'L']; END IF;
    IF 'T' = ANY (v) THEN v := v || ARRAY['AM', 'L']; END IF;
    IF 'C' = ANY (v) THEN v := v || ARRAY['C1']; END IF;
    IF 'CE' = ANY (v) THEN v := v || ARRAY['C1E', 'BE', 'T']; END IF;
    IF 'C1E' = ANY (v) THEN v := v || ARRAY['BE']; END IF;
    IF 'D' = ANY (v) THEN v := v || ARRAY['D1']; END IF;
    IF 'D1E' = ANY (v) THEN v := v || ARRAY['BE']; END IF;
    IF 'DE' = ANY (v) THEN v := v || ARRAY['D1E', 'BE']; END IF;
    -- mit Bedingung
    IF 'CE' = ANY (v) AND 'D1' = ANY (v) THEN v := v || ARRAY['D1E']; END IF;
    IF 'CE' = ANY (v) AND 'D' = ANY (v) THEN v := v || ARRAY['DE']; END IF;
    IF 'C1E' = ANY (v) AND 'D1' = ANY (v) THEN v := v || ARRAY['D1E']; END IF;
    IF ('D1E' = ANY (v) OR 'DE' = ANY (v)) AND 'C1' = ANY (v) THEN v := v || ARRAY['C1E']; END IF;
  END LOOP;
  RETURN ARRAY(SELECT c FROM unnest(license_class_list()) WITH ORDINALITY x(c, n) WHERE c = ANY (v) ORDER BY n);
END $$;
--> statement-breakpoint

-- befristete Klassen (Lkw und Bus: 5 Jahre, danach Verlängerung mit ärztlicher Untersuchung)
CREATE OR REPLACE FUNCTION license_class_heavy(p_class text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_class IN ('C1', 'C1E', 'C', 'CE', 'D1', 'D1E', 'D', 'DE')
$$;
--> statement-breakpoint

/* ───────────── Stand und Sperre ───────────── */

-- archiviert, Dokument abgelaufen, letzte Kontrolle nicht in Ordnung, nie kontrolliert, überfällig, bald fällig (14 Tage), in Ordnung
CREATE OR REPLACE FUNCTION driver_license_state(p_active boolean, p_card_until date, p_result text, p_due date, p_today date)
RETURNS varchar LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN NOT p_active THEN 'inactive'
    WHEN p_card_until < p_today THEN 'expired'
    WHEN p_result = 'invalid' THEN 'invalid'
    WHEN p_due IS NULL THEN 'unknown'
    WHEN p_due < p_today THEN 'overdue'
    WHEN p_due <= p_today + 14 THEN 'due'
    ELSE 'ok' END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION driver_license_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e record;
  v_bad text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    RAISE EXCEPTION 'Ein Führerschein gehört fest zu seinem Mitarbeiter' USING ERRCODE = 'KR400', HINT = 'employeeId';
  END IF;
  SELECT x.full_name, x.company_id, c.license_check_months INTO e
    FROM employees x LEFT JOIN companies c ON c.id = x.company_id WHERE x.id = NEW.employee_id;
  NEW.company_id := e.company_id;
  NEW.display_name := 'Führerschein ' || e.full_name;
  NEW.license_number := nullif(upper(btrim(NEW.license_number)), '');
  -- Klassen: groß, ohne Doppelte, in der Reihenfolge des Führerscheins; Unbekanntes ablehnen
  v_bad := (SELECT string_agg(c, ', ') FROM unnest(NEW.classes) c WHERE NOT (upper(btrim(c)) = ANY (license_class_list())));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Unbekannte Fahrerlaubnisklasse: %', v_bad USING ERRCODE = 'KR400', HINT = 'classes';
  END IF;
  NEW.classes := ARRAY(SELECT c FROM unnest(license_class_list()) WITH ORDINALITY x(c, n)
                       WHERE c = ANY (ARRAY(SELECT upper(btrim(y)) FROM unnest(NEW.classes) y)) ORDER BY n);
  IF NEW.heavy_valid_until IS NULL AND EXISTS (SELECT 1 FROM unnest(NEW.classes) c WHERE license_class_heavy(c)) THEN
    RAISE EXCEPTION 'Die Klassen C und D sind befristet – bitte „Klassen C/D gültig bis“ eintragen (Spalte 11 des Führerscheins)'
      USING ERRCODE = 'KR400', HINT = 'heavyValidUntil';
  END IF;
  IF NEW.issued_on > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Ausstellungsdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'issuedOn';
  END IF;
  NEW.interval_effective := coalesce(NEW.interval_months, e.license_check_months, 6);
  NEW.next_check_due := CASE WHEN NEW.last_result = 'valid' THEN (NEW.last_check_on + make_interval(months => NEW.interval_effective))::date END;
  NEW.state := driver_license_state(NEW.active, NEW.card_valid_until, NEW.last_result, NEW.next_check_due, kraken_local_day(now()));
  NEW.blocked := NEW.state IN ('unknown', 'overdue', 'invalid', 'expired');
  IF NEW.state NOT IN ('due', 'overdue') THEN NEW.notified_state := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER driver_license_logic BEFORE INSERT OR UPDATE ON driver_licenses FOR EACH ROW EXECUTE FUNCTION driver_license_logic();
--> statement-breakpoint

-- Kontrolle: Führerschein fest, Unternehmen und Mitarbeiter vom Führerschein, Pflichtangaben
CREATE OR REPLACE FUNCTION driver_license_check_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.license_id IS DISTINCT FROM OLD.license_id THEN
    RAISE EXCEPTION 'Eine Kontrolle gehört fest zu ihrem Führerschein' USING ERRCODE = 'KR400', HINT = 'licenseId';
  END IF;
  SELECT employee_id, company_id, active INTO l FROM driver_licenses WHERE id = NEW.license_id;
  IF TG_OP = 'INSERT' AND NOT l.active THEN
    RAISE EXCEPTION 'Der Führerschein ist archiviert' USING ERRCODE = 'KR409', HINT = 'licenseId';
  END IF;
  NEW.employee_id := l.employee_id;
  NEW.company_id := l.company_id;
  IF NEW.checked_on > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Das Kontrolldatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'checkedOn';
  END IF;
  NEW.checker_name := btrim(NEW.checker_name);
  IF nullif(NEW.checker_name, '') IS NULL THEN
    RAISE EXCEPTION 'Bitte eintragen, wer kontrolliert hat' USING ERRCODE = 'KR400', HINT = 'checkerName';
  END IF;
  IF NEW.result = 'invalid' AND nullif(btrim(NEW.notes), '') IS NULL THEN
    RAISE EXCEPTION 'Bitte eintragen, was nicht in Ordnung war (z. B. nicht vorgelegt, Klasse fehlt, Fahrverbot)'
      USING ERRCODE = 'KR400', HINT = 'notes';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER driver_license_check_logic BEFORE INSERT OR UPDATE ON driver_license_checks FOR EACH ROW EXECUTE FUNCTION driver_license_check_logic();
--> statement-breakpoint

-- letzte gültige Kontrolle an den Führerschein (Fälligkeit und Stand rechnet driver_license_logic)
CREATE OR REPLACE FUNCTION driver_license_refresh(p_id int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t record;
BEGIN
  SELECT checked_on, result INTO t FROM driver_license_checks WHERE license_id = p_id AND active ORDER BY checked_on DESC, id DESC LIMIT 1;
  UPDATE driver_licenses SET last_check_on = t.checked_on, last_result = t.result
  WHERE id = p_id AND (last_check_on, last_result) IS DISTINCT FROM (t.checked_on, t.result);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION driver_license_check_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM driver_license_refresh(OLD.license_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM driver_license_refresh(NEW.license_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER driver_license_check_after AFTER INSERT OR UPDATE OR DELETE ON driver_license_checks FOR EACH ROW EXECUTE FUNCTION driver_license_check_after();
--> statement-breakpoint

-- andere Frist am Unternehmen: Fälligkeiten der Führerscheine ohne eigene Frist neu
CREATE OR REPLACE FUNCTION company_license_months_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE driver_licenses SET interval_effective = NEW.license_check_months WHERE company_id = NEW.id AND interval_months IS NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER company_license_months_changed AFTER UPDATE OF license_check_months ON companies FOR EACH ROW
  WHEN (OLD.license_check_months IS DISTINCT FROM NEW.license_check_months) EXECUTE FUNCTION company_license_months_changed();
--> statement-breakpoint

/* ───────────── Fahrer eines Fahrzeugs ───────────── */

-- Warum darf der Mitarbeiter (mit der Klasse) nicht fahren? NULL = darf.
-- Ohne Eintrag und ohne nötige Klasse am Fahrzeug wird nichts geprüft (die Erinnerung nennt Fahrer ohne Eintrag).
CREATE OR REPLACE FUNCTION driver_license_problem(p_employee int, p_class text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  l record;
  v_name text;
  v_today date := kraken_local_day(now());
BEGIN
  SELECT full_name INTO v_name FROM employees WHERE id = p_employee;
  SELECT * INTO l FROM driver_licenses WHERE employee_id = p_employee AND active;
  IF l.id IS NULL THEN
    RETURN CASE WHEN p_class IS NOT NULL THEN v_name || ' hat keinen erfassten Führerschein – für dieses Fahrzeug ist Klasse ' || p_class || ' nötig' END;
  END IF;
  IF l.blocked THEN
    RETURN v_name || ' darf nicht fahren: ' || CASE l.state
      WHEN 'unknown' THEN 'Führerschein noch nicht kontrolliert'
      WHEN 'overdue' THEN 'Führerscheinkontrolle überfällig seit ' || to_char(l.next_check_due, 'DD.MM.YYYY')
      WHEN 'invalid' THEN 'letzte Führerscheinkontrolle nicht in Ordnung'
      ELSE 'Führerschein abgelaufen am ' || to_char(l.card_valid_until, 'DD.MM.YYYY') END;
  END IF;
  IF p_class IS NOT NULL AND NOT (p_class = ANY (license_classes_expand(l.classes))) THEN
    RETURN v_name || ' hat keine Fahrerlaubnis der Klasse ' || p_class;
  END IF;
  IF p_class IS NOT NULL AND license_class_heavy(p_class) AND l.heavy_valid_until < v_today THEN
    RETURN v_name || ': Klasse ' || p_class || ' ist am ' || to_char(l.heavy_valid_until, 'DD.MM.YYYY') || ' abgelaufen';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vehicle_driver_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_msg text;
BEGIN
  IF NEW.driver_id IS NULL OR NOT NEW.active THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver_id IS NOT DISTINCT FROM OLD.driver_id
     AND NEW.required_license_class IS NOT DISTINCT FROM OLD.required_license_class THEN
    RETURN NEW;
  END IF;
  v_msg := driver_license_problem(NEW.driver_id, NEW.required_license_class);
  IF v_msg IS NOT NULL THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = 'KR409',
      HINT = CASE WHEN TG_OP = 'UPDATE' AND NEW.driver_id IS NOT DISTINCT FROM OLD.driver_id THEN 'requiredLicenseClass' ELSE 'driverId' END;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_driver_guard BEFORE INSERT OR UPDATE OF driver_id, required_license_class, active ON vehicles
  FOR EACH ROW EXECUTE FUNCTION vehicle_driver_guard();
--> statement-breakpoint

/* ───────────── Erinnerungen (täglich ab 6 Uhr) ───────────── */

CREATE OR REPLACE FUNCTION driver_license_remind() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
  v_users int[];
  v_last record;
BEGIN
  -- Stand hängt vom Datum ab (driver_license_logic rechnet Stand und Sperre neu)
  UPDATE driver_licenses l SET state = driver_license_state(l.active, l.card_valid_until, l.last_result, l.next_check_due, v_today)
  WHERE l.active AND l.state IS DISTINCT FROM driver_license_state(l.active, l.card_valid_until, l.last_result, l.next_check_due, v_today);

  -- An die Fahrer: bald fällig und überfällig je einmal
  FOR r IN SELECT l.id, l.state, l.next_check_due, e.user_id
           FROM driver_licenses l JOIN employees e ON e.id = l.employee_id
           WHERE l.active AND l.state IN ('due', 'overdue') AND l.notified_state IS DISTINCT FROM l.state AND e.user_id IS NOT NULL LOOP
    PERFORM kraken_notify(ARRAY[r.user_id],
      CASE r.state WHEN 'overdue' THEN 'Führerscheinkontrolle überfällig' ELSE 'Führerscheinkontrolle fällig' END,
      CASE r.state WHEN 'overdue' THEN 'Sie war am ' || to_char(r.next_check_due, 'DD.MM.YYYY') || ' fällig. Bitte den Führerschein sofort im Original vorlegen – bis dahin keine Firmenfahrzeuge fahren.'
                   ELSE 'Bitte legen Sie Ihren Führerschein bis ' || to_char(r.next_check_due, 'DD.MM.YYYY') || ' im Original vor.' END,
      '/m/driver_license/' || r.id, 'fleet', 'driver_license', r.id);
    UPDATE driver_licenses SET notified_state = r.state WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- Ablauf in den nächsten 90 Tagen (Dokument, Klassen C/D, Schlüsselzahl 95): an den Fahrer, je Datum einmal
  FOR r IN SELECT l.id, e.user_id, x.what, x.until
           FROM driver_licenses l
           JOIN employees e ON e.id = l.employee_id
           CROSS JOIN LATERAL (
             SELECT v.what, v.until FROM (VALUES ('Ihr Führerschein (Dokument)', l.card_valid_until),
                                                 ('Ihre Fahrerlaubnis der Klassen C/D', l.heavy_valid_until),
                                                 ('Ihre Berufskraftfahrerqualifikation (Schlüsselzahl 95)', l.code95_until)) v(what, until)
             WHERE v.until BETWEEN v_today AND v_today + 90 ORDER BY v.until LIMIT 1) x
           WHERE l.active AND l.notified_expiry IS DISTINCT FROM x.until LOOP
    IF r.user_id IS NOT NULL THEN
      PERFORM kraken_notify(ARRAY[r.user_id], 'Führerschein: Verlängerung rechtzeitig beantragen',
        r.what || ' läuft am ' || to_char(r.until, 'DD.MM.YYYY') || ' ab. Bitte rechtzeitig verlängern und danach erneut vorlegen.',
        '/m/driver_license/' || r.id, 'fleet', 'driver_license', r.id);
      n := n + 1;
    END IF;
    UPDATE driver_licenses SET notified_expiry = r.until WHERE id = r.id;
  END LOOP;

  -- An die Fuhrparkverantwortlichen: Übersicht je Unternehmen (nur, wo Führerscheine erfasst sind),
  -- wöchentlich oder sobald mehr überfällig sind
  FOR r IN SELECT l.company_id,
                  count(*) FILTER (WHERE l.state = 'overdue')::int AS overdue,
                  count(*) FILTER (WHERE l.state = 'due')::int AS due,
                  count(*) FILTER (WHERE l.state = 'unknown')::int AS unknown,
                  count(*) FILTER (WHERE l.state IN ('invalid', 'expired'))::int AS bad,
                  count(*) FILTER (WHERE least(l.card_valid_until, l.heavy_valid_until, l.code95_until) BETWEEN v_today AND v_today + 90)::int AS expiring,
                  (SELECT count(*) FROM vehicles v WHERE v.active AND v.company_id = l.company_id AND v.driver_id IS NOT NULL
                     AND NOT EXISTS (SELECT 1 FROM driver_licenses x WHERE x.employee_id = v.driver_id AND x.active))::int AS missing,
                  (SELECT count(*) FROM vehicles v JOIN driver_licenses x ON x.employee_id = v.driver_id AND x.active AND x.blocked
                     WHERE v.active AND v.company_id = l.company_id)::int AS blocked_drivers
           FROM driver_licenses l
           WHERE l.active AND l.company_id IS NOT NULL
           GROUP BY l.company_id LOOP
    CONTINUE WHEN r.overdue + r.due + r.unknown + r.bad + r.missing + r.blocked_drivers = 0;
    SELECT * INTO v_last FROM driver_license_reminders WHERE company_id = r.company_id;
    CONTINUE WHEN v_last.sent_on IS NOT NULL AND v_last.sent_on > v_today - 7 AND r.overdue <= v_last.overdue;
    v_users := kraken_users_with('driver_license_check.create', r.company_id);
    IF cardinality(v_users) = 0 THEN v_users := kraken_users_with('driver_license.write', r.company_id); END IF;
    PERFORM kraken_notify(v_users, 'Führerscheinkontrollen: ' || r.overdue || ' überfällig, ' || r.due || ' bald fällig',
      concat_ws(', ',
        CASE WHEN r.blocked_drivers > 0 THEN r.blocked_drivers || ' Fahrzeug(e) mit gesperrtem Fahrer' END,
        CASE WHEN r.unknown > 0 THEN r.unknown || ' noch nie kontrolliert' END,
        CASE WHEN r.bad > 0 THEN r.bad || ' abgelaufen oder nicht in Ordnung' END,
        CASE WHEN r.expiring > 0 THEN r.expiring || ' laufen in 90 Tagen ab' END,
        CASE WHEN r.missing > 0 THEN r.missing || ' Fahrer ohne erfassten Führerschein' END),
      '/m/driver_license', 'fleet', 'driver_license', NULL);
    INSERT INTO driver_license_reminders (company_id, sent_on, overdue) VALUES (r.company_id, v_today, r.overdue)
      ON CONFLICT (company_id) DO UPDATE SET sent_on = EXCLUDED.sent_on, overdue = EXCLUDED.overdue;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

/* ───────────── Datenschutz: Führerscheindaten beim Anonymisieren löschen ───────────── */

CREATE OR REPLACE FUNCTION privacy_anonymize_employee(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  v_open text;
  v_checks int[];
  v_licenses int[];
  v_license_checks int[];
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_id FOR UPDATE;
  IF e.id IS NULL THEN
    RAISE EXCEPTION 'Mitarbeiter nicht gefunden' USING ERRCODE = 'KR400';
  END IF;
  IF e.anonymized_at IS NOT NULL THEN
    RAISE EXCEPTION '% ist schon anonymisiert', e.full_name USING ERRCODE = 'KR409';
  END IF;
  v_open := privacy_open_business('employee', p_id);
  IF v_open IS NOT NULL THEN
    RAISE EXCEPTION '%: %', e.full_name, v_open USING ERRCODE = 'KR409';
  END IF;

  -- Vorsorgekartei: nach dem Ende der Beschäftigung zu löschen (§ 3 Abs. 4 ArbMedVV)
  v_checks := ARRAY(SELECT id FROM health_checks WHERE employee_id = p_id);
  PERFORM privacy_scrub_traces('health_check', v_checks);
  DELETE FROM health_checks WHERE id = ANY (v_checks);

  -- Führerschein und Kontrollen: nach dem Austritt nicht mehr nötig. Erst löschen, dann Spuren entfernen –
  -- das Löschen schreibt selbst ein Ereignis mit den alten Daten.
  v_licenses := ARRAY(SELECT id FROM driver_licenses WHERE employee_id = p_id);
  v_license_checks := ARRAY(SELECT id FROM driver_license_checks WHERE license_id = ANY (v_licenses));
  DELETE FROM driver_license_checks WHERE id = ANY (v_license_checks);
  DELETE FROM driver_licenses WHERE id = ANY (v_licenses);
  PERFORM privacy_scrub_traces('driver_license_check', v_license_checks);
  PERFORM privacy_scrub_traces('driver_license', v_licenses);

  -- Verweise anderer auf die Person (Vorgesetzte, Vertretung, Genehmigung, Fahrer)
  UPDATE employees SET manager_id = NULL, updated_at = now(), updated_by = p_user WHERE manager_id = p_id;
  UPDATE employees SET deputy_id = NULL, updated_at = now(), updated_by = p_user WHERE deputy_id = p_id;
  UPDATE departments SET manager_id = NULL, updated_at = now(), updated_by = p_user WHERE manager_id = p_id;
  UPDATE vehicles SET driver_id = NULL, updated_at = now(), updated_by = p_user WHERE driver_id = p_id;

  UPDATE employees SET
    first_name = NULL, last_name = 'Anonymisiert ' || coalesce(e.personnel_number, '#' || e.id),
    job_title = NULL, work_email = NULL, work_phone = NULL, mobile = NULL,
    private_street = NULL, private_house_number = NULL, private_zip = NULL, private_city = NULL,
    birthday = NULL, notes = NULL, badge = NULL, custom = '{}'::jsonb, odoo_ref = NULL, lodas_sync_hash = NULL,
    manager_id = NULL, deputy_id = NULL, leave_approver_id = NULL,
    active = false, anonymized_at = now(), updated_at = now(), updated_by = p_user
  WHERE id = p_id;
  PERFORM privacy_scrub_traces('employee', ARRAY[p_id]);

  -- Benutzerkonto, wenn es keinem anderen (nicht anonymisierten) Mitarbeiter gehört
  IF e.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employees x WHERE x.user_id = e.user_id AND x.id <> p_id AND x.anonymized_at IS NULL) THEN
    PERFORM privacy_anonymize_user(e.user_id, p_user);
  END IF;
END $$;
--> statement-breakpoint

-- ───────────── Ereignisse für Node-RED ─────────────
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON driver_licenses FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('driver_license');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON driver_license_checks FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('driver_license_check');
--> statement-breakpoint

-- ───────────── Rechte ─────────────
-- Disposition (pflegt den Fuhrpark): Führerscheine und Kontrollen; Personal: lesen; Monteure: den eigenen sehen
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'driver_license.read', 'driver_license.create', 'driver_license.write',
    'driver_license_check.read', 'driver_license_check.create', 'driver_license_check.write']) ORDER BY 1)
  WHERE 'assignment.create' = ANY (permissions) AND 'vehicle.create' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['driver_license.read', 'driver_license_check.read']) ORDER BY 1)
  WHERE 'leave.approve' = ANY (permissions) AND 'employee.private' = ANY (permissions);
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['driver_license.read', 'driver_license_check.read']) ORDER BY 1)
  WHERE 'work_report.create' = ANY (permissions) AND 'attendance.self' = ANY (permissions) AND NOT ('assignment.create' = ANY (permissions));
