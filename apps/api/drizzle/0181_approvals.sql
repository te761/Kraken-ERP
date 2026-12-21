/* Freigaberegeln (wie in Odoo Studio): ein Knopf (z. B. „Bestellen“) braucht unter Bedingungen erst die Freigabe einer
   Rolle oder Person. Die API sperrt den Knopf ohne gültige Freigabe (core/approvals.ts); die Datenbank prüft hier, wer
   freigeben darf, das Vier-Augen-Prinzip und die erlaubten Übergänge einer Anfrage. */

CREATE TABLE approval_rules (
  id serial PRIMARY KEY,
  name varchar(200) NOT NULL,
  model varchar(50) NOT NULL,
  action varchar(60) NOT NULL,
  -- { conditions: [{ field, op, value }] } wie bei den Automatisierungen; leer = immer
  spec jsonb NOT NULL DEFAULT '{"conditions": []}'::jsonb,
  role_id integer REFERENCES roles(id),
  user_id integer REFERENCES users(id),
  four_eyes boolean NOT NULL DEFAULT true,
  notify boolean NOT NULL DEFAULT true,
  message text,
  sequence integer NOT NULL DEFAULT 10,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT approval_rules_approver_ck CHECK (role_id IS NOT NULL OR user_id IS NOT NULL),
  CONSTRAINT approval_rules_spec_ck CHECK (jsonb_typeof(spec -> 'conditions') = 'array')
);
--> statement-breakpoint
CREATE INDEX approval_rules_action_idx ON approval_rules (model, action) WHERE active;
--> statement-breakpoint
CREATE INDEX approval_rules_user_idx ON approval_rules (user_id);
--> statement-breakpoint

CREATE TABLE approval_requests (
  id serial PRIMARY KEY,
  rule_id integer NOT NULL REFERENCES approval_rules(id),
  model varchar(50) NOT NULL,
  record_id integer NOT NULL,
  action varchar(60) NOT NULL,
  record_name varchar(300) NOT NULL,
  action_label varchar(100) NOT NULL,
  company_id integer REFERENCES companies(id),
  state varchar(12) NOT NULL DEFAULT 'pending',
  note text,
  requested_by integer NOT NULL REFERENCES users(id),
  decided_by integer REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  /** Stand des Datensatzes bei der Freigabe: später geändert = Freigabe gilt nicht mehr */
  record_updated_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT approval_requests_state_ck CHECK (state IN ('pending', 'approved', 'rejected', 'withdrawn', 'used'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX approval_requests_open_uq ON approval_requests (rule_id, model, record_id, action) WHERE state = 'pending';
--> statement-breakpoint
CREATE INDEX approval_requests_record_idx ON approval_requests (model, record_id, action);
--> statement-breakpoint
CREATE INDEX approval_requests_state_idx ON approval_requests (state) WHERE state = 'pending';
--> statement-breakpoint

/* Darf diese Person nach der Regel freigeben? (die Person der Regel oder ein Mitglied ihrer Rolle) */
CREATE OR REPLACE FUNCTION kraken_is_approver(r approval_rules, uid integer) RETURNS boolean LANGUAGE sql STABLE AS $$
  -- nie NULL (sonst übersähe „IF NOT kraken_is_approver(…)“ eine fehlende Berechtigung)
  SELECT uid IS NOT NULL AND (r.user_id IS NOT DISTINCT FROM uid OR EXISTS (
    SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id
    WHERE ur.user_id = uid AND ur.role_id = r.role_id AND ro.active));
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION approval_rule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.name := btrim(coalesce(NEW.name, ''));
  IF NEW.name = '' THEN
    RAISE EXCEPTION 'Bitte einen Namen angeben' USING ERRCODE = 'KR400', HINT = 'name';
  END IF;
  IF NEW.role_id IS NULL AND NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'Wer gibt frei? Bitte eine Rolle oder eine Person wählen' USING ERRCODE = 'KR400', HINT = 'roleId';
  END IF;
  NEW.message := nullif(btrim(NEW.message), '');
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER approval_rule_guard BEFORE INSERT OR UPDATE ON approval_rules FOR EACH ROW EXECUTE FUNCTION approval_rule_guard();
--> statement-breakpoint

/* Rolle der Freigebenden: darf die Liste der Freigaben sehen (wird nicht wieder entzogen – vielleicht auch so vergeben) */
CREATE OR REPLACE FUNCTION approval_rule_role_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role_id IS NOT NULL THEN
    UPDATE roles SET permissions = ARRAY(SELECT DISTINCT p FROM unnest(permissions || ARRAY['approval_request.read']) p ORDER BY 1)
    WHERE id = NEW.role_id AND NOT ('approval_request.read' = ANY (permissions)) AND NOT ('*' = ANY (permissions));
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER approval_rule_role_read AFTER INSERT OR UPDATE OF role_id ON approval_rules FOR EACH ROW EXECUTE FUNCTION approval_rule_role_read();
--> statement-breakpoint

/* Anfrage: wer darf was, Vier-Augen-Prinzip, erlaubte Übergänge */
CREATE OR REPLACE FUNCTION approval_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r approval_rules;
BEGIN
  SELECT * INTO r FROM approval_rules WHERE id = NEW.rule_id;
  NEW.note := nullif(btrim(NEW.note), '');
  NEW.decision_note := nullif(btrim(NEW.decision_note), '');
  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'pending' THEN
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
      RETURN NEW;
    END IF;
    -- ohne Vier-Augen-Prinzip: wer freigeben darf, gibt beim Ausführen selbst frei
    IF NEW.state = 'approved' AND NOT r.four_eyes AND NEW.decided_by = NEW.requested_by AND kraken_is_approver(r, NEW.decided_by) THEN
      NEW.decided_at := now();
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Eine Freigabe beginnt als Anfrage' USING ERRCODE = 'KR400';
  END IF;

  IF NEW.rule_id IS DISTINCT FROM OLD.rule_id OR NEW.model IS DISTINCT FROM OLD.model OR NEW.record_id IS DISTINCT FROM OLD.record_id
     OR NEW.action IS DISTINCT FROM OLD.action OR NEW.requested_by IS DISTINCT FROM OLD.requested_by THEN
    RAISE EXCEPTION 'Eine Freigabe-Anfrage lässt sich nicht umhängen' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state = OLD.state THEN
    -- nichts Fachliches geändert (z. B. Zeitstempel); Entscheidung bleibt, wie sie ist
    IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
      RAISE EXCEPTION 'Die Entscheidung lässt sich nicht ändern' USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'pending' AND NEW.state IN ('approved', 'rejected') THEN
    IF NOT kraken_is_approver(r, NEW.decided_by) THEN
      RAISE EXCEPTION 'Freigeben oder ablehnen dürfen nur % (Regel „%“)',
        coalesce((SELECT 'Mitglieder der Rolle ' || name FROM roles WHERE id = r.role_id), '') ||
        CASE WHEN r.role_id IS NOT NULL AND r.user_id IS NOT NULL THEN ' und ' ELSE '' END ||
        coalesce((SELECT name FROM users WHERE id = r.user_id), ''), r.name USING ERRCODE = 'KR403';
    END IF;
    IF r.four_eyes AND NEW.decided_by = OLD.requested_by THEN
      RAISE EXCEPTION 'Vier-Augen-Prinzip: die eigene Anfrage gibt jemand anderes frei' USING ERRCODE = 'KR403';
    END IF;
    IF NEW.state = 'rejected' AND NEW.decision_note IS NULL THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'decisionNote';
    END IF;
    NEW.decided_at := now();
    RETURN NEW;
  END IF;
  IF OLD.state = 'pending' AND NEW.state = 'withdrawn' THEN
    IF NEW.decided_by IS DISTINCT FROM OLD.requested_by THEN
      RAISE EXCEPTION 'Zurückziehen kann nur, wer angefragt hat' USING ERRCODE = 'KR403';
    END IF;
    NEW.decided_at := now();
    RETURN NEW;
  END IF;
  IF OLD.state = 'approved' AND NEW.state = 'used' THEN
    NEW.used_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Diese Anfrage ist schon entschieden' USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER approval_request_guard BEFORE INSERT OR UPDATE ON approval_requests FOR EACH ROW EXECUTE FUNCTION approval_request_guard();
--> statement-breakpoint

/* Regeln geändert: laufende Server laden sie neu (wie eigene Felder) */
CREATE OR REPLACE FUNCTION approval_rules_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', 'approvals');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER approval_rules_changed AFTER INSERT OR UPDATE OR DELETE ON approval_rules FOR EACH STATEMENT EXECUTE FUNCTION approval_rules_changed();
