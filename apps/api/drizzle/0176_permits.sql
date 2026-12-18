/* Genehmigungen und Auskünfte je Projekt: Leitungsauskünfte, verkehrsrechtliche Anordnungen, Aufbruch- und
   Sondernutzungserlaubnisse, Baugenehmigungen, wasserrechtliche Erlaubnisse, Kampfmittelfreigaben … – beantragt, erteilt
   mit Gültigkeit und Auflagen, verlängert, abgelaufen, erledigt.
   - permits                     Genehmigung bzw. Auskunft am Projekt (optional an einer Aufgabe/einem Abschnitt)
   - assignments.permit_warning  Einsatz auf dem Projekt ohne gültige, vor Arbeitsbeginn nötige Genehmigung (Hinweis)
   Täglich: erteilt → abgelaufen nach Datum; Erinnerung vor Ablauf und bei geplanten Einsätzen ohne gültige Genehmigung. */

CREATE TABLE permits (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  project_id integer NOT NULL REFERENCES projects(id),
  task_id integer REFERENCES tasks(id),
  kind varchar(12) NOT NULL DEFAULT 'other',
  required boolean NOT NULL DEFAULT true,
  authority_id integer REFERENCES partners(id),
  authority_ref varchar(100),
  location varchar(200),
  state varchar(10) NOT NULL DEFAULT 'draft',
  requested_on date,
  issued_on date,
  valid_from date,
  valid_until date,
  conditions text,
  fee numeric(14, 2),
  remind_days integer NOT NULL DEFAULT 14,
  responsible_user_id integer REFERENCES users(id),
  rejection_reason text,
  notified_expiry date,
  notified_missing date,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT permits_kind_ck CHECK (kind IN ('utility_info', 'traffic', 'road_use', 'building', 'water', 'ordnance', 'nature', 'noise', 'other')),
  CONSTRAINT permits_state_ck CHECK (state IN ('draft', 'requested', 'granted', 'rejected', 'expired', 'closed')),
  CONSTRAINT permits_remind_ck CHECK (remind_days BETWEEN 0 AND 365),
  CONSTRAINT permits_fee_ck CHECK (fee IS NULL OR fee >= 0)
);
--> statement-breakpoint
CREATE INDEX permits_project_idx ON permits (project_id);
--> statement-breakpoint
CREATE INDEX permits_task_idx ON permits (task_id);
--> statement-breakpoint
CREATE INDEX permits_authority_idx ON permits (authority_id);
--> statement-breakpoint
CREATE INDEX permits_responsible_idx ON permits (responsible_user_id);
--> statement-breakpoint
CREATE INDEX permits_open_idx ON permits (valid_until) WHERE active AND state IN ('granted', 'expired');
--> statement-breakpoint

ALTER TABLE assignments ADD COLUMN permit_warning text;
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('permit', 'Genehmigung / Auskunft', 'GA-', 5, 1)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* ───────────── Genehmigung ───────────── */

CREATE OR REPLACE FUNCTION permit_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_today date := kraken_local_day(now());
BEGIN
  IF TG_OP = 'INSERT' AND NEW.state NOT IN ('draft', 'requested', 'granted') THEN
    RAISE EXCEPTION 'Genehmigungen werden zu beantragen, beantragt oder erteilt angelegt' USING ERRCODE = 'KR400';
  END IF;
  NEW.name := btrim(NEW.name);
  IF NEW.name = '' THEN
    RAISE EXCEPTION 'Bitte angeben, was genehmigt wird' USING ERRCODE = 'KR400', HINT = 'name';
  END IF;

  -- Projekt: Unternehmen, Verantwortliche (Projektleitung); Abschnitt nur aus dem Projekt
  SELECT p.company_id INTO NEW.company_id FROM projects p WHERE p.id = NEW.project_id;
  IF NEW.task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = NEW.task_id AND t.project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'Die Aufgabe gehört zu einem anderen Projekt' USING ERRCODE = 'KR400', HINT = 'taskId';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.responsible_user_id IS NULL THEN
    SELECT e.user_id INTO NEW.responsible_user_id FROM projects p JOIN employees e ON e.id = p.manager_id WHERE p.id = NEW.project_id;
  END IF;

  -- Stand und Daten
  IF NEW.state = 'requested' THEN
    NEW.requested_on := coalesce(NEW.requested_on, v_today);
  END IF;
  IF NEW.requested_on > v_today THEN
    RAISE EXCEPTION 'Das Datum des Antrags liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'requestedOn';
  END IF;
  IF NEW.state IN ('granted', 'expired') THEN
    NEW.issued_on := coalesce(NEW.issued_on, v_today);
  END IF;
  IF NEW.issued_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Erteilung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'issuedOn';
  END IF;
  IF NEW.issued_on < NEW.requested_on THEN
    RAISE EXCEPTION 'Die Erteilung liegt vor dem Antrag' USING ERRCODE = 'KR400', HINT = 'issuedOn';
  END IF;
  IF NEW.valid_until < NEW.valid_from THEN
    RAISE EXCEPTION 'Die Gültigkeit endet vor ihrem Beginn' USING ERRCODE = 'KR400', HINT = 'validUntil';
  END IF;
  IF NEW.state = 'rejected' AND nullif(btrim(coalesce(NEW.rejection_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Bitte den Grund der Ablehnung eintragen' USING ERRCODE = 'KR400', HINT = 'rejectionReason';
  END IF;

  -- erteilt ↔ abgelaufen nach Datum (verlängert = wieder erteilt); neue Frist = neue Erinnerung
  IF NEW.state = 'granted' AND NEW.valid_until < v_today THEN
    NEW.state := 'expired';
  ELSIF NEW.state = 'expired' AND (NEW.valid_until IS NULL OR NEW.valid_until >= v_today) THEN
    NEW.state := 'granted';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
    NEW.notified_expiry := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    NEW.notified_missing := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER permit_logic BEFORE INSERT OR UPDATE ON permits FOR EACH ROW EXECUTE FUNCTION permit_logic();
--> statement-breakpoint

/* ───────────── Einsätze: Hinweis bei fehlender oder ungültiger Genehmigung ───────────── */

-- vor Arbeitsbeginn nötige Genehmigungen des Projekts (bzw. der Aufgabe), die den Einsatz nicht abdecken
CREATE OR REPLACE FUNCTION permit_issues(p_project int, p_task int, p_start timestamptz, p_end timestamptz) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT string_agg(x.issue, '; ' ORDER BY x.number)
  FROM (
    SELECT p.number,
      CASE
        WHEN p.state = 'draft' THEN p.name || ': noch nicht beantragt'
        WHEN p.state = 'requested' THEN p.name || ': beantragt, noch nicht erteilt'
        WHEN p.state = 'rejected' THEN p.name || ': abgelehnt'
        WHEN p.valid_from > kraken_local_day(p_start) THEN p.name || ': gilt erst ab ' || to_char(p.valid_from, 'DD.MM.YYYY')
        WHEN p.valid_until < kraken_local_day(p_end - interval '1 second') THEN p.name || ': gültig nur bis ' || to_char(p.valid_until, 'DD.MM.YYYY')
      END AS issue
    FROM permits p
    WHERE p.project_id = p_project AND p.active AND p.required AND p.state <> 'closed'
      AND (p.task_id IS NULL OR p.task_id = p_task)
  ) x
  WHERE x.issue IS NOT NULL;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION assignment_permit_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.permit_warning := CASE WHEN NEW.project_id IS NOT NULL AND NEW.active THEN permit_issues(NEW.project_id, NEW.task_id, NEW.start, NEW."end") END;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER assignment_permit_check BEFORE INSERT OR UPDATE OF start, "end", project_id, task_id, active ON assignments
  FOR EACH ROW EXECUTE FUNCTION assignment_permit_check();
--> statement-breakpoint

-- Genehmigung geändert: Hinweise an den Einsätzen des Projekts neu rechnen
CREATE OR REPLACE FUNCTION permit_assignments_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE assignments a SET permit_warning = permit_issues(a.project_id, a.task_id, a.start, a."end")
    WHERE a.active
      AND a.project_id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.project_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.project_id END)
      AND a.permit_warning IS DISTINCT FROM permit_issues(a.project_id, a.task_id, a.start, a."end");
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER permit_assignments_refresh AFTER INSERT OR DELETE ON permits FOR EACH ROW EXECUTE FUNCTION permit_assignments_refresh();
--> statement-breakpoint
CREATE TRIGGER permit_assignments_refresh_upd AFTER UPDATE ON permits FOR EACH ROW
  WHEN ((OLD.project_id, OLD.task_id, OLD.name, OLD.state, OLD.required, OLD.active, OLD.valid_from, OLD.valid_until)
        IS DISTINCT FROM (NEW.project_id, NEW.task_id, NEW.name, NEW.state, NEW.required, NEW.active, NEW.valid_from, NEW.valid_until))
  EXECUTE FUNCTION permit_assignments_refresh();
--> statement-breakpoint

/* ───────────── Erinnerungen (täglich) ───────────── */

-- Empfänger: Verantwortliche/r (aktiv), sonst Projektleitung, sonst alle mit permit.write im Unternehmen
CREATE OR REPLACE FUNCTION permit_recipients(p_responsible int, p_project int, p_company int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = p_responsible AND u.active) THEN ARRAY[p_responsible]
    WHEN EXISTS (SELECT 1 FROM projects p JOIN employees e ON e.id = p.manager_id JOIN users u ON u.id = e.user_id AND u.active WHERE p.id = p_project)
      THEN ARRAY(SELECT e.user_id FROM projects p JOIN employees e ON e.id = p.manager_id WHERE p.id = p_project)
    ELSE kraken_users_with('permit.write', p_company)
  END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION permit_remind() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
BEGIN
  -- nach Datum abgelaufen
  UPDATE permits SET state = 'expired' WHERE state = 'granted' AND valid_until < v_today;

  -- läuft ab: einmal je Frist, mit den danach noch geplanten Einsätzen
  FOR r IN SELECT p.id, p.number, p.name, p.valid_until, p.responsible_user_id, p.project_id, p.company_id, pr.name AS project,
                  (SELECT count(*) FROM assignments a WHERE a.project_id = p.project_id AND a.active AND (p.task_id IS NULL OR a.task_id = p.task_id)
                     AND kraken_local_day(a."end" - interval '1 second') > p.valid_until) AS later
           FROM permits p JOIN projects pr ON pr.id = p.project_id
           WHERE p.active AND p.state = 'granted' AND p.valid_until IS NOT NULL AND p.valid_until - p.remind_days <= v_today
             AND p.notified_expiry IS DISTINCT FROM p.valid_until LOOP
    PERFORM kraken_notify(permit_recipients(r.responsible_user_id, r.project_id, r.company_id),
      'Genehmigung läuft ab: ' || r.name || ' (' || r.project || ')',
      r.number || ' gilt bis ' || to_char(r.valid_until, 'DD.MM.YYYY') || '.'
        || CASE WHEN r.later = 1 THEN ' Danach ist noch 1 Einsatz geplant – rechtzeitig verlängern bzw. neu einholen.'
                WHEN r.later > 1 THEN ' Danach sind noch ' || r.later || ' Einsätze geplant – rechtzeitig verlängern bzw. neu einholen.'
                ELSE ' Bei Bedarf rechtzeitig verlängern bzw. neu einholen.' END,
      '/m/permit/' || r.id, 'projects', 'permit', r.id);
    UPDATE permits SET notified_expiry = r.valid_until WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- Einsätze in den nächsten 7 Tagen ohne gültige Genehmigung: einmal je Genehmigung und erstem betroffenen Tag
  FOR r IN SELECT p.id, p.number, p.name, p.state, p.responsible_user_id, p.project_id, p.company_id, pr.name AS project,
                  min(kraken_local_day(a.start)) AS first_day, count(*) AS cnt
           FROM permits p
           JOIN projects pr ON pr.id = p.project_id
           JOIN assignments a ON a.project_id = p.project_id AND a.active AND (p.task_id IS NULL OR a.task_id = p.task_id)
           WHERE p.active AND p.required AND p.state <> 'closed'
             AND a."end" > now() AND kraken_local_day(a.start) < v_today + 7
             AND (p.state IN ('draft', 'requested', 'rejected')
                  OR p.valid_from > kraken_local_day(a.start)
                  OR p.valid_until < kraken_local_day(a."end" - interval '1 second'))
           GROUP BY p.id, pr.name
           HAVING p.notified_missing IS DISTINCT FROM min(kraken_local_day(a.start)) LOOP
    PERFORM kraken_notify(permit_recipients(r.responsible_user_id, r.project_id, r.company_id),
      'Einsätze ohne gültige Genehmigung: ' || r.name || ' (' || r.project || ')',
      r.cnt || CASE WHEN r.cnt = 1 THEN ' Einsatz' ELSE ' Einsätze' END || ' ab ' || to_char(r.first_day, 'DD.MM.YYYY') || ' – '
        || CASE r.state WHEN 'draft' THEN 'noch nicht beantragt' WHEN 'requested' THEN 'beantragt, noch nicht erteilt'
                        WHEN 'rejected' THEN 'abgelehnt' ELSE 'die Gültigkeit deckt die Einsätze nicht ab' END
        || '. Ohne sie nicht mit der Arbeit beginnen.',
      '/m/permit/' || r.id, 'projects', 'permit', r.id);
    UPDATE permits SET notified_missing = r.first_day WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON permits FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('permit');
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['permit.read', 'permit.create', 'permit.write', 'permit.delete']) ORDER BY 1)
  WHERE name = 'Disposition';
--> statement-breakpoint
-- Monteure haben die Leitungsauskunft auf der Baustelle dabei; Faktura und Node-RED lesen
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['permit.read']) ORDER BY 1)
  WHERE name IN ('Monteur', 'Faktura', 'Prozesse (Node-RED)');
