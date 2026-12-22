/* Automatisierungen (wie in Odoo Studio) ersetzen den Prozess-Editor Node-RED.
   - automations             Regel: Auslöser, Bedingungen und Aktionen (spec), ausgeführt mit den Rechten von run_as_id
   - automation_runs         Protokoll je Ausführung
   - automation_done         Zeitplan „nur einmal je Datensatz“
   - automation_cursor       Lesestand im Ereignis-Ausgang
   - qm_process_automations  Prozesslandkarte: welche Regeln Schritte eines Prozesses erledigen (statt „Ablauf in Node-RED“)
   Ereignisse merken sich, ob eine Regel die Änderung gemacht hat (Sitzungswert kraken.automation = „regel:tiefe“):
   so löst sich eine Regel nicht selbst wieder aus, und Ketten von Regeln bleiben begrenzt. */

CREATE TABLE automations (
  id serial PRIMARY KEY,
  name varchar(200) NOT NULL,
  description text,
  enabled boolean NOT NULL DEFAULT false,
  trigger varchar(10) NOT NULL,
  model varchar(50),
  spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_as_id integer NOT NULL REFERENCES users(id),
  hook_path varchar(60) UNIQUE,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_error text,
  run_count integer NOT NULL DEFAULT 0,
  sequence integer NOT NULL DEFAULT 10,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT automations_trigger_ck CHECK (trigger IN ('created', 'updated', 'state', 'schedule', 'webhook')),
  CONSTRAINT automations_model_ck CHECK ((trigger = 'webhook') = (model IS NULL)),
  CONSTRAINT automations_hook_ck CHECK ((trigger = 'webhook') = (hook_path IS NOT NULL)),
  CONSTRAINT automations_hook_path_ck CHECK (hook_path IS NULL OR hook_path ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  CONSTRAINT automations_spec_ck CHECK (jsonb_typeof(spec) = 'object')
);
--> statement-breakpoint
CREATE INDEX automations_model_idx ON automations (model, trigger);
--> statement-breakpoint
CREATE INDEX automations_next_idx ON automations (next_run_at);
--> statement-breakpoint

CREATE TABLE automation_runs (
  id serial PRIMARY KEY,
  automation_id integer NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  cause varchar(10) NOT NULL,
  model varchar(50),
  record_id integer,
  record_name varchar(200),
  ok boolean NOT NULL,
  outcome varchar(10) NOT NULL DEFAULT 'done',
  message text,
  ms integer,
  CONSTRAINT automation_runs_cause_ck CHECK (cause IN ('event', 'schedule', 'webhook', 'manual')),
  CONSTRAINT automation_runs_outcome_ck CHECK (outcome IN ('done', 'skipped', 'failed') AND ok = (outcome <> 'failed'))
);
--> statement-breakpoint
CREATE INDEX automation_runs_rule_idx ON automation_runs (automation_id, at);
--> statement-breakpoint
CREATE INDEX automation_runs_at_idx ON automation_runs (at);
--> statement-breakpoint

CREATE TABLE automation_done (
  automation_id integer NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  record_id integer NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (automation_id, record_id)
);
--> statement-breakpoint

CREATE TABLE automation_cursor (
  id smallint PRIMARY KEY,
  xact_id xid8 NOT NULL,
  event_id bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT automation_cursor_one_ck CHECK (id = 1)
);
--> statement-breakpoint

CREATE TABLE qm_process_automations (
  process_id integer NOT NULL REFERENCES qm_processes(id) ON DELETE CASCADE,
  automation_id integer NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  PRIMARY KEY (process_id, automation_id)
);
--> statement-breakpoint
CREATE INDEX qm_process_automations_automation_idx ON qm_process_automations (automation_id);
--> statement-breakpoint
ALTER TABLE qm_processes DROP COLUMN flow_ref;
--> statement-breakpoint

/* ───────────── Ereignisse: Herkunft aus einer Automatisierung ───────────── */

ALTER TABLE events ADD COLUMN automation_id integer;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN automation_depth smallint;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_emit_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n jsonb;
  o jsonb;
  ch text[];
  row_data jsonb;
  ev_id bigint;
  -- „regel:tiefe“, gesetzt von der API für die Transaktionen einer Automatisierung (sonst leer)
  auto text := nullif(current_setting('kraken.automation', true), '');
BEGIN
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(e.key ORDER BY e.key) INTO ch
    FROM jsonb_each(n) e
    WHERE e.value IS DISTINCT FROM o -> e.key AND e.key NOT IN ('updated_at', 'updated_by');
    IF ch IS NULL THEN RETURN NULL; END IF; -- nur Zeitstempel geändert
  END IF;
  -- Geheimes und Großes (Fotos, Unterschriften, Formularinhalte mit Bildern) bleibt draußen: Abnehmer lesen den Datensatz bei Bedarf
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) INTO row_data
  FROM jsonb_each(coalesce(n, o)) e
  WHERE e.key NOT IN ('password_hash') AND octet_length(e.value::text) <= 2000;

  INSERT INTO events (model, record_id, op, changed, state_from, state_to, data, company_id, user_id, automation_id, automation_depth)
  VALUES (
    TG_ARGV[0],
    (coalesce(n, o) ->> 'id')::int,
    CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'UPDATE' THEN 'updated' ELSE 'deleted' END,
    ch,
    CASE WHEN TG_OP = 'UPDATE' AND 'state' = ANY (ch) THEN o ->> 'state' END,
    CASE WHEN TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND 'state' = ANY (ch)) THEN n ->> 'state' END,
    row_data,
    (coalesce(n, o) ->> 'company_id')::int,
    (coalesce(n ->> 'updated_by', o ->> 'updated_by'))::int,
    CASE WHEN auto ~ '^\d+:\d+$' THEN split_part(auto, ':', 1)::int END,
    CASE WHEN auto ~ '^\d+:\d+$' THEN least(split_part(auto, ':', 2)::int, 32000)::smallint END
  )
  RETURNING id INTO ev_id;
  PERFORM pg_notify('kraken_events', ev_id::text);
  RETURN NULL;
END $$;
--> statement-breakpoint

/* Benachrichtigungen aus Automatisierungen mit „auch an die Vertretung“ gehen bei Abwesenheit auch an die Vertretung */
CREATE OR REPLACE FUNCTION kraken_deputy_topic(p_topic text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_topic = ANY (ARRAY['leave.requested', 'leave.reported', 'leave.withdrawn', 'deadline', 'lead_followup',
                              'service_contract_end', 'service_contract_invoices', 'mail_failed', 'automation.work']);
$$;
--> statement-breakpoint

/* ───────────── Rollen ───────────── */

-- Prozessverantwortliche bauen jetzt Automatisierungen; ihre Regeln handeln mit ihren eigenen Rechten
UPDATE roles SET
  permissions = ARRAY(SELECT DISTINCT unnest(array_remove(array_remove(permissions, 'prozesse.edit'), 'prozesse.view')
    || ARRAY['automation.read', 'automation.create', 'automation.write', 'automation.delete', 'automation_run.read', 'notification.send', 'mail.send', 'notes.write']) ORDER BY 1),
  description = 'Automatisierungen anlegen und ändern (Einstellungen › Automatisierungen): Auslöser, Bedingungen und Aktionen ohne Programmierung. Eine Regel handelt mit den Rechten der Person, die zuletzt geändert hat, was sie tut – sie kann also nur, was diese Person auch darf. Webformulare richtet ein Administrator ein.'
  WHERE name = 'Prozessverantwortliche';
--> statement-breakpoint
-- übrige Rollen: Rechte des Prozess-Editors entfallen
UPDATE roles SET permissions = array_remove(array_remove(permissions, 'prozesse.edit'), 'prozesse.view')
  WHERE permissions && ARRAY['prozesse.edit', 'prozesse.view'];
--> statement-breakpoint
-- Dienstzugang: bleibt für Anbindungen über die API (API-Schlüssel), heißt aber nicht mehr nach Node-RED
UPDATE roles SET
  name = 'Dienstzugang (API)',
  description = 'Für Anbindungen über die API mit einem API-Schlüssel: liest Geschäftsdaten, Ereignisse und Abwesenheiten (ohne Diagnosen), schreibt Notizen, legt Leads und Tickets an, versendet E-Mails zu Datensätzen und Benachrichtigungen. Weitere Schreibrechte nur gezielt ergänzen.'
  WHERE name = 'Prozesse (Node-RED)' AND NOT EXISTS (SELECT 1 FROM roles WHERE name = 'Dienstzugang (API)');
--> statement-breakpoint

/* Hinweis an die Administratoren bestehender Installationen: Abläufe aus Node-RED laufen nicht mehr */
SELECT kraken_notify(
  ARRAY(SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
        WHERE u.active AND r.active AND '*' = ANY (r.permissions)),
  'Prozess-Editor (Node-RED) entfernt – jetzt Automatisierungen',
  'Abläufe aus Node-RED laufen nicht mehr. Regeln legen Sie jetzt unter Einstellungen › Automatisierungen an – ohne Programmierung, wie in Odoo Studio. '
    || 'Die mitgelieferten Abläufe gibt es als Beispielregeln (ausgeschaltet) im Vorlagenpaket „Automatisierungen: Beispiele“. '
    || 'Webformulare der Website (/prozesse/hook/…) funktionieren weiter, sobald eine eingeschaltete Regel „Webformular“ denselben Pfad hat. '
    || 'Den API-Schlüssel des Node-RED-Dienstzugangs bitte sperren, wenn ihn nichts anderes nutzt.',
  '/m/automation', 'system', NULL, NULL)
WHERE EXISTS (SELECT 1 FROM users);
