/* Abnahme und Mängel (Gewährleistung): Mit der Abnahme wird die Vergütung fällig (§ 641 BGB), die Gefahr geht über und
   die Verjährung der Mängelansprüche beginnt (§ 634a BGB: 5 Jahre bei Bauwerken; § 13 Abs. 4 VOB/B: 4 Jahre).
   - acceptances  Abnahme je Auftrag (oder Projekt): förmlich, Teilabnahme, fiktiv (§ 640 Abs. 2 BGB) oder durch
                  schlüssiges Verhalten; Vertragsgrundlage VOB/B oder BGB, Vorbehalte (bekannte Mängel, Vertragsstrafe),
                  Teilnehmer, Unterschrift; Gewährleistung bis = Abnahme + Jahre
   - defects      Mangel: bei der Abnahme, in der Gewährleistung oder während der Ausführung; Frist, Verantwortliche,
                  Nachunternehmer (Rückgriff), Beseitigung und deren Abnahme; Verjährung je Mangel (VOB/B § 13 Abs. 5 Nr. 1)
   Wirkung der Abnahme: Sicherheitseinbehalte der Rechnungen zum Auftrag laufen ab der Abnahme (nur verlängert, nie
   verkürzt; auch für später gebuchte Rechnungen), Bürgschaften bekommen ein Rückgabedatum (Vertragserfüllung: Abnahme,
   Mängelansprüche: Ende der Sicherheit), sofern noch keines eingetragen ist. */

CREATE TABLE acceptances (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  name varchar(200),
  sale_order_id integer REFERENCES sale_orders(id),
  project_id integer REFERENCES projects(id),
  partner_id integer NOT NULL REFERENCES partners(id),
  kind varchar(12) NOT NULL DEFAULT 'formal',
  basis varchar(4) NOT NULL DEFAULT 'vob',
  warranty_years smallint NOT NULL,
  scope text,
  state varchar(10) NOT NULL DEFAULT 'draft',
  requested_on date,
  deadline date,
  appointment_at timestamptz,
  location varchar(200),
  accepted_on date,
  refused_on date,
  refusal_reason text,
  reservations text,
  penalty_reserved boolean NOT NULL DEFAULT false,
  customer_representative varchar(150),
  our_representative varchar(150),
  participants text,
  signed_by varchar(150),
  signed_at timestamptz,
  warranty_end date,
  open_defects integer NOT NULL DEFAULT 0,
  notified_deadline date,
  notified_warranty date,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT acceptances_kind_ck CHECK (kind IN ('formal', 'partial', 'fictitious', 'implied')),
  CONSTRAINT acceptances_basis_ck CHECK (basis IN ('vob', 'bgb')),
  CONSTRAINT acceptances_years_ck CHECK (warranty_years BETWEEN 1 AND 30),
  CONSTRAINT acceptances_state_ck CHECK (state IN ('draft', 'requested', 'accepted', 'refused'))
);
--> statement-breakpoint
CREATE INDEX acceptances_order_idx ON acceptances (sale_order_id);
--> statement-breakpoint
CREATE INDEX acceptances_project_idx ON acceptances (project_id);
--> statement-breakpoint
CREATE INDEX acceptances_partner_idx ON acceptances (partner_id);
--> statement-breakpoint
CREATE INDEX acceptances_open_idx ON acceptances (deadline) WHERE state = 'requested' AND active;
--> statement-breakpoint

CREATE TABLE defects (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  title varchar(200) NOT NULL,
  description text,
  location varchar(200),
  acceptance_id integer REFERENCES acceptances(id),
  sale_order_id integer REFERENCES sale_orders(id),
  project_id integer REFERENCES projects(id),
  partner_id integer REFERENCES partners(id),
  phase varchar(12) NOT NULL DEFAULT 'execution',
  essential boolean NOT NULL DEFAULT false,
  reported_on date NOT NULL,
  reported_by varchar(150),
  due_date date,
  responsible_user_id integer REFERENCES users(id),
  subcontractor_id integer REFERENCES partners(id),
  state varchar(12) NOT NULL DEFAULT 'open',
  fixed_on date,
  fix_note text,
  closed_on date,
  rejection_reason text,
  cost numeric(14, 2),
  warranty_until date,
  notified_due date,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT defects_phase_ck CHECK (phase IN ('execution', 'acceptance', 'warranty', 'late')),
  CONSTRAINT defects_state_ck CHECK (state IN ('open', 'in_progress', 'fixed', 'closed', 'rejected')),
  CONSTRAINT defects_cost_ck CHECK (cost IS NULL OR cost >= 0)
);
--> statement-breakpoint
CREATE INDEX defects_acceptance_idx ON defects (acceptance_id);
--> statement-breakpoint
CREATE INDEX defects_order_idx ON defects (sale_order_id);
--> statement-breakpoint
CREATE INDEX defects_project_idx ON defects (project_id);
--> statement-breakpoint
CREATE INDEX defects_partner_idx ON defects (partner_id);
--> statement-breakpoint
CREATE INDEX defects_subcontractor_idx ON defects (subcontractor_id);
--> statement-breakpoint
CREATE INDEX defects_open_idx ON defects (due_date) WHERE state IN ('open', 'in_progress') AND active;
--> statement-breakpoint

INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES
  ('acceptance', 'Abnahme', 'ABN-', 5, 1),
  ('defect', 'Mangel', 'MG-', 5, 1)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* ───────────── Abnahme ───────────── */

CREATE OR REPLACE FUNCTION acceptance_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_today date := kraken_local_day(now());
  v_partner int;
  v_project int;
  v_company int;
  v_state text;
  v_number text;
BEGIN
  -- Abgenommen: nur noch Notizen, Zähler, Erinnerungen und Archiv (bzw. Anonymisieren des Kunden)
  IF TG_OP = 'UPDATE' AND OLD.state = 'accepted' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['notes', 'open_defects', 'notified_deadline', 'notified_warranty', 'active', 'updated_at', 'updated_by'])
       AND NOT EXISTS (SELECT 1 FROM partners p WHERE p.id = OLD.partner_id AND p.anonymized_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Die Abnahme % ist erfasst und lässt sich nicht mehr ändern – bei einem Fehler archivieren und neu erfassen', OLD.number
        USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;

  -- Kunde, Projekt und Unternehmen kommen vom Auftrag (sonst vom Projekt)
  IF NEW.sale_order_id IS NOT NULL THEN
    SELECT o.partner_id, o.project_id, o.company_id, o.state, o.number INTO v_partner, v_project, v_company, v_state, v_number
      FROM sale_orders o WHERE o.id = NEW.sale_order_id;
    IF v_state NOT IN ('confirmed', 'done') AND (TG_OP = 'INSERT' OR NEW.sale_order_id IS DISTINCT FROM OLD.sale_order_id) THEN
      RAISE EXCEPTION 'Der Auftrag % ist nicht beauftragt – abgenommen werden nur beauftragte Leistungen', v_number
        USING ERRCODE = 'KR400', HINT = 'saleOrderId';
    END IF;
    NEW.partner_id := v_partner;
    NEW.project_id := coalesce(NEW.project_id, v_project);
    NEW.company_id := coalesce(v_company, NEW.company_id);
  ELSIF NEW.project_id IS NOT NULL THEN
    SELECT p.partner_id, p.company_id INTO v_partner, v_company FROM projects p WHERE p.id = NEW.project_id;
    NEW.partner_id := coalesce(NEW.partner_id, v_partner);
    NEW.company_id := coalesce(v_company, NEW.company_id);
  END IF;
  IF NEW.partner_id IS NULL THEN
    RAISE EXCEPTION 'Bitte den Kunden angeben (oder einen Auftrag bzw. ein Projekt mit Auftraggeber)' USING ERRCODE = 'KR400', HINT = 'partnerId';
  END IF;

  -- Gewährleistung: VOB/B 4 Jahre (§ 13 Abs. 4), BGB 5 Jahre bei Bauwerken (§ 634a Abs. 1 Nr. 2); andere Frist eintragbar
  IF TG_OP = 'UPDATE' AND NEW.basis IS DISTINCT FROM OLD.basis AND NEW.warranty_years IS NOT DISTINCT FROM OLD.warranty_years THEN
    NEW.warranty_years := NULL;
  END IF;
  NEW.warranty_years := coalesce(NEW.warranty_years, CASE NEW.basis WHEN 'vob' THEN 4 ELSE 5 END);

  -- Abnahme verlangt: Datum und Frist (Standard 12 Werktage = 14 Tage, § 12 Abs. 1 VOB/B)
  IF NEW.state = 'requested' THEN
    NEW.requested_on := coalesce(NEW.requested_on, v_today);
    NEW.deadline := coalesce(NEW.deadline, NEW.requested_on + 14);
  END IF;
  IF NEW.requested_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Aufforderung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'requestedOn';
  END IF;
  IF NEW.deadline < NEW.requested_on THEN
    RAISE EXCEPTION 'Die Frist endet vor der Aufforderung' USING ERRCODE = 'KR400', HINT = 'deadline';
  END IF;

  IF NEW.state = 'accepted' THEN
    -- fiktive Abnahme (§ 640 Abs. 2 BGB): Abnahme mit Frist verlangt, Frist abgelaufen, nicht unter Angabe von Mängeln verweigert
    IF NEW.kind = 'fictitious' THEN
      IF TG_OP = 'INSERT' OR OLD.state <> 'requested' OR NEW.deadline IS NULL THEN
        RAISE EXCEPTION 'Fiktive Abnahme nur, wenn die Abnahme mit Frist verlangt wurde („Abnahme verlangen“) und der Kunde nicht unter Angabe von Mängeln verweigert hat'
          USING ERRCODE = 'KR400', HINT = 'kind';
      END IF;
      IF NEW.deadline >= v_today THEN
        RAISE EXCEPTION 'Die Frist zur Abnahme läuft noch bis % – fiktiv abgenommen ist erst danach', to_char(NEW.deadline, 'DD.MM.YYYY')
          USING ERRCODE = 'KR400', HINT = 'kind';
      END IF;
      -- die Abnahme gilt mit Ablauf der Frist als erklärt
      NEW.accepted_on := NEW.deadline;
    END IF;
    NEW.accepted_on := coalesce(NEW.accepted_on, v_today);
    IF NEW.accepted_on > v_today THEN
      RAISE EXCEPTION 'Das Datum der Abnahme liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'acceptedOn';
    END IF;
    NEW.warranty_end := (NEW.accepted_on + make_interval(years => NEW.warranty_years))::date;
  ELSE
    NEW.accepted_on := NULL;
    NEW.warranty_end := NULL;
    NEW.signed_by := NULL;
    NEW.signed_at := NULL;
  END IF;

  IF NEW.state = 'refused' THEN
    NEW.refused_on := coalesce(NEW.refused_on, v_today);
    IF NEW.refused_on > v_today THEN
      RAISE EXCEPTION 'Das Datum der Verweigerung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'refusedOn';
    END IF;
    IF nullif(btrim(coalesce(NEW.refusal_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Bitte eintragen, welche Mängel der Kunde nennt – eine Verweigerung ohne Mangel verhindert die fiktive Abnahme nicht (§ 640 Abs. 2 BGB)'
        USING ERRCODE = 'KR400', HINT = 'refusalReason';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER acceptance_logic BEFORE INSERT OR UPDATE ON acceptances FOR EACH ROW EXECUTE FUNCTION acceptance_logic();
--> statement-breakpoint

-- Wie lange die Sicherheit für Mängelansprüche läuft: vereinbarte Jahre (Auftrag, sonst Kunde), sonst die Gewährleistung
CREATE OR REPLACE FUNCTION acceptance_security_until(p_order int, p_accepted date, p_years int) RETURNS date LANGUAGE sql STABLE AS $$
  SELECT (p_accepted + make_interval(years => coalesce(o.retention_years, p.retention_years, p_years)))::date
    FROM sale_orders o JOIN partners p ON p.id = o.partner_id WHERE o.id = p_order
$$;
--> statement-breakpoint

-- Abgenommen: offene Mängel ins Protokoll, Einbehalte der gebuchten Rechnungen laufen ab der Abnahme (nur länger),
-- Bürgschaften bekommen ihr Rückgabedatum
CREATE OR REPLACE FUNCTION acceptance_effects() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_until date;
BEGIN
  IF NEW.state <> 'accepted' OR NOT NEW.active OR (TG_OP = 'UPDATE' AND OLD.state = 'accepted') THEN
    RETURN NULL;
  END IF;
  -- bekannte, noch offene Mängel gehören ins Protokoll – vorbehalten, sonst gehen die Rechte verloren (§ 640 Abs. 3 BGB)
  IF NEW.kind <> 'partial' THEN
    UPDATE defects SET acceptance_id = NEW.id
      WHERE acceptance_id IS NULL AND active AND state IN ('open', 'in_progress', 'fixed')
        AND ((NEW.sale_order_id IS NOT NULL AND sale_order_id = NEW.sale_order_id)
          OR (NEW.sale_order_id IS NULL AND NEW.project_id IS NOT NULL AND sale_order_id IS NULL AND project_id = NEW.project_id));
  END IF;
  IF NEW.sale_order_id IS NULL THEN RETURN NULL; END IF;
  v_until := acceptance_security_until(NEW.sale_order_id, NEW.accepted_on, NEW.warranty_years);
  UPDATE invoices SET retention_until = v_until, updated_at = now()
    WHERE order_id = NEW.sale_order_id AND state IN ('posted', 'paid') AND retention_amount > 0 AND retention_released_on IS NULL
      AND retention_until < v_until;
  -- Teilabnahme: Bürgschaften erst mit der (Schluss-)Abnahme
  IF NEW.kind <> 'partial' THEN
    UPDATE guarantees SET return_due = CASE kind WHEN 'performance' THEN NEW.accepted_on ELSE v_until END, updated_at = now()
      WHERE sale_order_id = NEW.sale_order_id AND direction = 'given' AND state = 'active' AND active AND return_due IS NULL
        AND kind IN ('performance', 'warranty');
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER acceptance_effects AFTER INSERT OR UPDATE OF state ON acceptances FOR EACH ROW EXECUTE FUNCTION acceptance_effects();
--> statement-breakpoint

-- Später gebuchte Rechnungen zum abgenommenen Auftrag: Einbehalt ebenfalls ab der Abnahme (läuft nach invoice_guard,
-- der den Einbehalt berechnet – BEFORE-Trigger feuern in alphabetischer Reihenfolge)
CREATE OR REPLACE FUNCTION retention_after_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_until date;
BEGIN
  IF NEW.order_id IS NULL OR NEW.retention_amount = 0 THEN RETURN NEW; END IF;
  SELECT max(acceptance_security_until(a.sale_order_id, a.accepted_on, a.warranty_years)) INTO v_until
    FROM acceptances a WHERE a.sale_order_id = NEW.order_id AND a.state = 'accepted' AND a.active;
  IF v_until > NEW.retention_until THEN
    NEW.retention_until := v_until;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER retention_after_acceptance BEFORE UPDATE OF state ON invoices FOR EACH ROW
  WHEN (OLD.state = 'draft' AND NEW.state = 'posted') EXECUTE FUNCTION retention_after_acceptance();
--> statement-breakpoint

/* ───────────── Mangel ───────────── */

CREATE OR REPLACE FUNCTION defect_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_today date := kraken_local_day(now());
  v_partner int;
  v_project int;
  v_company int;
  v_order int;
  v_acc_state text;
  v_acc_on date;
  v_wend date;
  v_basis text;
BEGIN
  -- Bezug: Abnahme → Auftrag → Projekt bestimmen Kunde und Unternehmen
  IF NEW.acceptance_id IS NOT NULL THEN
    SELECT a.sale_order_id, a.project_id, a.partner_id, a.company_id INTO v_order, v_project, v_partner, v_company
      FROM acceptances a WHERE a.id = NEW.acceptance_id;
    NEW.sale_order_id := v_order;
    NEW.project_id := coalesce(v_project, NEW.project_id);
    NEW.partner_id := v_partner;
    NEW.company_id := coalesce(v_company, NEW.company_id);
  ELSIF NEW.sale_order_id IS NOT NULL THEN
    SELECT o.partner_id, o.project_id, o.company_id INTO v_partner, v_project, v_company FROM sale_orders o WHERE o.id = NEW.sale_order_id;
    NEW.partner_id := v_partner;
    NEW.project_id := coalesce(NEW.project_id, v_project);
    NEW.company_id := coalesce(v_company, NEW.company_id);
  ELSIF NEW.project_id IS NOT NULL THEN
    SELECT p.partner_id, p.company_id INTO v_partner, v_company FROM projects p WHERE p.id = NEW.project_id;
    NEW.partner_id := coalesce(NEW.partner_id, v_partner);
    NEW.company_id := coalesce(v_company, NEW.company_id);
  END IF;

  NEW.reported_on := coalesce(NEW.reported_on, v_today);
  IF NEW.reported_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Meldung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'reportedOn';
  END IF;
  IF NEW.due_date < NEW.reported_on THEN
    RAISE EXCEPTION 'Die Frist endet vor der Meldung' USING ERRCODE = 'KR400', HINT = 'dueDate';
  END IF;

  -- nach der Abnahme gemeldet: der zuletzt abgenommenen Abnahme des Auftrags (bzw. des Projekts ohne Auftrag) zuordnen
  IF NEW.acceptance_id IS NULL AND NEW.sale_order_id IS NOT NULL THEN
    SELECT a.id INTO NEW.acceptance_id FROM acceptances a
      WHERE a.sale_order_id = NEW.sale_order_id AND a.state = 'accepted' AND a.active AND a.accepted_on <= NEW.reported_on
      ORDER BY a.accepted_on DESC, a.id DESC LIMIT 1;
  ELSIF NEW.acceptance_id IS NULL AND NEW.project_id IS NOT NULL THEN
    SELECT a.id INTO NEW.acceptance_id FROM acceptances a
      WHERE a.project_id = NEW.project_id AND a.sale_order_id IS NULL AND a.state = 'accepted' AND a.active AND a.accepted_on <= NEW.reported_on
      ORDER BY a.accepted_on DESC, a.id DESC LIMIT 1;
  END IF;

  -- Verantwortlich: Standard ist die Projektleitung
  IF TG_OP = 'INSERT' AND NEW.responsible_user_id IS NULL AND NEW.project_id IS NOT NULL THEN
    SELECT e.user_id INTO NEW.responsible_user_id FROM projects p JOIN employees e ON e.id = p.manager_id WHERE p.id = NEW.project_id;
  END IF;

  -- Status: Daten passend zum Stand
  IF NEW.state IN ('open', 'in_progress') THEN
    NEW.fixed_on := NULL;
    NEW.closed_on := NULL;
  ELSIF NEW.state = 'fixed' THEN
    NEW.fixed_on := coalesce(NEW.fixed_on, v_today);
    NEW.closed_on := NULL;
  ELSIF NEW.state = 'closed' THEN
    NEW.closed_on := coalesce(NEW.closed_on, v_today);
    NEW.fixed_on := coalesce(NEW.fixed_on, NEW.closed_on);
  ELSE
    NEW.closed_on := coalesce(NEW.closed_on, v_today);
    NEW.fixed_on := NULL;
    IF nullif(btrim(coalesce(NEW.rejection_reason, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Bitte begründen, warum kein Mangel vorliegt (z. B. Verschleiß, Fremdeinwirkung, vereinbarte Ausführung)'
        USING ERRCODE = 'KR400', HINT = 'rejectionReason';
    END IF;
  END IF;
  IF NEW.fixed_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Beseitigung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'fixedOn';
  END IF;
  IF NEW.fixed_on < NEW.reported_on THEN
    RAISE EXCEPTION 'Die Beseitigung liegt vor der Meldung' USING ERRCODE = 'KR400', HINT = 'fixedOn';
  END IF;
  IF NEW.closed_on > v_today THEN
    RAISE EXCEPTION 'Das Datum der Abnahme der Beseitigung liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'closedOn';
  END IF;
  IF NEW.closed_on < coalesce(NEW.fixed_on, NEW.reported_on) THEN
    RAISE EXCEPTION 'Erledigt vor der Beseitigung bzw. Meldung?' USING ERRCODE = 'KR400', HINT = 'closedOn';
  END IF;

  -- Phase und Verjährung des Mangels
  IF NEW.acceptance_id IS NULL THEN
    NEW.phase := 'execution';
    NEW.warranty_until := NULL;
  ELSE
    SELECT a.state, a.accepted_on, a.warranty_end, a.basis INTO v_acc_state, v_acc_on, v_wend, v_basis FROM acceptances a WHERE a.id = NEW.acceptance_id;
    NEW.phase := CASE WHEN v_acc_state <> 'accepted' OR NEW.reported_on <= v_acc_on THEN 'acceptance'
                      WHEN NEW.reported_on > v_wend THEN 'late'
                      ELSE 'warranty' END;
    -- VOB/B § 13 Abs. 5 Nr. 1: gerügter Mangel verjährt 2 Jahre nach der schriftlichen Rüge, die Beseitigung 2 Jahre nach
    -- deren Abnahme – jeweils nicht vor Ende der Gewährleistung. BGB: Ende der Gewährleistung (Hemmung § 203 BGB von Hand)
    NEW.warranty_until := CASE
      WHEN v_acc_state <> 'accepted' OR NEW.phase = 'late' THEN NULL
      WHEN v_basis = 'vob' AND NEW.state = 'closed' THEN greatest(v_wend, (NEW.closed_on + interval '2 years')::date)
      WHEN v_basis = 'vob' AND NEW.state <> 'rejected' AND NEW.phase = 'warranty' THEN greatest(v_wend, (NEW.reported_on + interval '2 years')::date)
      ELSE v_wend END;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER defect_logic BEFORE INSERT OR UPDATE ON defects FOR EACH ROW EXECUTE FUNCTION defect_logic();
--> statement-breakpoint

-- offene Mängel je Abnahme (offen, in Arbeit, behoben – noch nicht abgenommen)
CREATE OR REPLACE FUNCTION acceptance_defects_refresh(p_acceptance int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  n int;
BEGIN
  IF p_acceptance IS NULL THEN RETURN; END IF;
  SELECT count(*) INTO n FROM defects WHERE acceptance_id = p_acceptance AND active AND state IN ('open', 'in_progress', 'fixed');
  UPDATE acceptances SET open_defects = n WHERE id = p_acceptance AND open_defects <> n;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION defect_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM acceptance_defects_refresh(OLD.acceptance_id); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.acceptance_id IS DISTINCT FROM OLD.acceptance_id OR NEW.state <> OLD.state OR NEW.active <> OLD.active) THEN
    PERFORM acceptance_defects_refresh(NEW.acceptance_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER defect_refresh AFTER INSERT OR UPDATE OR DELETE ON defects FOR EACH ROW EXECUTE FUNCTION defect_refresh();
--> statement-breakpoint

-- Abnahme geändert (z. B. abgenommen, archiviert): Phase und Verjährung der Mängel neu rechnen
CREATE OR REPLACE FUNCTION acceptance_defects_recalc() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE defects SET updated_at = updated_at WHERE acceptance_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER acceptance_defects_recalc AFTER UPDATE OF state, accepted_on, warranty_years, basis, sale_order_id, project_id ON acceptances FOR EACH ROW
  EXECUTE FUNCTION acceptance_defects_recalc();
--> statement-breakpoint

/* ───────────── Erinnerungen (täglich) ───────────── */

CREATE OR REPLACE FUNCTION defect_remind() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
  v_users int[];
BEGIN
  -- Mängel mit abgelaufener Frist: an die Verantwortlichen (sonst an alle, die Mängel erfassen), einmal je Frist
  FOR r IN SELECT d.id, d.number, d.title, d.due_date, d.responsible_user_id, d.company_id, p.name AS customer, s.name AS sub
           FROM defects d LEFT JOIN partners p ON p.id = d.partner_id LEFT JOIN partners s ON s.id = d.subcontractor_id
           WHERE d.active AND d.state IN ('open', 'in_progress') AND d.due_date < v_today AND d.notified_due IS DISTINCT FROM d.due_date LOOP
    v_users := CASE WHEN r.responsible_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = r.responsible_user_id AND u.active)
                    THEN ARRAY[r.responsible_user_id] ELSE kraken_users_with('defect.create', r.company_id) END;
    PERFORM kraken_notify(v_users, 'Mangel überfällig: ' || r.number || ' – ' || r.title,
      concat_ws(' · ', 'Frist war der ' || to_char(r.due_date, 'DD.MM.YYYY'), r.customer,
                CASE WHEN r.sub IS NOT NULL THEN 'Nachunternehmer: ' || r.sub END),
      '/m/defect/' || r.id, 'projects', 'defect', r.id);
    UPDATE defects SET notified_due = r.due_date WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- Frist zur Abnahme abgelaufen: fiktive Abnahme erfassen oder Verweigerung mit Mängeln
  FOR r IN SELECT a.id, a.number, a.deadline, a.company_id, p.name AS customer
           FROM acceptances a JOIN partners p ON p.id = a.partner_id
           WHERE a.active AND a.state = 'requested' AND a.deadline < v_today AND a.notified_deadline IS DISTINCT FROM a.deadline LOOP
    PERFORM kraken_notify(kraken_users_with('acceptance.write', r.company_id), 'Frist zur Abnahme abgelaufen: ' || r.number || ' – ' || r.customer,
      'Die Frist bis ' || to_char(r.deadline, 'DD.MM.YYYY') || ' ist verstrichen. Hat der Kunde die Abnahme nicht unter Angabe von Mängeln verweigert, '
        || 'gilt die Leistung als abgenommen (§ 640 Abs. 2 BGB): „Abnahme erfassen“ mit Art „Fiktive Abnahme“. Sonst „Abnahme verweigert“ mit den genannten Mängeln.',
      '/m/acceptance/' || r.id, 'projects', 'acceptance', r.id);
    UPDATE acceptances SET notified_deadline = r.deadline WHERE id = r.id;
    n := n + 1;
  END LOOP;

  -- Gewährleistung endet in 90 Tagen, aber es sind noch Mängel offen
  FOR r IN SELECT a.id, a.number, a.warranty_end, a.open_defects, a.company_id, p.name AS customer
           FROM acceptances a JOIN partners p ON p.id = a.partner_id
           WHERE a.active AND a.state = 'accepted' AND a.open_defects > 0 AND a.warranty_end BETWEEN v_today AND v_today + 90
             AND a.notified_warranty IS DISTINCT FROM a.warranty_end LOOP
    PERFORM kraken_notify(kraken_users_with('acceptance.write', r.company_id), 'Gewährleistung endet mit offenen Mängeln: ' || r.number || ' – ' || r.customer,
      r.open_defects || CASE WHEN r.open_defects = 1 THEN ' Mangel ist' ELSE ' Mängel sind' END || ' noch offen, die Gewährleistung endet am '
        || to_char(r.warranty_end, 'DD.MM.YYYY') || '. Bitte beseitigen und abnehmen lassen – sonst gibt der Kunde Einbehalt und Bürgschaft nicht frei.',
      '/m/acceptance/' || r.id, 'projects', 'acceptance', r.id);
    UPDATE acceptances SET notified_warranty = r.warranty_end WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON acceptances FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('acceptance');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON defects FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('defect');
--> statement-breakpoint

/* ───────────── Datenschutz ───────────── */

-- anonymisierte Kontakte nicht für neue Abnahmen und Mängel verwenden
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON acceptances FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON defects FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint

-- Kontakt anonymisiert: Namen der Beteiligten, Unterschriften, Notizen und Dateien der Abnahmen und Mängel entfernen
CREATE OR REPLACE FUNCTION acceptance_partner_anonymized() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_acc int[] := ARRAY(SELECT id FROM acceptances WHERE partner_id = NEW.id);
  v_def int[] := ARRAY(SELECT id FROM defects WHERE partner_id = NEW.id);
BEGIN
  UPDATE acceptances SET customer_representative = NULL, participants = NULL, signed_by = NULL, location = NULL, notes = NULL,
                         updated_at = now(), updated_by = NEW.updated_by
    WHERE id = ANY (v_acc);
  UPDATE defects SET reported_by = NULL, notes = NULL, updated_at = now(), updated_by = NEW.updated_by WHERE id = ANY (v_def);
  PERFORM privacy_scrub_traces('acceptance', v_acc);
  PERFORM privacy_scrub_traces('defect', v_def);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER acceptance_partner_anonymized AFTER UPDATE OF anonymized_at ON partners FOR EACH ROW
  WHEN (OLD.anonymized_at IS NULL AND NEW.anonymized_at IS NOT NULL) EXECUTE FUNCTION acceptance_partner_anonymized();
--> statement-breakpoint

-- Aufbewahrung: Abnahmeprotokolle und Aufforderungen sind Geschäftsbriefe (wie 0168, ergänzt um Abnahmen)
CREATE OR REPLACE FUNCTION privacy_retention(p_model text, p_id int) RETURNS TABLE (until date, reason text) LANGUAGE sql STABLE AS $$
  SELECT x.until, x.reason FROM (
    -- Kontakt: Buchungsbelege
    SELECT kraken_retain_until(coalesce(i.invoice_date, i.posted_at::date, i.created_at::date), coalesce(c.retention_vouchers_years, 8)),
           CASE WHEN i.kind = 'credit_note' THEN 'Gutschrift ' ELSE 'Rechnung ' END || coalesce(i.number, '#' || i.id)
      FROM invoices i LEFT JOIN companies c ON c.id = i.company_id
      WHERE p_model = 'partner' AND i.partner_id = p_id AND i.state <> 'draft'
    UNION ALL
    SELECT kraken_retain_until(coalesce(b.invoice_date, b.received_date, b.created_at::date), coalesce(c.retention_vouchers_years, 8)),
           'Eingangsrechnung ' || coalesce(b.vendor_ref, b.number, '#' || b.id)
      FROM vendor_bills b LEFT JOIN companies c ON c.id = b.company_id
      WHERE p_model = 'partner' AND b.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(l.booking_date, coalesce(c.retention_vouchers_years, 8)), 'Kontoumsatz vom ' || to_char(l.booking_date, 'DD.MM.YYYY')
      FROM bank_statement_lines l LEFT JOIN companies c ON c.id = l.company_id
      WHERE p_model = 'partner' AND l.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(coalesce(r.execution_date, l.created_at::date), coalesce(c.retention_vouchers_years, 8)), 'Lastschrift ' || r.number
      FROM debit_run_lines l JOIN debit_runs r ON r.id = l.run_id LEFT JOIN companies c ON c.id = l.company_id
      WHERE p_model = 'partner' AND l.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(coalesce(r.execution_date, l.created_at::date), coalesce(c.retention_vouchers_years, 8)), 'Zahlungslauf ' || r.number
      FROM payment_run_lines l JOIN payment_runs r ON r.id = l.run_id LEFT JOIN companies c ON c.id = l.company_id
      WHERE p_model = 'partner' AND l.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(t.period, coalesce(c.retention_vouchers_years, 8)), 'Bauabzugsteuer ' || t.name
      FROM construction_tax_returns t LEFT JOIN companies c ON c.id = t.company_id
      WHERE p_model = 'partner' AND t.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(coalesce(x.valid_until, x.valid_from, x.created_at::date), coalesce(c.retention_vouchers_years, 8)), 'Freistellungsbescheinigung'
      FROM tax_exemptions x JOIN partners p ON p.id = x.partner_id LEFT JOIN companies c ON c.id = p.company_id
      WHERE p_model = 'partner' AND x.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(coalesce(m.period_end, m.created_at::date), coalesce(c.retention_vouchers_years, 8)), 'Aufmaß ' || coalesce(m.number, '#' || m.id)
      FROM measurements m LEFT JOIN companies c ON c.id = m.company_id
      WHERE p_model = 'partner' AND m.partner_id = p_id AND m.state <> 'draft'
    -- Kontakt: Geschäftsbriefe
    UNION ALL
    SELECT kraken_retain_until(coalesce(o.date, o.created_at::date), coalesce(c.retention_letters_years, 6)), 'Angebot/Auftrag ' || coalesce(o.number, '#' || o.id)
      FROM sale_orders o LEFT JOIN companies c ON c.id = o.company_id
      WHERE p_model = 'partner' AND o.partner_id = p_id AND o.state <> 'draft'
    UNION ALL
    SELECT kraken_retain_until(coalesce(o.date, o.created_at::date), coalesce(c.retention_letters_years, 6)), 'Bestellung ' || coalesce(o.number, '#' || o.id)
      FROM purchase_orders o LEFT JOIN companies c ON c.id = o.company_id
      WHERE p_model = 'partner' AND o.partner_id = p_id AND o.state IN ('sent', 'received', 'cancelled')
    UNION ALL
    SELECT kraken_retain_until(coalesce(s.end_date, s.start_date, s.created_at::date), coalesce(c.retention_letters_years, 6)), 'Servicevertrag ' || s.number
      FROM service_contracts s LEFT JOIN companies c ON c.id = s.company_id
      WHERE p_model = 'partner' AND s.partner_id = p_id AND s.state <> 'draft'
    UNION ALL
    SELECT kraken_retain_until(coalesce(g.returned_on, g.expires_on, g.issued_on, g.created_at::date), coalesce(c.retention_letters_years, 6)), 'Bürgschaft ' || g.number
      FROM guarantees g LEFT JOIN companies c ON c.id = g.company_id
      WHERE p_model = 'partner' AND g.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(a.date, coalesce(c.retention_letters_years, 6)), 'Unfallbericht ' || a.number
      FROM vehicle_accidents a LEFT JOIN companies c ON c.id = a.company_id
      WHERE p_model = 'partner' AND a.partner_id = p_id
    UNION ALL
    SELECT kraken_retain_until(coalesce(a.accepted_on, a.refused_on, a.requested_on, a.created_at::date), coalesce(c.retention_letters_years, 6)), 'Abnahme ' || a.number
      FROM acceptances a LEFT JOIN companies c ON c.id = a.company_id
      WHERE p_model = 'partner' AND a.partner_id = p_id AND a.state <> 'draft'
    -- Kontakt: Anfragen und Tickets
    UNION ALL
    SELECT kraken_retain_until(coalesce(l.closed_at, l.updated_at)::date, coalesce(c.retention_requests_years, 3)), 'Anfrage ' || l.number
      FROM leads l LEFT JOIN companies c ON c.id = l.company_id
      WHERE p_model = 'partner' AND l.partner_id = p_id AND l.state <> 'open'
    UNION ALL
    SELECT kraken_retain_until(coalesce(t.solved_at, t.updated_at)::date, coalesce(c.retention_requests_years, 3)), 'Ticket ' || t.number
      FROM tickets t LEFT JOIN companies c ON c.id = t.company_id
      WHERE p_model = 'partner' AND t.partner_id = p_id AND t.state IN ('solved', 'cancelled')

    -- Mitarbeiter: Personalunterlagen ab Austritt, Spesen als Buchungsbelege
    UNION ALL
    SELECT kraken_retain_until(e.exit_date, coalesce(c.retention_staff_years, 6)), 'Austritt am ' || to_char(e.exit_date, 'DD.MM.YYYY')
      FROM employees e LEFT JOIN companies c ON c.id = e.company_id
      WHERE p_model = 'employee' AND e.id = p_id AND e.exit_date IS NOT NULL
    UNION ALL
    SELECT kraken_retain_until(x.day, coalesce(c.retention_vouchers_years, 8)), 'Spesen vom ' || to_char(x.day, 'DD.MM.YYYY')
      FROM expenses x LEFT JOIN companies c ON c.id = x.company_id
      WHERE p_model = 'employee' AND x.employee_id = p_id AND x.state <> 'draft'
    UNION ALL
    SELECT kraken_retain_until(coalesce(x.decided_at::date, x.created_at::date), coalesce(c.retention_vouchers_years, 8)), 'Spesenvorschuss ' || x.name
      FROM expense_advances x LEFT JOIN companies c ON c.id = x.company_id
      WHERE p_model = 'employee' AND x.employee_id = p_id
    UNION ALL
    SELECT kraken_retain_until(x.month, coalesce(c.retention_staff_years, 6)), 'Überstundenauszahlung ' || to_char(x.month, 'MM/YYYY')
      FROM overtime_payouts x LEFT JOIN companies c ON c.id = x.company_id
      WHERE p_model = 'employee' AND x.employee_id = p_id

    -- Anfrage ohne Kontakt
    UNION ALL
    SELECT kraken_retain_until(coalesce(l.closed_at, l.updated_at)::date, coalesce(c.retention_requests_years, 3)), 'Anfrage ' || l.number
      FROM leads l LEFT JOIN companies c ON c.id = l.company_id
      WHERE p_model = 'lead' AND l.id = p_id AND l.state <> 'open'
    UNION ALL
    SELECT kraken_retain_until(coalesce(o.date, o.created_at::date), coalesce(c.retention_letters_years, 6)), 'Angebot ' || coalesce(o.number, '#' || o.id)
      FROM sale_orders o LEFT JOIN companies c ON c.id = o.company_id
      WHERE p_model = 'lead' AND o.lead_id = p_id AND o.state <> 'draft'
    -- Ticket ohne Kontakt
    UNION ALL
    SELECT kraken_retain_until(coalesce(t.solved_at, t.updated_at)::date, coalesce(c.retention_requests_years, 3)), 'Ticket ' || t.number
      FROM tickets t LEFT JOIN companies c ON c.id = t.company_id
      WHERE p_model = 'ticket' AND t.id = p_id AND t.state IN ('solved', 'cancelled')
  ) x (until, reason)
  WHERE x.until IS NOT NULL
  ORDER BY x.until DESC, x.reason
  LIMIT 1
$$;
--> statement-breakpoint

-- Offene Vorgänge: laufende Gewährleistung und offene Mängel verhindern das Anonymisieren (wie 0168, ergänzt)
CREATE OR REPLACE FUNCTION privacy_open_business(p_model text, p_id int) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  v text;
  v_emails text[];
BEGIN
  IF p_model = 'partner' THEN
    SELECT array_remove(ARRAY[lower(nullif(btrim(email), '')), lower(nullif(btrim(invoice_email), ''))], NULL) INTO v_emails FROM partners WHERE id = p_id;
    SELECT CASE WHEN i.state = 'draft' THEN 'Rechnungsentwurf' ELSE 'Rechnung ' || i.number || ' ist nicht bezahlt' END INTO v
      FROM invoices i WHERE i.partner_id = p_id AND i.active AND (i.state = 'draft' OR (i.state = 'posted' AND i.amount_residual > 0)) LIMIT 1;
    IF v IS NULL THEN
      SELECT 'Sicherheitseinbehalt aus Rechnung ' || i.number INTO v FROM invoices i WHERE i.partner_id = p_id AND i.retention_held > 0 LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Eingangsrechnung ' || coalesce(b.vendor_ref, b.number, '#' || b.id) || ' ist nicht bezahlt' INTO v
        FROM vendor_bills b WHERE b.partner_id = p_id AND b.active AND (b.state IN ('draft', 'approved') OR b.retention_held > 0) LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT CASE o.state WHEN 'confirmed' THEN 'Auftrag ' ELSE 'Angebot ' END || coalesce(o.number, '#' || o.id) || ' ist offen' INTO v
        FROM sale_orders o WHERE o.partner_id = p_id AND o.active AND o.state IN ('draft', 'sent', 'confirmed') LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Bestellung ' || coalesce(o.number, '#' || o.id) || ' ist offen' INTO v
        FROM purchase_orders o WHERE o.partner_id = p_id AND o.active AND o.state IN ('draft', 'to_approve', 'approved', 'sent') LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Servicevertrag ' || s.number || ' läuft' INTO v FROM service_contracts s WHERE s.partner_id = p_id AND s.active AND s.state IN ('draft', 'active', 'notice') LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Projekt ' || coalesce(x.code, x.name) || ' ist nicht abgeschlossen' INTO v FROM projects x WHERE x.partner_id = p_id AND x.active AND x.state IN ('offer', 'active', 'paused') LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Bürgschaft ' || g.number || ' ist aktiv' INTO v FROM guarantees g WHERE g.partner_id = p_id AND g.state = 'active' LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Gewährleistung aus Abnahme ' || a.number || ' läuft bis ' || to_char(a.warranty_end, 'DD.MM.YYYY') INTO v
        FROM acceptances a WHERE a.partner_id = p_id AND a.active AND a.state = 'accepted' AND a.warranty_end >= current_date
        ORDER BY a.warranty_end DESC LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Mangel ' || d.number || ' ist offen' INTO v FROM defects d
        WHERE (d.partner_id = p_id OR d.subcontractor_id = p_id) AND d.active AND d.state IN ('open', 'in_progress', 'fixed') LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Bauabzugsteuer ' || t.name || ' ist nicht bezahlt' INTO v FROM construction_tax_returns t WHERE t.partner_id = p_id AND t.active AND t.state <> 'paid' LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Anfrage ' || l.number || ' ist offen' INTO v FROM leads l
        WHERE l.state = 'open' AND l.active AND (l.partner_id = p_id OR (l.partner_id IS NULL AND lower(l.email) = ANY (v_emails))) LIMIT 1;
    END IF;
    IF v IS NULL THEN
      SELECT 'Ticket ' || t.number || ' ist offen' INTO v FROM tickets t
        WHERE t.state NOT IN ('solved', 'cancelled') AND (t.partner_id = p_id OR (t.partner_id IS NULL AND t.requester_id IS NULL AND lower(t.contact_email) = ANY (v_emails))) LIMIT 1;
    END IF;
    RETURN v;
  ELSIF p_model = 'employee' THEN
    SELECT CASE WHEN e.exit_date IS NULL THEN 'noch beschäftigt – erst das Austrittsdatum eintragen'
                WHEN e.exit_date >= current_date THEN 'noch beschäftigt bis ' || to_char(e.exit_date, 'DD.MM.YYYY') END INTO v
      FROM employees e WHERE e.id = p_id;
    RETURN v;
  ELSIF p_model = 'lead' THEN
    SELECT 'Anfrage ' || l.number || ' ist offen' INTO v FROM leads l WHERE l.id = p_id AND l.state = 'open';
    RETURN v;
  ELSIF p_model = 'ticket' THEN
    SELECT 'Ticket ' || t.number || ' ist offen' INTO v FROM tickets t WHERE t.id = p_id AND t.state NOT IN ('solved', 'cancelled');
    RETURN v;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

-- Disposition (Projektleitung) und Faktura (Schlussrechnung, Sicherheiten): Abnahmen; Disposition auch Mängel
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'acceptance.read', 'acceptance.create', 'acceptance.write', 'defect.read', 'defect.create', 'defect.write']) ORDER BY 1)
  WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['acceptance.read', 'acceptance.create', 'acceptance.write', 'defect.read']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
-- Monteure sehen und bearbeiten die ihnen zugewiesenen Mängel („behoben“ melden)
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['defect.read', 'defect.write']) ORDER BY 1)
  WHERE name = 'Monteur';
--> statement-breakpoint
-- Kundendienst nimmt Mängelanzeigen auf
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['defect.read', 'defect.create', 'acceptance.read']) ORDER BY 1)
  WHERE name = 'Tickets bearbeiten';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['acceptance.read', 'defect.read']) ORDER BY 1)
  WHERE name IN ('Vertrieb', 'Einkauf', 'Nur Lesen', 'Prozesse (Node-RED)');
