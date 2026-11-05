/*
 * Benachrichtigungen: in der App (Glocke) und/oder per E-Mail – jeder Benutzer wählt selbst (users.notify_channel).
 * kraken_notify() legt sie an (eine Zeile je Empfänger); der Mail-Ausgang der API verschickt die offenen E-Mails
 * und wird über pg_notify('kraken_mail') geweckt. Abwesenheiten benachrichtigen von sich aus;
 * weitere Anlässe baut man in Node-RED (Baustein „Kraken-Benachrichtigung“).
 */

ALTER TABLE users ADD CONSTRAINT users_notify_ck CHECK (notify_channel IN ('app', 'email', 'both') AND (notify_email IS NULL OR notify_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'));
--> statement-breakpoint
ALTER TABLE notifications ADD CONSTRAINT notifications_mail_ck CHECK (email_state IN ('none', 'pending', 'sent', 'failed', 'skipped'));
--> statement-breakpoint
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;
--> statement-breakpoint

-- Zahl deutsch, ohne überflüssige Nachkommastelle: 5 / 0,5 / 12,5
CREATE OR REPLACE FUNCTION kraken_de_num(x numeric) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT replace(rtrim(rtrim(to_char(x, 'FM9999990.0'), '0'), '.'), '.', ',')
$$;
--> statement-breakpoint

-- Aktive Benutzer mit einem Recht (ausdrücklich in einer Rolle, nicht über Vollzugriff), die das Unternehmen sehen
CREATE OR REPLACE FUNCTION kraken_users_with(p_perm text, p_company int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT u.id), '{}')
  FROM users u
  JOIN user_roles ur ON ur.user_id = u.id
  JOIN roles r ON r.id = ur.role_id AND r.active
  WHERE u.active AND p_perm = ANY (r.permissions)
    AND (p_company IS NULL OR u.company_id = p_company OR EXISTS (SELECT 1 FROM user_companies uc WHERE uc.user_id = u.id AND uc.company_id = p_company))
$$;
--> statement-breakpoint

-- Benachrichtigen: je Empfänger eine Zeile; E-Mail je nach Einstellung des Benutzers. Rückgabe: Anzahl Empfänger.
CREATE OR REPLACE FUNCTION kraken_notify(p_users int[], p_title text, p_body text, p_url text, p_topic text, p_model text, p_record int)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  n int;
BEGIN
  INSERT INTO notifications (user_id, title, body, url, topic, model, record_id, email_state, email_next_at)
  SELECT u.id, left(p_title, 200), p_body, left(p_url, 300), p_topic, p_model, p_record,
         CASE WHEN u.notify_channel = 'app' THEN 'none' ELSE 'pending' END,
         CASE WHEN u.notify_channel = 'app' THEN NULL ELSE now() END
  FROM users u
  WHERE u.id = ANY (p_users) AND u.active;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF EXISTS (SELECT 1 FROM users WHERE id = ANY (p_users) AND active AND notify_channel <> 'app') THEN
    PERFORM pg_notify('kraken_mail', '');
  END IF;
  RETURN n;
END $$;
--> statement-breakpoint

/* ───────────── Abwesenheiten ───────────── */

-- Wer über einen Antrag entscheidet: eingetragene/r Genehmiger/in, sonst Personal (leave.approve), sonst Administratoren
CREATE OR REPLACE FUNCTION leave_deciders(p_approver int, p_company int) RETURNS int[] LANGUAGE plpgsql STABLE AS $$
DECLARE
  r int[];
BEGIN
  IF p_approver IS NOT NULL THEN RETURN ARRAY[p_approver]; END IF;
  r := kraken_users_with('leave.approve', p_company);
  IF cardinality(r) = 0 THEN r := kraken_users_with('*', p_company); END IF;
  RETURN r;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION leave_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  lt leave_types;
  actor int := coalesce(NEW.updated_by, NEW.created_by);
  who int[];
  what text;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  SELECT * INTO lt FROM leave_types WHERE id = NEW.type_id;
  what := NEW.name || ' (' || kraken_de_num(NEW.days) || CASE WHEN NEW.days = 1 THEN ' Arbeitstag)' ELSE ' Arbeitstage)' END;

  IF TG_OP = 'INSERT' AND NEW.state = 'requested' THEN
    who := array_remove(leave_deciders(NEW.approver_id, NEW.company_id), actor);
    PERFORM kraken_notify(who, lt.name || '-Antrag von ' || e.full_name,
      what || coalesce(E'\nBemerkung: ' || NEW.note, '') || E'\nBitte genehmigen oder ablehnen.',
      '/urlaub', 'leave.requested', 'leave', NEW.id);

  ELSIF TG_OP = 'INSERT' AND NEW.state = 'approved' THEN
    -- ohne Genehmigung (z. B. Krankmeldung): Vorgesetzte/Personal wissen lassen, wer fehlt
    who := array_remove(leave_deciders(NEW.approver_id, NEW.company_id), actor);
    PERFORM kraken_notify(who, CASE lt.kind WHEN 'sick' THEN 'Krankmeldung: ' WHEN 'child_sick' THEN 'Kind krank: ' ELSE lt.name || ': ' END || e.full_name,
      what || CASE WHEN NEW.certificate_required THEN E'\nNachweis (AU) nötig.' ELSE '' END,
      '/m/leave/' || NEW.id, 'leave.reported', 'leave', NEW.id);

  ELSIF TG_OP = 'UPDATE' AND NEW.state <> OLD.state THEN
    IF NEW.state IN ('approved', 'rejected') THEN
      who := array_remove(ARRAY[e.user_id], actor);
      PERFORM kraken_notify(who,
        lt.name || CASE NEW.state WHEN 'approved' THEN ' genehmigt' ELSE ' abgelehnt' END,
        what || CASE WHEN NEW.state = 'rejected' THEN coalesce(E'\nGrund: ' || NEW.reject_reason, '') ELSE '' END
             || coalesce(E'\nEntschieden von ' || (SELECT name FROM users WHERE id = NEW.decided_by), ''),
        '/urlaub', 'leave.' || NEW.state, 'leave', NEW.id);
    ELSIF NEW.state = 'cancelled' THEN
      IF actor IS NOT DISTINCT FROM e.user_id THEN
        -- vom Mitarbeiter zurückgezogen → Entscheider
        who := array_remove(leave_deciders(NEW.approver_id, NEW.company_id), actor);
        PERFORM kraken_notify(who, e.full_name || ' hat zurückgezogen: ' || lt.name, what, '/m/leave/' || NEW.id, 'leave.withdrawn', 'leave', NEW.id);
      ELSE
        who := array_remove(ARRAY[e.user_id], actor);
        PERFORM kraken_notify(who, lt.name || ' storniert', what || coalesce(E'\nStorniert von ' || (SELECT name FROM users WHERE id = actor), ''),
          '/urlaub', 'leave.cancelled', 'leave', NEW.id);
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER leave_notify AFTER INSERT OR UPDATE OF state ON leaves FOR EACH ROW EXECUTE FUNCTION leave_notify();
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['notification.send']) ORDER BY 1)
WHERE name = 'Prozesse (Node-RED)';
