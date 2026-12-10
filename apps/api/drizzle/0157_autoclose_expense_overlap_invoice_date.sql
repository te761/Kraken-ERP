-- Logikprüfung 2, Punkte 7–9

-- Punkt 7: Abmelden vergessen – automatisch beendet wird so, dass der Tag genau sein Soll erreicht. Schon gearbeitete Stempel,
-- schon genommene Pausen und eine Gutschrift (z. B. halber Tag Urlaub) zählen mit; bisher kam immer das ganze Soll dazu
-- (08:00–12:00 gearbeitet, 12:30 gekommen, nicht gegangen: +4:15 Überstunden). Ist das Soll schon erreicht: 1 Minute.
CREATE OR REPLACE FUNCTION attendance_auto_close() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  d record;
  n int := 0;
  mins int;
  goal int;
  total int;
  nxt int;
BEGIN
  FOR r IN
    SELECT a.id, a.check_in, a.employee_id, c.attendance_auto_close_hours AS hours
    FROM attendances a JOIN employees e ON e.id = a.employee_id
    JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
    WHERE a.active AND a.check_out IS NULL AND a.check_in < now() - make_interval(hours => c.attendance_auto_close_hours)
    ORDER BY a.check_in
  LOOP
    -- Tageszeile: Soll, Gutschrift, Minuten der schon beendeten Stempel und Pausen dazwischen (je Stempel neu gelesen)
    SELECT coalesce(max(x.target_minutes), 0) AS target, coalesce(max(x.leave_minutes), 0) AS credit,
           coalesce(max(x.worked_minutes), 0) AS worked, coalesce(max(x.break_minutes), 0) AS brk
      INTO d FROM attendance_days x WHERE x.employee_id = r.employee_id AND x.day = kraken_local_day(r.check_in);
    goal := greatest(0, d.target - d.credit);
    IF goal = 0 THEN
      -- Tag ohne (restliches) Soll: keine Stunden annehmen, der Tag steht ohnehin zur Prüfung
      mins := 1;
    ELSE
      -- Anwesenheit des ganzen Tages, die nach Abzug der Pflichtpause (ArbZG § 4, abzüglich genommener Pausen) das Soll ergibt
      total := goal;
      FOR i IN 1..5 LOOP
        nxt := goal + greatest(0, kraken_required_break(total) - d.brk);
        EXIT WHEN nxt = total;
        total := nxt;
      END LOOP;
      mins := greatest(1, least(r.hours * 60, total - d.worked));
    END IF;
    UPDATE attendances SET check_out = r.check_in + make_interval(mins => mins), auto_closed = true, check_out_source = 'auto', updated_at = now()
    WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

-- Punkt 8: Spesen dürfen sich nicht überschneiden
-- • Verpflegungspauschale und Auslöse mit steuerfreiem Teil am selben Tag (der steuerfreie Teil der Auslöse IST die Pauschale)
-- • Übernachtungspauschale und Übernachtung mit Hotelrechnung bzw. von der Firma gebucht (oder eine zweite Pauschale) für dieselbe Nacht
-- Geprüft wird beim Anlegen und im Entwurf (also auch beim Einreichen), gegen Entwürfe, eingereichte und genehmigte Einträge.
CREATE OR REPLACE FUNCTION expense_span(p_kind text, p_day date, p_qty numeric) RETURNS daterange LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_kind = 'tariff' THEN daterange(p_day, p_day + greatest(1, ceil(coalesce(p_qty, 1)))::int)
    WHEN p_kind IN ('lodging', 'lodging_flat') THEN daterange(p_day, p_day + greatest(1, coalesce(p_qty, 1))::int)
    ELSE daterange(p_day, p_day + 1)
  END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION expense_overlap_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  span daterange;
  hit expenses;
BEGIN
  IF NOT NEW.active OR NEW.state NOT IN ('draft', 'submitted', 'approved') OR NEW.kind NOT IN ('meal', 'tariff', 'lodging', 'lodging_flat') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND OLD.active THEN
    RETURN NEW;
  END IF;
  -- zwei Einträge derselben Person gleichzeitig: nacheinander prüfen
  PERFORM pg_advisory_xact_lock(hashtext('expense_overlap'), NEW.employee_id);
  span := expense_span(NEW.kind, NEW.day, NEW.quantity);

  IF NEW.kind = 'meal' AND NEW.taxfree_amount > 0 THEN
    SELECT x.* INTO hit FROM expenses x
    WHERE x.employee_id = NEW.employee_id AND x.id <> coalesce(NEW.id, 0) AND x.active AND x.state IN ('draft', 'submitted', 'approved')
      AND x.kind = 'tariff' AND x.taxfree_amount > 0 AND expense_span(x.kind, x.day, x.quantity) && span
    ORDER BY x.day LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Für den % gibt es schon eine Auslöse (%) – ihr steuerfreier Teil ersetzt die Verpflegungspauschale, beides zusammen wäre doppelt steuerfrei',
        to_char(NEW.day, 'DD.MM.YYYY'), hit.name USING ERRCODE = 'KR409', HINT = 'day';
    END IF;
  ELSIF NEW.kind = 'tariff' AND NEW.taxfree_amount > 0 THEN
    SELECT x.* INTO hit FROM expenses x
    WHERE x.employee_id = NEW.employee_id AND x.id <> coalesce(NEW.id, 0) AND x.active AND x.state IN ('draft', 'submitted', 'approved')
      AND x.kind = 'meal' AND x.taxfree_amount > 0 AND expense_span(x.kind, x.day, x.quantity) && span
    ORDER BY x.day LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Im Zeitraum der Auslöse gibt es schon eine Verpflegungspauschale (%) – der steuerfreie Teil der Auslöse ersetzt sie, beides zusammen wäre doppelt steuerfrei. Bitte die Pauschale zurückziehen oder die Auslöse ohne diesen Tag erfassen',
        hit.name USING ERRCODE = 'KR409', HINT = 'day';
    END IF;
  ELSIF NEW.kind = 'lodging_flat' THEN
    SELECT x.* INTO hit FROM expenses x
    WHERE x.employee_id = NEW.employee_id AND x.id <> coalesce(NEW.id, 0) AND x.active AND x.state IN ('draft', 'submitted', 'approved')
      AND x.kind IN ('lodging', 'lodging_flat') AND expense_span(x.kind, x.day, x.quantity) && span
    ORDER BY x.day LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION '%', CASE WHEN hit.kind = 'lodging'
        THEN 'Für diese Nächte gibt es schon eine Übernachtung mit Hotelrechnung oder von der Firma gebucht (' || hit.name || ') – die Übernachtungspauschale gibt es nur ohne'
        ELSE 'Für diese Nächte gibt es schon eine Übernachtungspauschale (' || hit.name || ')' END
        USING ERRCODE = 'KR409', HINT = 'day';
    END IF;
  ELSIF NEW.kind = 'lodging' THEN
    SELECT x.* INTO hit FROM expenses x
    WHERE x.employee_id = NEW.employee_id AND x.id <> coalesce(NEW.id, 0) AND x.active AND x.state IN ('draft', 'submitted', 'approved')
      AND x.kind = 'lodging_flat' AND expense_span(x.kind, x.day, x.quantity) && span
    ORDER BY x.day LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Für diese Nächte gibt es schon eine Übernachtungspauschale (%) – mit Hotelrechnung oder Firmenbuchung entfällt sie; bitte die Pauschale zurückziehen',
        hit.name USING ERRCODE = 'KR409', HINT = 'day';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- nach expense_guard (Trigger laufen in der Reihenfolge ihrer Namen): Menge und steuerfreier Betrag sind dann berechnet
CREATE TRIGGER expense_overlap_guard BEFORE INSERT OR UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION expense_overlap_guard();
--> statement-breakpoint

-- Punkt 9: Rechnungsdatum beim Buchen höchstens morgen
CREATE OR REPLACE FUNCTION public.invoice_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  hit text;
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
    RETURN NEW;
  END IF;

  IF OLD.state <> 'draft' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'dunning_level', 'dunned_at', 'dunning_fees', 'dunning_fees_paid', 'display_name',
        'amount_paid', 'amount_residual', 'sent_at', 'sent_to', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Die Rechnung % ist gebucht und kann nicht mehr geändert werden. Korrektur nur per Storno (Gutschrift).', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'draft' THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
      RAISE EXCEPTION 'Die Rechnung % ist storniert', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;

  -- Entwurf: Nummer vergibt nur das Buchen
  NEW.number := OLD.number;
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
    NEW.amount_paid := 0;
    -- offen: was der Kunde zahlt bzw. bei negativem Betrag (Guthaben) was wir erstatten
    NEW.amount_residual := abs(NEW.amount_total);
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int, NEW.company_id);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $function$;
