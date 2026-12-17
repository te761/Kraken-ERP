-- Datenschutz (DSGVO): Auskunft, Anonymisieren, Löschfristen.
--
-- Anonymisiert wird die Person, nicht die Belege: Rechnungen, Eingangsrechnungen, Zahlungen, Kontoumsätze, Angebote,
-- Aufträge und Bestellungen bleiben unverändert (Aufbewahrung nach HGB/AO). Vorher legt die API von gesendeten Angeboten,
-- Aufträgen und Bestellungen eine PDF-Kopie ab (purpose 'archive'), damit sie weiter bildgleich wiedergegeben werden können.
-- Die Löschfristen je Unternehmen bestimmen, wann Personen „fällig“ sind (Löschkonzept), und warnen beim Anonymisieren.

ALTER TABLE companies
  ADD COLUMN privacy_contact text,
  ADD COLUMN privacy_notice text,
  ADD COLUMN retention_vouchers_years smallint NOT NULL DEFAULT 8,
  ADD COLUMN retention_letters_years smallint NOT NULL DEFAULT 6,
  ADD COLUMN retention_staff_years smallint NOT NULL DEFAULT 6,
  ADD COLUMN retention_requests_years smallint NOT NULL DEFAULT 3;
--> statement-breakpoint
ALTER TABLE partners ADD COLUMN anonymized_at timestamptz;
--> statement-breakpoint
ALTER TABLE employees ADD COLUMN anonymized_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN anonymized_at timestamptz;
--> statement-breakpoint
ALTER TABLE leads ADD COLUMN anonymized_at timestamptz;
--> statement-breakpoint
ALTER TABLE tickets ADD COLUMN anonymized_at timestamptz;
--> statement-breakpoint

-- Nachweis (Art. 5 Abs. 2 DSGVO): wer wann eine Auskunft erstellt oder anonymisiert hat – ohne Namen, nur Nummern
CREATE TABLE privacy_log (
  id serial PRIMARY KEY,
  action varchar(20) NOT NULL CHECK (action IN ('export', 'anonymize')),
  model varchar(40),
  record_id integer,
  label varchar(200) NOT NULL,
  reason text,
  details text,
  user_id integer REFERENCES users(id),
  company_id integer REFERENCES companies(id),
  at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX privacy_log_at_idx ON privacy_log (at DESC);
--> statement-breakpoint
CREATE INDEX privacy_log_user_idx ON privacy_log (user_id);
--> statement-breakpoint
CREATE INDEX leads_email_lower_idx ON leads (lower(email)) WHERE email IS NOT NULL;
--> statement-breakpoint
CREATE INDEX tickets_contact_email_lower_idx ON tickets (lower(contact_email)) WHERE contact_email IS NOT NULL;
--> statement-breakpoint

-- Fristen prüfen
CREATE OR REPLACE FUNCTION company_retention_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.retention_vouchers_years NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Aufbewahrung Buchungsbelege: 1 bis 30 Jahre' USING ERRCODE = 'KR400', HINT = 'retentionVouchersYears';
  END IF;
  IF NEW.retention_letters_years NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Aufbewahrung Geschäftsbriefe: 1 bis 30 Jahre' USING ERRCODE = 'KR400', HINT = 'retentionLettersYears';
  END IF;
  IF NEW.retention_staff_years NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Aufbewahrung Personalunterlagen: 1 bis 30 Jahre' USING ERRCODE = 'KR400', HINT = 'retentionStaffYears';
  END IF;
  IF NEW.retention_requests_years NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Aufbewahrung Anfragen und Tickets: 1 bis 30 Jahre' USING ERRCODE = 'KR400', HINT = 'retentionRequestsYears';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER company_retention_check BEFORE INSERT OR UPDATE OF retention_vouchers_years, retention_letters_years, retention_staff_years, retention_requests_years
  ON companies FOR EACH ROW EXECUTE FUNCTION company_retention_check();
--> statement-breakpoint

-- Frist läuft mit dem Schluss des Kalenderjahres (§ 147 Abs. 4 AO, § 257 Abs. 5 HGB): Ende des Jahres + n Jahre
CREATE OR REPLACE FUNCTION kraken_retain_until(d date, years int) RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN d IS NULL THEN NULL ELSE make_date(extract(year FROM d)::int + years, 12, 31) END
$$;
--> statement-breakpoint

-- Bis wann müssen Unterlagen zu einer Person aufbewahrt werden? Spätester Beleg mit Begründung (oder keine Zeile)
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

-- Was steht dem Anonymisieren entgegen? Erster offener Vorgang als Text, sonst NULL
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

-- Spuren eines Datensatzes löschen: Notizen, Dateien, Benachrichtigungen; Verlauf und Ereignisse ohne Inhalte
CREATE OR REPLACE FUNCTION privacy_scrub_traces(p_model text, p_ids int[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN RETURN; END IF;
  DELETE FROM messages WHERE model = p_model AND record_id = ANY (p_ids);
  DELETE FROM attachments WHERE model = p_model AND record_id = ANY (p_ids);
  DELETE FROM notifications WHERE model = p_model AND record_id = ANY (p_ids);
  UPDATE audit_log SET changes = NULL WHERE model = p_model AND record_id = ANY (p_ids) AND changes IS NOT NULL;
  UPDATE events SET data = NULL WHERE model = p_model AND record_id = ANY (p_ids) AND data IS NOT NULL;
  UPDATE mail_outbox SET recipients = '(anonymisiert)', reply_to = NULL, subject = '(anonymisiert)', body = ''
    WHERE model = p_model AND record_id = ANY (p_ids);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION privacy_anonymize_lead(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  l leads;
BEGIN
  SELECT * INTO l FROM leads WHERE id = p_id FOR UPDATE;
  IF l.id IS NULL OR l.anonymized_at IS NOT NULL THEN RETURN; END IF;
  IF l.state = 'open' THEN
    RAISE EXCEPTION 'Anfrage % ist offen – erst abschließen', l.number USING ERRCODE = 'KR409';
  END IF;
  UPDATE leads SET
    name = 'Anonymisiert ' || l.number,
    contact_name = CASE WHEN l.partner_id IS NULL THEN 'Anonymisiert' END,
    company_name = CASE WHEN l.partner_id IS NULL AND l.customer_type = 'business' THEN 'Anonymisiert' END,
    email = NULL, phone = NULL, street = NULL, zip = NULL, city = NULL,
    description = NULL, lost_note = NULL, next_action = NULL, custom = '{}'::jsonb,
    active = false, anonymized_at = now(), updated_at = now(), updated_by = p_user
  WHERE id = p_id;
  PERFORM privacy_scrub_traces('lead', ARRAY[p_id]);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION privacy_anonymize_ticket(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t tickets;
BEGIN
  SELECT * INTO t FROM tickets WHERE id = p_id FOR UPDATE;
  IF t.id IS NULL OR t.anonymized_at IS NOT NULL THEN RETURN; END IF;
  IF t.state NOT IN ('solved', 'cancelled') THEN
    RAISE EXCEPTION 'Ticket % ist offen – erst lösen oder stornieren', t.number USING ERRCODE = 'KR409';
  END IF;
  UPDATE tickets SET
    name = 'Anonymisiert ' || t.number, description = NULL,
    -- ohne Kontakt und anfragende Person bleibt ein Platzhalter (ein Ticket braucht einen Ansprechpartner)
    contact_name = CASE WHEN t.partner_id IS NULL AND t.requester_id IS NULL THEN 'Anonymisiert' END,
    contact_email = NULL, contact_phone = NULL, reply_token = NULL, custom = '{}'::jsonb,
    anonymized_at = now(), updated_at = now(), updated_by = p_user
  WHERE id = p_id;
  PERFORM privacy_scrub_traces('ticket', ARRAY[p_id]);
END $$;
--> statement-breakpoint

-- Kontakt anonymisieren: Stammdaten, Bankverbindungen, Anfragen, Tickets, Baustellenanschriften, E-Mails, Notizen, Dateien
CREATE OR REPLACE FUNCTION privacy_anonymize_partner(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  p partners;
  v_open text;
  v_emails text[];
  v_id int;
  v_inbox int[];
BEGIN
  SELECT * INTO p FROM partners WHERE id = p_id FOR UPDATE;
  IF p.id IS NULL THEN
    RAISE EXCEPTION 'Kontakt nicht gefunden' USING ERRCODE = 'KR400';
  END IF;
  IF p.anonymized_at IS NOT NULL THEN
    RAISE EXCEPTION '% ist schon anonymisiert', p.name USING ERRCODE = 'KR409';
  END IF;
  v_open := privacy_open_business('partner', p_id);
  IF v_open IS NOT NULL THEN
    RAISE EXCEPTION '%: Anonymisieren erst ohne offene Vorgänge – %', p.name, v_open USING ERRCODE = 'KR409';
  END IF;
  v_emails := array_remove(ARRAY[lower(nullif(btrim(p.email), '')), lower(nullif(btrim(p.invoice_email), ''))], NULL);

  -- Anfragen und Tickets des Kontakts und solche ohne Kontakt mit seiner E-Mail-Adresse
  FOR v_id IN SELECT id FROM leads WHERE anonymized_at IS NULL AND (partner_id = p_id OR (partner_id IS NULL AND lower(email) = ANY (v_emails))) LOOP
    PERFORM privacy_anonymize_lead(v_id, p_user);
  END LOOP;
  FOR v_id IN SELECT id FROM tickets WHERE anonymized_at IS NULL
      AND (partner_id = p_id OR (partner_id IS NULL AND requester_id IS NULL AND lower(contact_email) = ANY (v_emails))) LOOP
    PERFORM privacy_anonymize_ticket(v_id, p_user);
  END LOOP;

  UPDATE partners SET
    name = 'Anonymisiert ' || coalesce(p.ref, '#' || p.id),
    function = NULL, street = NULL, street2 = NULL, zip = NULL, city = NULL,
    email = NULL, phone = NULL, mobile = NULL, website = NULL, vat_id = NULL, notes = NULL,
    invoice_email = NULL, buyer_reference = NULL, tax_office = NULL, tax_number = NULL,
    payment_method = 'transfer', mandate_ref = NULL, mandate_date = NULL, mandate_bank_id = NULL, mandate_last_used = NULL,
    custom = '{}'::jsonb, odoo_ref = NULL,
    active = false, anonymized_at = now(), updated_at = now(), updated_by = p_user
  WHERE id = p_id;
  DELETE FROM partner_banks WHERE partner_id = p_id;

  -- Anschriften der Baustellen und Anlagen (bei Privatkunden die Wohnanschrift)
  UPDATE projects SET street = NULL, zip = NULL, city = NULL, lat = NULL, lng = NULL, updated_at = now(), updated_by = p_user
    WHERE partner_id = p_id AND (street IS NOT NULL OR zip IS NOT NULL OR city IS NOT NULL OR lat IS NOT NULL);
  UPDATE service_contracts SET site_street = NULL, site_zip = NULL, site_city = NULL, updated_at = now(), updated_by = p_user
    WHERE partner_id = p_id AND (site_street IS NOT NULL OR site_zip IS NOT NULL OR site_city IS NOT NULL);
  UPDATE devices SET site_street = NULL, site_zip = NULL, site_city = NULL, updated_at = now(), updated_by = p_user
    WHERE partner_id = p_id AND (site_street IS NOT NULL OR site_zip IS NOT NULL OR site_city IS NOT NULL);

  -- E-Mails: ausgehende an die Person, eingegangene von ihr (außer Belege: Eingangsrechnungen per E-Mail bleiben)
  IF cardinality(v_emails) > 0 THEN
    UPDATE mail_outbox SET recipients = '(anonymisiert)', reply_to = NULL, subject = '(anonymisiert)', body = ''
      WHERE EXISTS (SELECT 1 FROM unnest(v_emails) e WHERE lower(recipients) LIKE '%' || e || '%');
    v_inbox := ARRAY(SELECT m.id FROM inbox_messages m
      WHERE lower(substring(m.mail_from FROM '[^<\s]+@[^>\s]+')) = ANY (v_emails)
        AND NOT EXISTS (SELECT 1 FROM vendor_bills b WHERE b.inbox_message_id = m.id));
    UPDATE inbox_messages SET mail_from = '(anonymisiert)', subject = '(anonymisiert)', note = NULL, updated_at = now(), updated_by = p_user
      WHERE id = ANY (v_inbox);
    PERFORM privacy_scrub_traces('inbox_message', v_inbox);
  END IF;

  PERFORM privacy_scrub_traces('partner', ARRAY[p_id]);
END $$;
--> statement-breakpoint

-- Mitarbeiter anonymisieren (nach dem Austritt): Stammdaten, Vorsorgekartei, Benutzerkonto, Notizen, Dateien
CREATE OR REPLACE FUNCTION privacy_anonymize_employee(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  v_open text;
  v_checks int[];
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

CREATE OR REPLACE FUNCTION privacy_anonymize_user(p_id int, p_user int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_id = p_user THEN
    RAISE EXCEPTION 'Das eigene Benutzerkonto lässt sich nicht anonymisieren' USING ERRCODE = 'KR409';
  END IF;
  UPDATE users SET
    name = 'Ehemaliger Benutzer ' || id, login = 'anonym-' || id, password_hash = NULL,
    notify_email = NULL, external_id = NULL, auth_provider_id = NULL,
    totp_secret_enc = NULL, totp_enabled_at = NULL, totp_pending_enc = NULL, totp_last_step = NULL, totp_recovery = NULL,
    active = false, sessions_valid_from = now(), anonymized_at = now(), updated_at = now(), updated_by = p_user
  WHERE id = p_id AND anonymized_at IS NULL;
  DELETE FROM api_keys WHERE user_id = p_id;
  DELETE FROM notifications WHERE user_id = p_id;
  -- interne Anliegen (Meine Tickets): Kontaktangaben aus dem Benutzer
  UPDATE tickets SET contact_name = NULL, contact_email = NULL, contact_phone = NULL, updated_at = now(), updated_by = p_user
    WHERE requester_id = p_id AND (contact_name IS NOT NULL OR contact_email IS NOT NULL OR contact_phone IS NOT NULL);
  PERFORM privacy_scrub_traces('user', ARRAY[p_id]);
END $$;
--> statement-breakpoint

-- Anonymisiert bleibt anonymisiert: nicht wieder aktivieren, keine personenbezogenen Angaben mehr eintragen
-- (Argumente: geschützte Spalten; technische wie Urlaubskonto, Mandat zuletzt genutzt oder Sitzungen bleiben änderbar)
CREATE OR REPLACE FUNCTION privacy_anonymized_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  col text;
BEGIN
  IF NEW.anonymized_at IS NULL OR coalesce((n ->> 'active')::boolean, false) THEN
    RAISE EXCEPTION 'Der Datensatz ist anonymisiert (Datenschutz) und lässt sich nicht wieder aktivieren' USING ERRCODE = 'KR409', HINT = 'active';
  END IF;
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF n -> col IS DISTINCT FROM o -> col THEN
      RAISE EXCEPTION 'Der Datensatz ist anonymisiert (Datenschutz) – personenbezogene Angaben lassen sich nicht mehr eintragen'
        USING ERRCODE = 'KR409', HINT = lower(left(col, 1)) || substr(replace(initcap(replace(col, '_', ' ')), ' ', ''), 2);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER privacy_anonymized_guard BEFORE UPDATE ON partners FOR EACH ROW WHEN (OLD.anonymized_at IS NOT NULL)
  EXECUTE FUNCTION privacy_anonymized_guard('name', 'function', 'parent_id', 'street', 'street2', 'zip', 'city', 'email', 'phone', 'mobile', 'website',
    'vat_id', 'notes', 'invoice_email', 'buyer_reference', 'tax_office', 'tax_number', 'mandate_ref', 'mandate_date', 'mandate_bank_id', 'custom');
--> statement-breakpoint
CREATE TRIGGER privacy_anonymized_guard BEFORE UPDATE ON employees FOR EACH ROW WHEN (OLD.anonymized_at IS NOT NULL)
  EXECUTE FUNCTION privacy_anonymized_guard('first_name', 'last_name', 'job_title', 'work_email', 'work_phone', 'mobile', 'private_street',
    'private_house_number', 'private_zip', 'private_city', 'birthday', 'notes', 'badge', 'custom', 'user_id');
--> statement-breakpoint
CREATE TRIGGER privacy_anonymized_guard BEFORE UPDATE ON users FOR EACH ROW WHEN (OLD.anonymized_at IS NOT NULL)
  EXECUTE FUNCTION privacy_anonymized_guard('name', 'login', 'password_hash', 'notify_email', 'external_id', 'auth_provider_id', 'totp_secret_enc');
--> statement-breakpoint
CREATE TRIGGER privacy_anonymized_guard BEFORE UPDATE ON leads FOR EACH ROW WHEN (OLD.anonymized_at IS NOT NULL)
  EXECUTE FUNCTION privacy_anonymized_guard('name', 'partner_id', 'contact_name', 'company_name', 'email', 'phone', 'street', 'zip', 'city',
    'description', 'lost_note', 'next_action', 'custom');
--> statement-breakpoint
CREATE TRIGGER privacy_anonymized_guard BEFORE UPDATE ON tickets FOR EACH ROW WHEN (OLD.anonymized_at IS NOT NULL)
  EXECUTE FUNCTION privacy_anonymized_guard('name', 'description', 'partner_id', 'requester_id', 'contact_name', 'contact_email', 'contact_phone',
    'reply_token', 'custom');
--> statement-breakpoint

-- Anonymisierte Kontakte nicht für neue Vorgänge verwenden (Rechnungen und Gutschriften bleiben möglich, z. B. Storno)
CREATE OR REPLACE FUNCTION privacy_partner_use_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.partner_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id)
     AND EXISTS (SELECT 1 FROM partners WHERE id = NEW.partner_id AND anonymized_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Der Kontakt ist anonymisiert (Datenschutz) und lässt sich nicht mehr verwenden' USING ERRCODE = 'KR400', HINT = 'partnerId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON sale_orders FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON purchase_orders FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON leads FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON tickets FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON projects FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint
CREATE TRIGGER privacy_partner_use BEFORE INSERT OR UPDATE OF partner_id ON service_contracts FOR EACH ROW EXECUTE FUNCTION privacy_partner_use_guard();
--> statement-breakpoint

-- Archivkopien (vor dem Anonymisieren abgelegt) sind wie archivierte Rechnungen unveränderlich
CREATE OR REPLACE FUNCTION attachment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a_model text := CASE WHEN TG_OP = 'DELETE' THEN OLD.model ELSE NEW.model END;
  a_record int := CASE WHEN TG_OP = 'DELETE' THEN OLD.record_id ELSE NEW.record_id END;
BEGIN
  IF a_model = 'work_report' AND EXISTS (SELECT 1 FROM work_reports WHERE id = a_record AND state = 'signed') THEN
    RAISE EXCEPTION 'Der Bericht ist unterschrieben und gesperrt' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.model = 'invoice' AND OLD.purpose IN ('invoice_pdf', 'xrechnung') THEN
    RAISE EXCEPTION 'Archivierte Rechnungsbelege können nicht geändert oder gelöscht werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.purpose = 'archive' THEN
    RAISE EXCEPTION 'Archivkopien von Belegen können nicht geändert oder gelöscht werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Fällig zum Anonymisieren (Löschkonzept): Fristen abgelaufen, nichts mehr offen
CREATE OR REPLACE FUNCTION privacy_due() RETURNS TABLE (model text, record_id int, label text, until date, reason text, company_id int) LANGUAGE sql STABLE AS $$
  -- ehemalige Mitarbeiter
  SELECT 'employee', e.id, e.full_name::text, r.until, r.reason, e.company_id
    FROM employees e
    JOIN LATERAL privacy_retention('employee', e.id) r ON true
    WHERE e.anonymized_at IS NULL AND e.exit_date < current_date AND r.until < current_date
  UNION ALL
  -- Personen (keine Firmen): Unterlagen abgelaufen und seit der Frist für Anfragen nicht mehr geändert
  SELECT 'partner', p.id, p.name::text, greatest(r.until, kraken_retain_until(p.updated_at::date, coalesce(c.retention_requests_years, 3))),
         coalesce(r.reason, 'zuletzt geändert am ' || to_char(p.updated_at, 'DD.MM.YYYY')), p.company_id
    FROM partners p
    LEFT JOIN companies c ON c.id = p.company_id
    LEFT JOIN LATERAL privacy_retention('partner', p.id) r ON true
    WHERE p.anonymized_at IS NULL AND NOT p.is_company
      AND kraken_retain_until(p.updated_at::date, coalesce(c.retention_requests_years, 3)) < current_date
      AND (r.until IS NULL OR r.until < current_date)
      AND privacy_open_business('partner', p.id) IS NULL
  UNION ALL
  -- Anfragen ohne Kontakt
  SELECT 'lead', l.id, l.number || ' ' || coalesce(l.contact_name, l.company_name, ''), r.until, r.reason, l.company_id
    FROM leads l
    JOIN LATERAL privacy_retention('lead', l.id) r ON true
    WHERE l.anonymized_at IS NULL AND l.partner_id IS NULL AND l.state <> 'open' AND r.until < current_date
  UNION ALL
  -- Tickets ohne Kontakt (nicht die internen Anliegen von Benutzern)
  SELECT 'ticket', t.id, t.number || ' ' || coalesce(t.contact_name, t.contact_email, ''), r.until, r.reason, t.company_id
    FROM tickets t
    JOIN LATERAL privacy_retention('ticket', t.id) r ON true
    WHERE t.anonymized_at IS NULL AND t.partner_id IS NULL AND t.requester_id IS NULL AND r.until < current_date
$$;
--> statement-breakpoint

-- Erinnerung (monatlich, aus dem API-Job): je Unternehmen eine Nachricht an alle mit „privacy.manage“ und Administratoren
CREATE OR REPLACE FUNCTION privacy_remind() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  g record;
  n int := 0;
BEGIN
  FOR g IN
    SELECT d.company_id, count(*)::int AS cnt,
           count(*) FILTER (WHERE d.model = 'employee')::int AS employees,
           count(*) FILTER (WHERE d.model = 'partner')::int AS partners,
           count(*) FILTER (WHERE d.model IN ('lead', 'ticket'))::int AS requests
    FROM privacy_due() d GROUP BY d.company_id
  LOOP
    PERFORM kraken_notify(kraken_users_with('privacy.manage', g.company_id) || kraken_users_with('*', g.company_id),
      'Datenschutz: ' || g.cnt || CASE WHEN g.cnt = 1 THEN ' Person' ELSE ' Personen' END || ' zum Anonymisieren',
      'Aufbewahrungsfristen abgelaufen, nichts mehr offen: '
        || concat_ws(', ', CASE WHEN g.employees > 0 THEN g.employees || ' ehemalige Mitarbeiter' END,
                           CASE WHEN g.partners > 0 THEN g.partners || ' Kontakte' END,
                           CASE WHEN g.requests > 0 THEN g.requests || ' Anfragen/Tickets' END)
        || '. Prüfen und anonymisieren unter Einstellungen › Datenschutz.',
      '/einstellungen/datenschutz', 'privacy', NULL, NULL);
    n := n + g.cnt;
  END LOOP;
  RETURN n;
END $$;
