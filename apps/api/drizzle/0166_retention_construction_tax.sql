/* Sicherheitseinbehalt, Bürgschaften und Steuerabzug bei Bauleistungen (§§ 48–48d EStG).

   Sicherheitseinbehalt (Ausgangs- und Eingangsrechnungen)
   - Prozentsatz und Gewährleistung (Jahre) am Kontakt, am Auftrag bzw. an der Bestellung; die Rechnung übernimmt ihn
   - beim Buchen bzw. Freigeben: Betrag = Prozentsatz vom Bruttobetrag, fällig am Ende der Gewährleistung
   - retention_held (berechnet): noch einbehalten, solange nicht freigegeben – höchstens, was offen ist
   - amount_due (berechnet): offen ohne Einbehalt – das mahnen wir, ziehen wir ein bzw. überweisen wir
   - amount_residual bleibt der ganze offene Betrag (Forderung bzw. Verbindlichkeit besteht weiter)
   - freigegeben von Hand („Einbehalt freigeben“) oder abgelöst durch eine Bürgschaft (guarantees)

   Steuerabzug bei Bauleistungen (Eingangsrechnungen mit „Bauleistung“)
   - je Zahlung tax_withheld: 15 % der Gegenleistung (Zahlung + Abzug) – gleicht die Rechnung aus, ohne Geld an den Lieferanten
   - kein Abzug mit gültiger Freistellungsbescheinigung (tax_exemptions) oder unter der Freigrenze (companies.construction_tax_limit)
     – das entscheidet die Anwendung beim Zahlen (billing/construction-tax.ts), die Datenbank prüft nur die 15 %
   - construction_tax_returns: Anmeldung je Lieferant (Leistender) und Monat, von der Datenbank aus den Zahlungen geführt;
     fällig am 10. des Folgemonats; nach der Anmeldung geänderte Beträge markieren sie als zu berichtigen
   - bei Ausgangsrechnungen: Zahlungsrest „Bauabzugsteuer“ (der Kunde hat 15 % einbehalten) */

ALTER TABLE companies
  ADD COLUMN construction_tax_limit numeric(14,2) NOT NULL DEFAULT 5000,
  ADD COLUMN datev_construction_tax_account varchar(9),
  ADD CONSTRAINT companies_construction_tax_limit_ck CHECK (construction_tax_limit >= 0);
--> statement-breakpoint
ALTER TABLE partners
  ADD COLUMN retention_percent numeric(5,2),
  ADD COLUMN retention_years smallint,
  ADD COLUMN construction_services boolean NOT NULL DEFAULT false,
  ADD COLUMN tax_office varchar(100),
  ADD COLUMN tax_number varchar(30),
  ADD CONSTRAINT partners_retention_ck CHECK ((retention_percent IS NULL OR (retention_percent > 0 AND retention_percent <= 20))
    AND (retention_years IS NULL OR retention_years BETWEEN 1 AND 10));
--> statement-breakpoint
ALTER TABLE sale_orders
  ADD COLUMN retention_percent numeric(5,2),
  ADD COLUMN retention_years smallint,
  ADD CONSTRAINT sale_orders_retention_ck CHECK ((retention_percent IS NULL OR (retention_percent > 0 AND retention_percent <= 20))
    AND (retention_years IS NULL OR retention_years BETWEEN 1 AND 10));
--> statement-breakpoint
ALTER TABLE purchase_orders
  ADD COLUMN retention_percent numeric(5,2),
  ADD COLUMN retention_years smallint,
  ADD CONSTRAINT purchase_orders_retention_ck CHECK ((retention_percent IS NULL OR (retention_percent > 0 AND retention_percent <= 20))
    AND (retention_years IS NULL OR retention_years BETWEEN 1 AND 10));
--> statement-breakpoint

/* Bürgschaften: gestellte (unsere Bank bürgt gegenüber dem Kunden, Aval) und erhaltene (vom Nachunternehmer) */
CREATE TABLE guarantees (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  direction varchar(10) NOT NULL,
  kind varchar(20) NOT NULL DEFAULT 'warranty',
  partner_id integer NOT NULL REFERENCES partners(id),
  guarantor varchar(200),
  guarantor_ref varchar(100),
  amount numeric(14,2) NOT NULL,
  issued_on date,
  expires_on date,
  return_due date,
  project_id integer REFERENCES projects(id),
  sale_order_id integer REFERENCES sale_orders(id),
  purchase_order_id integer REFERENCES purchase_orders(id),
  state varchar(10) NOT NULL DEFAULT 'active',
  returned_on date,
  fee_percent numeric(6,3),
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT guarantees_direction_ck CHECK (direction IN ('given', 'received')),
  CONSTRAINT guarantees_kind_ck CHECK (kind IN ('performance', 'warranty', 'advance', 'payment')),
  CONSTRAINT guarantees_state_ck CHECK (state IN ('active', 'returned', 'claimed')),
  CONSTRAINT guarantees_amount_ck CHECK (amount > 0),
  CONSTRAINT guarantees_fee_ck CHECK (fee_percent IS NULL OR (fee_percent >= 0 AND fee_percent < 20)),
  CONSTRAINT guarantees_returned_ck CHECK ((state = 'returned') = (returned_on IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX guarantees_partner_idx ON guarantees (partner_id);
--> statement-breakpoint
CREATE INDEX guarantees_project_idx ON guarantees (project_id);
--> statement-breakpoint
CREATE INDEX guarantees_sale_order_idx ON guarantees (sale_order_id);
--> statement-breakpoint
CREATE INDEX guarantees_purchase_order_idx ON guarantees (purchase_order_id);
--> statement-breakpoint
CREATE INDEX guarantees_open_idx ON guarantees (return_due) WHERE state = 'active' AND active;
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('guarantee', 'Bürgschaft', 'BS-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

ALTER TABLE invoices
  ADD COLUMN retention_percent numeric(5,2),
  ADD COLUMN retention_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN retention_until date,
  ADD COLUMN retention_released_on date,
  ADD COLUMN retention_guarantee_id integer REFERENCES guarantees(id),
  ADD COLUMN retention_held numeric(14,2) GENERATED ALWAYS AS (
    CASE WHEN state IN ('posted', 'paid') AND retention_released_on IS NULL AND retention_amount > 0
         THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END) STORED,
  ADD COLUMN amount_due numeric(14,2) GENERATED ALWAYS AS (amount_residual -
    CASE WHEN state IN ('posted', 'paid') AND retention_released_on IS NULL AND retention_amount > 0
         THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END) STORED,
  ADD CONSTRAINT invoices_retention_ck CHECK ((retention_percent IS NULL OR (retention_percent > 0 AND retention_percent <= 20)) AND retention_amount >= 0);
--> statement-breakpoint
CREATE INDEX invoices_retention_idx ON invoices (retention_until) WHERE retention_amount > 0 AND retention_released_on IS NULL;
--> statement-breakpoint
CREATE INDEX invoices_retention_guarantee_idx ON invoices (retention_guarantee_id);
--> statement-breakpoint

ALTER TABLE vendor_bills
  ADD COLUMN construction_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN tax_withheld numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN retention_percent numeric(5,2),
  ADD COLUMN retention_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN retention_until date,
  ADD COLUMN retention_released_on date,
  ADD COLUMN retention_guarantee_id integer REFERENCES guarantees(id),
  ADD COLUMN retention_held numeric(14,2) GENERATED ALWAYS AS (
    CASE WHEN state IN ('approved', 'paid') AND retention_released_on IS NULL AND retention_amount > 0
         THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END) STORED,
  ADD COLUMN amount_due numeric(14,2) GENERATED ALWAYS AS (amount_residual -
    CASE WHEN state IN ('approved', 'paid') AND retention_released_on IS NULL AND retention_amount > 0
         THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END) STORED,
  ADD CONSTRAINT vendor_bills_retention_ck CHECK ((retention_percent IS NULL OR (retention_percent > 0 AND retention_percent <= 20)) AND retention_amount >= 0);
--> statement-breakpoint
CREATE INDEX vendor_bills_retention_idx ON vendor_bills (retention_until) WHERE retention_amount > 0 AND retention_released_on IS NULL;
--> statement-breakpoint
CREATE INDEX vendor_bills_retention_guarantee_idx ON vendor_bills (retention_guarantee_id);
--> statement-breakpoint

ALTER TABLE vendor_bill_payments ADD COLUMN tax_withheld numeric(14,2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payment_run_lines
  ADD COLUMN tax_withheld numeric(14,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT payment_run_lines_tax_ck CHECK (tax_withheld >= 0);
--> statement-breakpoint
ALTER TABLE payment_runs ADD COLUMN tax_total numeric(14,2) NOT NULL DEFAULT 0;
--> statement-breakpoint

-- Zahlungsrest „Bauabzugsteuer“: der Kunde hat 15 % der Gegenleistung für unser Finanzamt einbehalten
ALTER TABLE invoice_payments DROP CONSTRAINT invoice_payments_ck;
--> statement-breakpoint
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_ck CHECK (
CASE
    WHEN reversal_of_id IS NULL THEN amount >= 0 AND writeoff >= 0 AND fee >= 0 AND amount + writeoff + fee > 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff > 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt', 'construction_tax')))
    ELSE amount <= 0 AND writeoff <= 0 AND fee <= 0 AND amount + writeoff + fee < 0
      AND ((writeoff = 0 AND writeoff_reason IS NULL) OR (writeoff < 0 AND writeoff_reason IN ('skonto', 'difference', 'bad_debt', 'construction_tax')))
END);
--> statement-breakpoint

/* Freistellungsbescheinigungen (§ 48b EStG) der Nachunternehmer – allgemein oder nur für eine Bestellung (auftragsbezogen) */
CREATE TABLE tax_exemptions (
  id serial PRIMARY KEY,
  partner_id integer NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  number varchar(50) NOT NULL,
  tax_office varchar(100),
  valid_from date NOT NULL,
  valid_until date NOT NULL,
  purchase_order_id integer REFERENCES purchase_orders(id),
  checked_on date,
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT tax_exemptions_period_ck CHECK (valid_until >= valid_from),
  CONSTRAINT tax_exemptions_number_ck CHECK (btrim(number) <> '')
);
--> statement-breakpoint
CREATE INDEX tax_exemptions_partner_idx ON tax_exemptions (partner_id, valid_until);
--> statement-breakpoint
CREATE INDEX tax_exemptions_order_idx ON tax_exemptions (purchase_order_id);
--> statement-breakpoint

/* Anmeldung des Steuerabzugs je Leistendem und Monat */
CREATE TABLE construction_tax_returns (
  id serial PRIMARY KEY,
  name varchar(250) NOT NULL,
  partner_id integer NOT NULL REFERENCES partners(id),
  period date NOT NULL,
  tax_office varchar(100),
  partner_tax_number varchar(30),
  gross numeric(14,2) NOT NULL DEFAULT 0,
  amount numeric(14,2) NOT NULL DEFAULT 0,
  payment_count integer NOT NULL DEFAULT 0,
  due_date date NOT NULL,
  state varchar(10) NOT NULL DEFAULT 'open',
  filed_on date,
  paid_on date,
  corrected boolean NOT NULL DEFAULT false,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT construction_tax_returns_state_ck CHECK (state IN ('open', 'filed', 'paid')),
  CONSTRAINT construction_tax_returns_period_ck CHECK (period = date_trunc('month', period)::date)
);
--> statement-breakpoint
CREATE UNIQUE INDEX construction_tax_returns_uq ON construction_tax_returns (coalesce(company_id, 0), partner_id, period);
--> statement-breakpoint
CREATE INDEX construction_tax_returns_partner_idx ON construction_tax_returns (partner_id);
--> statement-breakpoint
CREATE INDEX construction_tax_returns_due_idx ON construction_tax_returns (due_date) WHERE state = 'open' OR corrected;
--> statement-breakpoint

CREATE TABLE billing_reminders (
  kind varchar(20) NOT NULL,
  target_id integer NOT NULL,
  sent_on date NOT NULL,
  PRIMARY KEY (kind, target_id)
);
--> statement-breakpoint

/* Vorgaben beim Anlegen: Auftrag und Bestellung vom Kontakt, Rechnung vom Auftrag (sonst vom Kontakt) */
CREATE OR REPLACE FUNCTION retention_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.retention_percent IS NOT NULL OR NEW.partner_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'invoices' THEN
    IF NEW.kind <> 'invoice' THEN RETURN NEW; END IF;
    IF NEW.order_id IS NOT NULL THEN
      SELECT o.retention_percent INTO NEW.retention_percent FROM sale_orders o WHERE o.id = NEW.order_id;
      RETURN NEW;
    END IF;
    SELECT p.retention_percent INTO NEW.retention_percent FROM partners p WHERE p.id = NEW.partner_id;
  ELSE
    SELECT p.retention_percent, coalesce(NEW.retention_years, p.retention_years) INTO NEW.retention_percent, NEW.retention_years
      FROM partners p WHERE p.id = NEW.partner_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER retention_defaults BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION retention_defaults();
--> statement-breakpoint
CREATE TRIGGER retention_defaults BEFORE INSERT ON sale_orders FOR EACH ROW EXECUTE FUNCTION retention_defaults();
--> statement-breakpoint
CREATE TRIGGER retention_defaults BEFORE INSERT ON purchase_orders FOR EACH ROW EXECUTE FUNCTION retention_defaults();
--> statement-breakpoint

/* Ausgangsrechnung: wie bisher (0158), dazu Sicherheitseinbehalt beim Buchen; nach dem Buchen änderbar sind nur Fälligkeit,
   Freigabe und Bürgschaft des Einbehalts (nicht Teil des Belegs). retention_held und amount_due sind berechnete Spalten –
   im BEFORE-Trigger noch leer, daher in der Liste der erlaubten Änderungen. */
CREATE OR REPLACE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  hit text;
  v_years int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' OR OLD.number IS NOT NULL THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht gelöscht werden – bitte stornieren' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'Rechnungen werden als Entwurf angelegt' USING ERRCODE = 'KR400';
    END IF;
    NEW.number := NULL;
    NEW.retention_amount := 0;
    NEW.retention_released_on := NULL;
    NEW.retention_guarantee_id := NULL;
    RETURN NEW;
  END IF;

  IF OLD.state <> 'draft' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'dunning_level', 'dunned_at', 'dunning_fees', 'dunning_fees_paid', 'display_name',
        'amount_paid', 'amount_residual', 'sent_at', 'sent_to', 'updated_at', 'updated_by',
        'retention_until', 'retention_released_on', 'retention_guarantee_id', 'retention_held', 'amount_due']) THEN
      RAISE EXCEPTION 'Die Rechnung % ist gebucht und kann nicht mehr geändert werden. Korrektur nur per Storno (Gutschrift).', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'draft' THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
      RAISE EXCEPTION 'Die Rechnung % ist storniert', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF (NEW.retention_until, NEW.retention_released_on, NEW.retention_guarantee_id) IS DISTINCT FROM (OLD.retention_until, OLD.retention_released_on, OLD.retention_guarantee_id) THEN
      IF OLD.retention_amount = 0 THEN
        RAISE EXCEPTION 'Die Rechnung % hat keinen Sicherheitseinbehalt', OLD.number USING ERRCODE = 'KR409';
      END IF;
      IF NEW.retention_until IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, bis wann der Einbehalt läuft' USING ERRCODE = 'KR400', HINT = 'retentionUntil';
      END IF;
      IF NEW.retention_released_on < OLD.invoice_date THEN
        RAISE EXCEPTION 'Die Freigabe liegt vor dem Rechnungsdatum' USING ERRCODE = 'KR400', HINT = 'retentionReleasedOn';
      END IF;
      IF NEW.retention_guarantee_id IS NOT NULL AND NEW.retention_released_on IS NULL THEN
        RAISE EXCEPTION 'Mit der Bürgschaft ist der Einbehalt abgelöst – bitte das Datum der Freigabe angeben' USING ERRCODE = 'KR400', HINT = 'retentionReleasedOn';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Entwurf: Nummer vergibt nur das Buchen
  NEW.number := OLD.number;
  NEW.retention_released_on := NULL;
  NEW.retention_guarantee_id := NULL;
  IF NEW.state = 'posted' THEN
    IF NOT EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.id AND active) THEN
      RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
    END IF;
    IF NEW.amount_total = 0 THEN
      RAISE EXCEPTION 'Der Rechnungsbetrag ist 0' USING ERRCODE = 'KR400';
    END IF;
    SELECT m.number INTO hit FROM invoice_lines il JOIN measurements m ON m.id = il.measurement_id
      WHERE il.invoice_id = NEW.id AND il.active AND m.state <> 'approved' LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Das Aufmaß % ist nicht (mehr) freigegeben oder bereits abgerechnet', hit USING ERRCODE = 'KR409';
    END IF;
    SELECT d.number INTO hit FROM invoice_lines il
      JOIN invoices d ON d.id = il.deducts_invoice_id
      WHERE il.invoice_id = NEW.id AND il.active AND (d.state NOT IN ('posted', 'paid') OR EXISTS (
        SELECT 1 FROM invoice_lines o JOIN invoices oi ON oi.id = o.invoice_id
        WHERE o.deducts_invoice_id = d.id AND o.active AND oi.id <> NEW.id AND oi.state IN ('posted', 'paid')))
      LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Der Abschlag % wurde bereits verrechnet oder ist nicht gebucht', hit USING ERRCODE = 'KR409';
    END IF;
    NEW.invoice_date := coalesce(NEW.invoice_date, current_date);
    -- höchstens morgen (wie bei Eingangsrechnungen): ein Datum in der Zukunft verschiebt Fälligkeit, Skonto und Umsatzsteuer-Monat
    -- (Logikprüfung 2, Punkt 9)
    IF NEW.invoice_date > kraken_local_day(now()) + 1 THEN
      RAISE EXCEPTION 'Das Rechnungsdatum % liegt in der Zukunft – gebucht wird höchstens mit dem Datum von morgen', to_char(NEW.invoice_date, 'DD.MM.YYYY')
        USING ERRCODE = 'KR400', HINT = 'invoiceDate';
    END IF;
    NEW.service_start := coalesce(NEW.service_start, NEW.invoice_date);
    NEW.service_end := coalesce(NEW.service_end, NEW.service_start);
    NEW.due_date := coalesce(NEW.due_date, NEW.invoice_date + coalesce(NEW.payment_term_days, 0));
    -- Skonto nur auf Rechnungen, die der Kunde bezahlt (nicht bei einem Guthaben); Betrag auf den Bruttobetrag
    IF NEW.kind = 'invoice' AND NEW.amount_total > 0 AND NEW.skonto_days IS NOT NULL THEN
      NEW.skonto_until := NEW.invoice_date + NEW.skonto_days;
      NEW.skonto_amount := round(NEW.amount_total * NEW.skonto_percent / 100, 2);
    ELSE
      NEW.skonto_days := NULL;
      NEW.skonto_percent := NULL;
      NEW.skonto_until := NULL;
      NEW.skonto_amount := 0;
    END IF;
    -- Sicherheitseinbehalt: Prozentsatz vom Bruttobetrag, bis zum Ende der Gewährleistung (ab Leistungsende; Jahre aus Auftrag
    -- bzw. Kunde, sonst 5)
    IF NEW.kind = 'invoice' AND NEW.amount_total > 0 AND NEW.retention_percent IS NOT NULL THEN
      NEW.retention_amount := round(NEW.amount_total * NEW.retention_percent / 100, 2);
      SELECT coalesce((SELECT o.retention_years FROM sale_orders o WHERE o.id = NEW.order_id),
                      (SELECT p.retention_years FROM partners p WHERE p.id = NEW.partner_id), 5) INTO v_years;
      NEW.retention_until := coalesce(NEW.retention_until, (NEW.service_end + make_interval(years => v_years))::date);
    ELSE
      NEW.retention_percent := NULL;
      NEW.retention_amount := 0;
      NEW.retention_until := NULL;
    END IF;
    NEW.amount_paid := 0;
    -- offen: was der Kunde zahlt bzw. bei negativem Betrag (Guthaben) was wir erstatten
    NEW.amount_residual := abs(NEW.amount_total);
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int, NEW.company_id);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  ELSE
    NEW.retention_amount := 0;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* Eingangsrechnung: wie bisher (0153), dazu Steuerabzug (aus den Zahlungen), Bauleistung und Einbehalt vom Lieferanten bzw.
   aus der Bestellung, Einbehalt beim Freigeben */
CREATE OR REPLACE FUNCTION vendor_bill_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o purchase_orders;
  p partners;
  dup text;
  v_years int;
  by_payments boolean := coalesce(current_setting('kraken.vendor_payment', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Eingangsrechnung % ist freigegeben – bitte zurücknehmen oder stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'paid_at', 'amount_paid', 'amount_residual', 'discount', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text',
            'tax_withheld', 'retention_until', 'retention_released_on', 'retention_guarantee_id', 'retention_held', 'amount_due',
            -- zurück in die Prüfung: Einbehalt wird beim nächsten Freigeben neu berechnet
            'retention_amount']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NEW.state <> 'draft' AND NEW.retention_amount IS DISTINCT FROM OLD.retention_amount THEN
    RAISE EXCEPTION 'Der Einbehalt steht seit der Freigabe fest' USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
    END IF;
    NEW.amount_paid := 0;
    NEW.discount := 0;
    NEW.tax_withheld := 0;
    NEW.paid_at := NULL;
    NEW.retention_amount := 0;
    NEW.retention_released_on := NULL;
    NEW.retention_guarantee_id := NULL;
  ELSIF NOT by_payments AND (NEW.amount_paid, NEW.discount, NEW.tax_withheld) IS DISTINCT FROM (OLD.amount_paid, OLD.discount, OLD.tax_withheld) THEN
    RAISE EXCEPTION 'Gezahlter Betrag, Skonto und Steuerabzug ergeben sich aus den Zahlungen – bitte „Zahlung erfassen“' USING ERRCODE = 'KR409';
  END IF;

  IF NEW.state = 'draft' THEN
    NEW.vendor_ref := nullif(btrim(NEW.vendor_ref), '');
    -- Bestellung gehört zum Lieferanten und ist bestellt
    IF NEW.purchase_order_id IS NOT NULL THEN
      SELECT * INTO o FROM purchase_orders WHERE id = NEW.purchase_order_id;
      NEW.partner_id := coalesce(NEW.partner_id, o.partner_id);
      IF o.partner_id <> NEW.partner_id THEN
        RAISE EXCEPTION 'Die Bestellung % ist bei einem anderen Lieferanten', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      IF o.state NOT IN ('approved', 'sent', 'received') THEN
        RAISE EXCEPTION 'Die Bestellung % ist noch nicht bestellt oder storniert', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.company_id := coalesce(NEW.company_id, o.company_id);
      IF o.company_id IS NOT NULL AND NEW.company_id <> o.company_id THEN
        RAISE EXCEPTION 'Die Bestellung gehört zu einem anderen Unternehmen' USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.project_id := coalesce(NEW.project_id, o.project_id);
    END IF;
    -- Bauleistung und Einbehalt: vom Lieferanten bzw. aus der Bestellung, solange nicht in derselben Änderung von Hand gesetzt
    IF NEW.partner_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.purchase_order_id IS DISTINCT FROM OLD.purchase_order_id) THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' THEN
        NEW.construction_tax := NEW.construction_tax OR coalesce(p.construction_services, false);
        NEW.retention_percent := coalesce(NEW.retention_percent, o.retention_percent, p.retention_percent);
      ELSE
        IF NEW.construction_tax IS NOT DISTINCT FROM OLD.construction_tax THEN NEW.construction_tax := coalesce(p.construction_services, false); END IF;
        IF NEW.retention_percent IS NOT DISTINCT FROM OLD.retention_percent THEN
          NEW.retention_percent := CASE WHEN NEW.purchase_order_id IS NOT NULL THEN o.retention_percent ELSE p.retention_percent END;
        END IF;
      END IF;
    END IF;
    -- Doppelt erfasst? (gleiche Rechnungsnummer beim selben Lieferanten)
    SELECT number INTO dup FROM vendor_bills
    WHERE NEW.vendor_ref IS NOT NULL AND partner_id = NEW.partner_id AND lower(vendor_ref) = lower(NEW.vendor_ref) AND state <> 'cancelled' AND active
      AND id IS DISTINCT FROM NEW.id LIMIT 1;
    IF dup IS NOT NULL AND NEW.active THEN
      RAISE EXCEPTION 'Diese Rechnung des Lieferanten ist schon als % erfasst', dup USING ERRCODE = 'KR409', HINT = 'vendorRef';
    END IF;
    IF NEW.invoice_date > current_date + 1 THEN
      RAISE EXCEPTION 'Das Rechnungsdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
    END IF;
    IF NEW.invoice_date IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.due_date IS NULL OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date) THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id THEN NEW.reverse_charge := NEW.reverse_charge OR coalesce(p.reverse_charge, false); END IF;
      -- Neu berechnet wird nur eine leere oder selbst berechnete Fälligkeit; eine von Hand eingetragene bleibt stehen
      IF NEW.due_date IS NULL OR (TG_OP = 'UPDATE' AND NEW.due_date IS NOT DISTINCT FROM OLD.due_date
          AND (OLD.invoice_date IS NULL OR OLD.due_date = OLD.invoice_date
               + coalesce((SELECT payment_term_days FROM partners WHERE id = OLD.partner_id), 30))) THEN
        NEW.due_date := NEW.invoice_date + coalesce(p.payment_term_days, 30);
      END IF;
    END IF;
    IF NEW.due_date < NEW.invoice_date THEN
      RAISE EXCEPTION 'Die Fälligkeit liegt vor dem Rechnungsdatum' USING ERRCODE = 'KR400', HINT = 'dueDate';
    END IF;
    NEW.retention_released_on := NULL;
    NEW.retention_guarantee_id := NULL;
    NEW.retention_amount := 0;
  ELSIF TG_OP = 'UPDATE' AND (NEW.retention_until, NEW.retention_released_on, NEW.retention_guarantee_id)
        IS DISTINCT FROM (OLD.retention_until, OLD.retention_released_on, OLD.retention_guarantee_id) THEN
    IF OLD.retention_amount = 0 THEN
      RAISE EXCEPTION 'Die Eingangsrechnung % hat keinen Sicherheitseinbehalt', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF NEW.retention_until IS NULL THEN
      RAISE EXCEPTION 'Bitte angeben, bis wann der Einbehalt läuft' USING ERRCODE = 'KR400', HINT = 'retentionUntil';
    END IF;
    IF NEW.retention_released_on < OLD.invoice_date THEN
      RAISE EXCEPTION 'Die Freigabe liegt vor dem Rechnungsdatum' USING ERRCODE = 'KR400', HINT = 'retentionReleasedOn';
    END IF;
    IF NEW.retention_guarantee_id IS NOT NULL AND NEW.retention_released_on IS NULL THEN
      RAISE EXCEPTION 'Mit der Bürgschaft ist der Einbehalt abgelöst – bitte das Datum der Freigabe angeben' USING ERRCODE = 'KR400', HINT = 'retentionReleasedOn';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'approved'), ('approved', 'draft'), ('approved', 'paid'), ('paid', 'approved'),
        ('draft', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    -- „bezahlt“ folgt aus den Zahlungen; nur eine Rechnung über 0 € wird von Hand als bezahlt markiert
    IF (OLD.state, NEW.state) IN (('approved', 'paid'), ('paid', 'approved')) AND NOT by_payments AND NEW.amount_total <> 0 THEN
      RAISE EXCEPTION 'Bezahlt ist eine Eingangsrechnung durch ihre Zahlungen – bitte „Zahlung erfassen“ bzw. die Zahlung zurücknehmen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'approved' AND OLD.state = 'draft' THEN
      IF NEW.partner_id IS NULL THEN
        RAISE EXCEPTION 'Bitte den Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'partnerId';
      END IF;
      IF NEW.vendor_ref IS NULL THEN
        RAISE EXCEPTION 'Bitte die Rechnungsnummer des Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'vendorRef';
      END IF;
      IF NEW.invoice_date IS NULL THEN
        RAISE EXCEPTION 'Bitte das Rechnungsdatum eintragen' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM vendor_bill_lines WHERE bill_id = NEW.id AND active) THEN
        RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.match_state = 'deviation' AND nullif(btrim(NEW.deviation_note), '') IS NULL THEN
        RAISE EXCEPTION 'Die Rechnung weicht von Bestellung oder Wareneingang ab – bitte begründen, warum sie trotzdem stimmt'
          USING ERRCODE = 'KR400', HINT = 'deviationNote';
      END IF;
      -- Freigabegrenze und Vier-Augen-Prinzip wie bei Bestellungen (ab der Schwelle des Unternehmens)
      PERFORM kraken_check_approval(NEW.company_id, NEW.amount_untaxed, NEW.updated_by, NEW.created_by, 'Eine Eingangsrechnung');
      NEW.approved_by := NEW.updated_by;
      NEW.approved_at := now();
      -- Sicherheitseinbehalt: Prozentsatz vom Bruttobetrag, bis zum Ende der Gewährleistung (Jahre aus Bestellung bzw. Lieferant, sonst 5)
      IF NEW.amount_total > 0 AND NEW.retention_percent IS NOT NULL THEN
        NEW.retention_amount := round(NEW.amount_total * NEW.retention_percent / 100, 2);
        SELECT coalesce((SELECT po.retention_years FROM purchase_orders po WHERE po.id = NEW.purchase_order_id),
                        (SELECT pa.retention_years FROM partners pa WHERE pa.id = NEW.partner_id), 5) INTO v_years;
        NEW.retention_until := coalesce(NEW.retention_until, (NEW.invoice_date + make_interval(years => v_years))::date);
      ELSE
        NEW.retention_amount := 0;
      END IF;
    END IF;
    IF NEW.state = 'draft' THEN
      -- Nach der DATEV-Übergabe nicht mehr zurück in die Prüfung: Das Steuerbüro hätte die alten Beträge (Logikprüfung 6)
      IF OLD.state = 'approved' AND EXISTS (SELECT 1 FROM datev_doc_exports x WHERE x.model = 'vendor_bill' AND x.record_id = NEW.id) THEN
        RAISE EXCEPTION 'Eingangsrechnung % ist schon an DATEV übergeben – Korrekturen bitte als Gutschrift des Lieferanten (negative Eingangsrechnung) oder als weitere Rechnung erfassen', NEW.number
          USING ERRCODE = 'KR409';
      END IF;
      IF EXISTS (SELECT 1 FROM vendor_bill_payments WHERE bill_id = NEW.id) THEN
        RAISE EXCEPTION 'Zur Eingangsrechnung % gibt es schon Zahlungen – bitte zuerst die Zahlungen zurücknehmen', NEW.number USING ERRCODE = 'KR409';
      END IF;
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
    IF NEW.state = 'paid' THEN
      NEW.paid_at := coalesce(NEW.paid_at, current_date);
    ELSIF OLD.state = 'paid' THEN
      NEW.paid_at := NULL;
    END IF;
  END IF;
  NEW.amount_residual := NEW.amount_total - NEW.amount_paid - NEW.discount - NEW.tax_withheld;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_payment_refresh(p_bill integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_paid numeric;
  v_disc numeric;
  v_tax numeric;
  v_last date;
  b vendor_bills;
  v_state text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT coalesce(sum(amount), 0), coalesce(sum(discount), 0), coalesce(sum(tax_withheld), 0) INTO v_paid, v_disc, v_tax
    FROM vendor_bill_payments WHERE bill_id = p_bill;
  -- letzte Zahlung, die nicht zurückgebucht ist
  SELECT max(p.date) INTO v_last FROM vendor_bill_payments p
  WHERE p.bill_id = p_bill AND p.reversal_of_id IS NULL AND NOT EXISTS (SELECT 1 FROM vendor_bill_payments r WHERE r.reversal_of_id = p.id);
  v_state := CASE WHEN b.state NOT IN ('approved', 'paid') OR b.amount_total = 0 THEN b.state
                  WHEN abs(b.amount_total - v_paid - v_disc - v_tax) < 0.005 THEN 'paid'
                  ELSE 'approved' END;
  PERFORM set_config('kraken.vendor_payment', 'on', true);
  UPDATE vendor_bills SET amount_paid = v_paid, discount = v_disc, tax_withheld = v_tax, state = v_state,
         paid_at = CASE WHEN v_state = 'paid' THEN coalesce(v_last, paid_at) ELSE NULL END
  WHERE id = p_bill;
  PERFORM set_config('kraken.vendor_payment', '', true);
END $$;
--> statement-breakpoint

/* Steuerabzug an der Zahlung: nur bei Bauleistungen, 15 % der Gegenleistung (gezahlt + Abzug); läuft nach vendor_bill_payment_guard */
CREATE OR REPLACE FUNCTION vendor_bill_payment_tax() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  orig vendor_bill_payments;
BEGIN
  NEW.tax_withheld := round(coalesce(NEW.tax_withheld, 0), 2);
  IF NEW.reversal_of_id IS NOT NULL THEN
    SELECT * INTO orig FROM vendor_bill_payments WHERE id = NEW.reversal_of_id;
    IF NEW.tax_withheld <> -orig.tax_withheld THEN
      RAISE EXCEPTION 'Eine Rückbuchung hebt auch den Steuerabzug auf (% €)', to_char(orig.tax_withheld, 'FM999G999G990D00') USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tax_withheld = 0 THEN RETURN NEW; END IF;
  SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id;
  IF NOT b.construction_tax THEN
    RAISE EXCEPTION 'Steuerabzug gibt es nur bei Bauleistungen (§ 48 EStG) – an der Eingangsrechnung „Bauleistung“ setzen' USING ERRCODE = 'KR400', HINT = 'taxWithheld';
  END IF;
  IF NEW.tax_withheld < 0 OR b.amount_total < 0 OR NEW.amount <= 0 THEN
    RAISE EXCEPTION 'Steuerabzug nur bei Zahlungen auf eine Rechnung, nicht negativ' USING ERRCODE = 'KR400', HINT = 'taxWithheld';
  END IF;
  IF abs(NEW.tax_withheld - round((NEW.amount + NEW.tax_withheld) * 0.15, 2)) > 0.01 THEN
    RAISE EXCEPTION 'Der Steuerabzug beträgt 15 %% der Gegenleistung (Zahlung samt Abzug) – zu % € gezahlt gehören % € Abzug',
      to_char(NEW.amount, 'FM999G999G990D00'), to_char(round(NEW.amount * 15 / 85, 2), 'FM999G999G990D00') USING ERRCODE = 'KR400', HINT = 'taxWithheld';
  END IF;
  IF NEW.amount + NEW.discount + NEW.tax_withheld > b.amount_residual + 0.005 THEN
    RAISE EXCEPTION 'Offen sind nur noch % € – Zahlung, Skonto und Steuerabzug sind zusammen höher', to_char(b.amount_residual, 'FM999G999G990D00')
      USING ERRCODE = 'KR409', HINT = 'amount';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_payment_tax BEFORE INSERT ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION vendor_bill_payment_tax();
--> statement-breakpoint

/* Ausgangsrechnung: Zahlungsrest „Bauabzugsteuer“ sind 15 % der Gegenleistung */
CREATE OR REPLACE FUNCTION invoice_payment_tax() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reversal_of_id IS NULL AND abs(NEW.writeoff - round((NEW.amount + NEW.writeoff) * 0.15, 2)) > 0.01 THEN
    RAISE EXCEPTION 'Bauabzugsteuer: der Kunde behält 15 %% der Gegenleistung ein – zu % € gezahlt gehören % € Abzug',
      to_char(NEW.amount, 'FM999G999G990D00'), to_char(round(NEW.amount * 15 / 85, 2), 'FM999G999G990D00') USING ERRCODE = 'KR400', HINT = 'writeoff';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_payment_tax BEFORE INSERT ON invoice_payments FOR EACH ROW WHEN (NEW.writeoff_reason = 'construction_tax') EXECUTE FUNCTION invoice_payment_tax();
--> statement-breakpoint

/* Zahlungslauf: überwiesen wird höchstens, was ohne Einbehalt offen ist (Zahlung + Skonto + Steuerabzug) */
CREATE OR REPLACE FUNCTION payment_run_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r payment_runs;
  b vendor_bills;
  other text;
BEGIN
  SELECT * INTO r FROM payment_runs WHERE id = coalesce(NEW.run_id, OLD.run_id);
  IF r.state IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'Der Zahlungslauf ist verbucht – Überweisungen können nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.run_id <> OLD.run_id OR NEW.bill_id <> OLD.bill_id) THEN
    RAISE EXCEPTION 'Lauf und Rechnung einer Überweisung bleiben – bitte die Zeile löschen und neu einsammeln' USING ERRCODE = 'KR409';
  END IF;
  SELECT * INTO b FROM vendor_bills WHERE id = NEW.bill_id;
  IF b.company_id IS DISTINCT FROM r.company_id THEN
    RAISE EXCEPTION 'Die Eingangsrechnung % gehört zu einem anderen Unternehmen', b.number USING ERRCODE = 'KR409';
  END IF;
  NEW.company_id := r.company_id;
  NEW.partner_id := b.partner_id;
  IF NEW.tax_withheld > 0 AND NOT b.construction_tax THEN
    RAISE EXCEPTION 'Steuerabzug gibt es nur bei Bauleistungen (§ 48 EStG)' USING ERRCODE = 'KR400';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF b.state <> 'approved' OR b.amount_due <= 0 THEN
      RAISE EXCEPTION 'Die Eingangsrechnung % ist nicht freigegeben oder nicht mehr offen (ein Sicherheitseinbehalt wird erst nach der Freigabe überwiesen)', b.number USING ERRCODE = 'KR409';
    END IF;
    SELECT pr.number INTO other FROM payment_run_lines l JOIN payment_runs pr ON pr.id = l.run_id
    WHERE l.bill_id = NEW.bill_id AND pr.state = 'draft' AND pr.id <> NEW.run_id LIMIT 1;
    IF other IS NOT NULL THEN
      RAISE EXCEPTION 'Die Eingangsrechnung % ist schon im offenen Zahlungslauf %', b.number, other USING ERRCODE = 'KR409';
    END IF;
  END IF;
  IF NEW.amount + NEW.discount + NEW.tax_withheld > b.amount_due + 0.005 THEN
    RAISE EXCEPTION 'Offen sind bei % nur noch % €', b.number, to_char(b.amount_due, 'FM999G999G990D00') USING ERRCODE = 'KR409', HINT = 'amount';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION payment_run_lines_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_run int := coalesce(NEW.run_id, OLD.run_id);
BEGIN
  UPDATE payment_runs r
  SET amount_total = coalesce((SELECT sum(l.amount) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      discount_total = coalesce((SELECT sum(l.discount) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      tax_total = coalesce((SELECT sum(l.tax_withheld) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      line_count = coalesce((SELECT count(*) FROM payment_run_lines l WHERE l.run_id = v_run), 0),
      updated_at = now()
  WHERE r.id = v_run AND r.state = 'draft';
  RETURN NULL;
END $$;
--> statement-breakpoint

/* Anmeldung je Leistendem und Monat aus den Zahlungen mit Steuerabzug. Eine Rückbuchung zählt im Monat der Zahlung, die sie
   aufhebt (die Anmeldung dieses Monats ist zu berichtigen). Offene Anmeldungen übernehmen Finanzamt und Steuernummer vom Kontakt;
   angemeldete bleiben, wie sie sind – ändern sich danach die Beträge, sind sie als zu berichtigen markiert. */
CREATE OR REPLACE FUNCTION construction_tax_refresh(p_company integer, p_partner integer, p_period date) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_amount numeric;
  v_gross numeric;
  v_n int;
  r construction_tax_returns;
  pa partners;
BEGIN
  SELECT coalesce(sum(p.tax_withheld), 0), coalesce(sum(p.amount + p.tax_withheld), 0),
         count(*) FILTER (WHERE p.reversal_of_id IS NULL) - count(*) FILTER (WHERE p.reversal_of_id IS NOT NULL)
    INTO v_amount, v_gross, v_n
  FROM vendor_bill_payments p
  JOIN vendor_bills b ON b.id = p.bill_id
  LEFT JOIN vendor_bill_payments o ON o.id = p.reversal_of_id
  WHERE p.tax_withheld <> 0 AND b.partner_id = p_partner AND p.company_id IS NOT DISTINCT FROM p_company
    AND date_trunc('month', coalesce(o.date, p.date))::date = p_period;
  SELECT * INTO pa FROM partners WHERE id = p_partner;
  -- vor dem SELECT: PERFORM setzt FOUND zurück
  PERFORM set_config('kraken.tax_refresh', 'on', true);
  SELECT * INTO r FROM construction_tax_returns
    WHERE company_id IS NOT DISTINCT FROM p_company AND partner_id = p_partner AND period = p_period FOR UPDATE;
  IF NOT FOUND THEN
    IF v_amount <> 0 THEN
      INSERT INTO construction_tax_returns (name, partner_id, period, tax_office, partner_tax_number, gross, amount, payment_count, due_date, company_id)
      VALUES (left(pa.name, 230) || ' · ' || to_char(p_period, 'MM/YYYY'), p_partner, p_period, pa.tax_office, pa.tax_number,
              v_gross, v_amount, greatest(v_n, 0), (p_period + interval '1 month')::date + 9, p_company);
    END IF;
  ELSIF r.state = 'open' AND v_amount = 0 THEN
    DELETE FROM construction_tax_returns WHERE id = r.id;
  ELSIF r.state = 'open' THEN
    UPDATE construction_tax_returns SET gross = v_gross, amount = v_amount, payment_count = greatest(v_n, 0),
      name = left(pa.name, 230) || ' · ' || to_char(p_period, 'MM/YYYY'), tax_office = pa.tax_office, partner_tax_number = pa.tax_number,
      updated_at = now()
    WHERE id = r.id;
  ELSIF (r.amount, r.gross) IS DISTINCT FROM (v_amount, v_gross) THEN
    -- auch eine archivierte (bezahlte) Anmeldung kommt zurück: sie ist zu berichtigen
    UPDATE construction_tax_returns SET gross = v_gross, amount = v_amount, payment_count = greatest(v_n, 0), corrected = true, active = true, updated_at = now()
    WHERE id = r.id;
    INSERT INTO messages (model, record_id, body)
    VALUES ('construction_tax_return', r.id, 'Nach der Anmeldung geändert: Steuerabzug jetzt ' || to_char(v_amount, 'FM999G999G990D00') || ' € (angemeldet '
      || to_char(r.amount, 'FM999G999G990D00') || ' €) – bitte eine berichtigte Anmeldung abgeben.');
  END IF;
  PERFORM set_config('kraken.tax_refresh', '', true);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_payment_tax_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p vendor_bill_payments := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_partner int;
  v_day date;
BEGIN
  IF p.tax_withheld = 0 THEN RETURN NULL; END IF;
  SELECT partner_id INTO v_partner FROM vendor_bills WHERE id = p.bill_id;
  v_day := coalesce((SELECT o.date FROM vendor_bill_payments o WHERE o.id = p.reversal_of_id), p.date);
  PERFORM construction_tax_refresh(p.company_id, v_partner, date_trunc('month', v_day)::date);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vendor_bill_payment_tax_changed AFTER INSERT OR DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION vendor_bill_payment_tax_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION construction_tax_return_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  by_refresh boolean := coalesce(current_setting('kraken.tax_refresh', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT by_refresh THEN
      RAISE EXCEPTION 'Die Anmeldung ergibt sich aus den Zahlungen mit Steuerabzug – sie entfällt, wenn diese Zahlungen zurückgenommen werden' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT by_refresh THEN
      RAISE EXCEPTION 'Anmeldungen entstehen aus den Zahlungen an Lieferanten mit Steuerabzug (§ 48 EStG)' USING ERRCODE = 'KR400';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT by_refresh AND (NEW.partner_id, NEW.period, NEW.gross, NEW.amount, NEW.payment_count, NEW.company_id, NEW.due_date, NEW.name, NEW.tax_office, NEW.partner_tax_number)
      IS DISTINCT FROM (OLD.partner_id, OLD.period, OLD.gross, OLD.amount, OLD.payment_count, OLD.company_id, OLD.due_date, OLD.name, OLD.tax_office, OLD.partner_tax_number) THEN
    RAISE EXCEPTION 'Beträge und Zeitraum ergeben sich aus den Zahlungen, Finanzamt und Steuernummer aus dem Kontakt des Lieferanten' USING ERRCODE = 'KR409';
  END IF;
  IF NOT by_refresh AND NEW.corrected AND NOT OLD.corrected THEN
    RAISE EXCEPTION 'Ob berichtigt werden muss, ergibt sich aus den Zahlungen' USING ERRCODE = 'KR409';
  END IF;
  -- archiviert fiele sie aus Erinnerungen und Listen, obwohl die Steuer noch an das Finanzamt muss
  IF NOT by_refresh AND OLD.active AND NOT NEW.active AND (OLD.state <> 'paid' OR OLD.corrected) THEN
    RAISE EXCEPTION 'Archivieren erst, wenn die Anmeldung bezahlt ist' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('open', 'filed'), ('filed', 'paid'), ('filed', 'open'), ('paid', 'filed')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF OLD.state = 'open' THEN
      IF nullif(btrim(NEW.tax_office), '') IS NULL THEN
        RAISE EXCEPTION 'Bitte beim Lieferanten das für ihn zuständige Finanzamt eintragen – dort wird angemeldet' USING ERRCODE = 'KR400', HINT = 'taxOffice';
      END IF;
      NEW.filed_on := coalesce(NEW.filed_on, current_date);
      NEW.corrected := false;
    ELSIF NEW.state = 'open' THEN
      NEW.filed_on := NULL;
      NEW.paid_on := NULL;
      NEW.corrected := false;
    END IF;
    IF NEW.state = 'paid' THEN
      NEW.paid_on := coalesce(NEW.paid_on, current_date);
    ELSIF OLD.state = 'paid' THEN
      NEW.paid_on := NULL;
    END IF;
  END IF;
  IF NEW.filed_on > current_date OR NEW.paid_on > current_date THEN
    RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER construction_tax_return_guard BEFORE INSERT OR UPDATE OR DELETE ON construction_tax_returns FOR EACH ROW EXECUTE FUNCTION construction_tax_return_guard();
--> statement-breakpoint

-- Finanzamt, Steuernummer oder Name am Kontakt geändert: offene Anmeldungen ziehen nach
CREATE OR REPLACE FUNCTION partner_tax_office_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('kraken.tax_refresh', 'on', true);
  UPDATE construction_tax_returns SET tax_office = NEW.tax_office, partner_tax_number = NEW.tax_number,
         name = left(NEW.name, 230) || ' · ' || to_char(period, 'MM/YYYY'), updated_at = now()
  WHERE partner_id = NEW.id AND state = 'open';
  PERFORM set_config('kraken.tax_refresh', '', true);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER partner_tax_office_changed AFTER UPDATE OF tax_office, tax_number, name ON partners FOR EACH ROW
  WHEN ((OLD.tax_office, OLD.tax_number, OLD.name) IS DISTINCT FROM (NEW.tax_office, NEW.tax_number, NEW.name))
  EXECUTE FUNCTION partner_tax_office_changed();
--> statement-breakpoint

/* Bürgschaft: Rückgabe erst ab Ausgabe, nicht in der Zukunft */
CREATE OR REPLACE FUNCTION guarantee_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM invoices WHERE retention_guarantee_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_bills WHERE retention_guarantee_id = OLD.id) THEN
      RAISE EXCEPTION 'Die Bürgschaft % hat einen Sicherheitseinbehalt abgelöst – bitte archivieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  -- zurückgegeben: mit Datum (Standard heute); sonst ohne
  NEW.returned_on := CASE WHEN NEW.state = 'returned' THEN coalesce(NEW.returned_on, current_date) END;
  IF NEW.returned_on > current_date THEN
    RAISE EXCEPTION 'Das Rückgabedatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'returnedOn';
  END IF;
  IF NEW.returned_on < NEW.issued_on THEN
    RAISE EXCEPTION 'Die Rückgabe liegt vor der Ausstellung' USING ERRCODE = 'KR400', HINT = 'returnedOn';
  END IF;
  IF NEW.expires_on < NEW.issued_on THEN
    RAISE EXCEPTION 'Die Befristung endet vor der Ausstellung' USING ERRCODE = 'KR400', HINT = 'expiresOn';
  END IF;
  IF NEW.direction = 'received' THEN NEW.fee_percent := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guarantee_guard BEFORE INSERT OR UPDATE OR DELETE ON guarantees FOR EACH ROW EXECUTE FUNCTION guarantee_guard();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON guarantees FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('guarantee');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON construction_tax_returns FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('construction_tax_return');
--> statement-breakpoint

/* Erinnerungen (täglicher Lauf): fällige Einbehalte, Bürgschaften zur Rückgabe oder kurz vor Ablauf, Anmeldungen zum 10.,
   auslaufende Freistellungsbescheinigungen. Jede Erinnerung höchstens alle 30 Tage (Anmeldung: alle 3 Tage). */
CREATE OR REPLACE FUNCTION retention_remind() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
BEGIN
  -- Einbehalt des Kunden: anfordern, sobald die Gewährleistung endet
  FOR r IN SELECT i.id, i.number, i.retention_held, i.retention_until, i.company_id, p.name
           FROM invoices i JOIN partners p ON p.id = i.partner_id
           WHERE i.active AND i.retention_held > 0 AND i.retention_until <= v_today + 30
             AND NOT EXISTS (SELECT 1 FROM billing_reminders x WHERE x.kind = 'retention_in' AND x.target_id = i.id AND x.sent_on > v_today - 30) LOOP
    PERFORM kraken_notify(kraken_users_with('invoice.write', r.company_id),
      'Sicherheitseinbehalt ' || CASE WHEN r.retention_until <= v_today THEN 'fällig' ELSE 'bald fällig' END || ': ' || r.number || ' – ' || r.name,
      to_char(r.retention_held, 'FM999G999G990D00') || ' € einbehalten bis ' || to_char(r.retention_until, 'DD.MM.YYYY')
        || '. Beim Kunden anfordern und an der Rechnung „Einbehalt freigeben“.',
      '/m/invoice/' || r.id, 'billing', 'invoice', r.id);
    INSERT INTO billing_reminders VALUES ('retention_in', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  -- Einbehalt beim Nachunternehmer: nach der Gewährleistung prüfen und auszahlen
  FOR r IN SELECT b.id, b.number, b.retention_held, b.retention_until, b.company_id, p.name
           FROM vendor_bills b JOIN partners p ON p.id = b.partner_id
           WHERE b.active AND b.retention_held > 0 AND b.retention_until <= v_today + 30
             AND NOT EXISTS (SELECT 1 FROM billing_reminders x WHERE x.kind = 'retention_out' AND x.target_id = b.id AND x.sent_on > v_today - 30) LOOP
    PERFORM kraken_notify(kraken_users_with('vendor_bill.write', r.company_id),
      'Einbehalt auszahlen' || CASE WHEN r.retention_until <= v_today THEN '' ELSE ' (bald)' END || ': ' || r.number || ' – ' || r.name,
      to_char(r.retention_held, 'FM999G999G990D00') || ' € einbehalten bis ' || to_char(r.retention_until, 'DD.MM.YYYY')
        || '. Keine offenen Mängel? Dann „Einbehalt freigeben“ – der nächste Zahlungslauf überweist ihn.',
      '/m/vendor_bill/' || r.id, 'billing', 'vendor_bill', r.id);
    INSERT INTO billing_reminders VALUES ('retention_out', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  -- Bürgschaften: zurückgeben bzw. zurückfordern; erhaltene, befristete vor Ablauf prüfen
  FOR r IN SELECT g.id, g.number, g.direction, g.amount, g.return_due, g.expires_on, g.company_id, p.name,
                  CASE WHEN g.return_due <= v_today + 30 THEN 'return' ELSE 'expiry' END AS why
           FROM guarantees g JOIN partners p ON p.id = g.partner_id
           WHERE g.active AND g.state = 'active'
             AND (g.return_due <= v_today + 30 OR (g.direction = 'received' AND g.expires_on <= v_today + 30 AND g.expires_on >= v_today))
             AND NOT EXISTS (SELECT 1 FROM billing_reminders x WHERE x.kind = 'guarantee' AND x.target_id = g.id AND x.sent_on > v_today - 30) LOOP
    PERFORM kraken_notify(kraken_users_with('guarantee.write', r.company_id),
      CASE WHEN r.why = 'expiry' THEN 'Bürgschaft läuft ab: '
           WHEN r.direction = 'given' THEN 'Bürgschaft zurückfordern: ' ELSE 'Bürgschaft zurückgeben: ' END || r.number || ' – ' || r.name,
      to_char(r.amount, 'FM999G999G990D00') || ' €' ||
      CASE WHEN r.why = 'expiry' THEN ', befristet bis ' || to_char(r.expires_on, 'DD.MM.YYYY') || ' – offene Ansprüche vorher geltend machen'
           ELSE ', Rückgabe ab ' || to_char(r.return_due, 'DD.MM.YYYY') || CASE WHEN r.direction = 'given' THEN ' – spart die Avalprovision' ELSE '' END END || '.',
      '/m/guarantee/' || r.id, 'billing', 'guarantee', r.id);
    INSERT INTO billing_reminders VALUES ('guarantee', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  -- Steuerabzug: anmelden und zahlen bis zum 10. des Folgemonats; berichtigen nach Änderungen
  FOR r IN SELECT t.id, t.name, t.amount, t.due_date, t.corrected, t.company_id
           FROM construction_tax_returns t
           WHERE t.active AND ((t.state = 'open' AND t.due_date <= v_today + 5) OR t.corrected)
             AND NOT EXISTS (SELECT 1 FROM billing_reminders x WHERE x.kind = 'tax_return' AND x.target_id = t.id AND x.sent_on > v_today - 3) LOOP
    PERFORM kraken_notify(kraken_users_with('construction_tax_return.write', r.company_id),
      CASE WHEN r.corrected THEN 'Bauabzugsteuer berichtigen: ' ELSE 'Bauabzugsteuer anmelden: ' END || r.name,
      to_char(r.amount, 'FM999G999G990D00') || ' € beim Finanzamt des Leistenden anmelden und abführen bis ' || to_char(r.due_date, 'DD.MM.YYYY') || '.',
      '/m/construction_tax_return/' || r.id, 'billing', 'construction_tax_return', r.id);
    INSERT INTO billing_reminders VALUES ('tax_return', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  -- Freistellungsbescheinigung läuft aus (letzte allgemeine des Lieferanten, keine neuere hinterlegt)
  FOR r IN SELECT DISTINCT ON (e.partner_id) e.id, e.partner_id, e.number, e.valid_until, p.name, p.company_id
           FROM tax_exemptions e JOIN partners p ON p.id = e.partner_id
           WHERE e.active AND p.active AND p.construction_services AND e.purchase_order_id IS NULL
           ORDER BY e.partner_id, e.valid_until DESC LOOP
    CONTINUE WHEN r.valid_until > v_today + 30 OR r.valid_until < v_today - 30;
    CONTINUE WHEN EXISTS (SELECT 1 FROM billing_reminders x WHERE x.kind = 'exemption' AND x.target_id = r.id AND x.sent_on > v_today - 30);
    PERFORM kraken_notify(kraken_users_with('tax_exemption.write', r.company_id),
      CASE WHEN r.valid_until < v_today THEN 'Freistellungsbescheinigung abgelaufen: ' ELSE 'Freistellungsbescheinigung läuft ab: ' END || r.name,
      'Nr. ' || r.number || ' gültig bis ' || to_char(r.valid_until, 'DD.MM.YYYY')
        || '. Ohne gültige Bescheinigung werden von jeder Zahlung 15 % Bauabzugsteuer einbehalten – bitte die neue anfordern.',
      '/m/tax_exemption/' || r.id, 'billing', 'tax_exemption', r.id);
    INSERT INTO billing_reminders VALUES ('exemption', r.id, v_today) ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'guarantee.read', 'guarantee.write', 'guarantee.create', 'guarantee.delete',
    'tax_exemption.read', 'tax_exemption.write', 'tax_exemption.create', 'tax_exemption.delete',
    'construction_tax_return.read', 'construction_tax_return.write']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'tax_exemption.read', 'tax_exemption.write', 'tax_exemption.create', 'guarantee.read', 'construction_tax_return.read']) ORDER BY 1)
  WHERE name = 'Einkauf';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['guarantee.read', 'tax_exemption.read', 'construction_tax_return.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
