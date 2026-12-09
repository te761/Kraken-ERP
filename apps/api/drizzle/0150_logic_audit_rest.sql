-- Logikprüfung, restliche Punkte (6, 7, 10, 11, 13–18):
--  6. Eingangsrechnung nach der DATEV-Übergabe: Freigabe lässt sich nicht mehr zurücknehmen (Korrektur über eine Gutschrift
--     des Lieferanten), sonst hätte das Steuerbüro die alten Beträge und Kraken die neuen.
--  7. Skonto/Abzug bei Lieferantenzahlungen (vendor_bills.discount): Bank zahlt den Betrag abzüglich Skonto, DATEV bucht
--     Skonto auf „Erhaltene Skonti“.
-- 11. „Berechnet“ am Auftrag zählt nur Positionen dieses Auftrags, seine Abschläge und deren Abzüge – keine weiterberechneten
--     Fremdkosten, Handlingsfee oder freie Zeilen (und bei Sammelrechnungen nichts mehr pauschal für den ersten Auftrag).
-- 13. Wirtschaftsjahr am Unternehmen (DATEV-Kopf, Export nicht über zwei Wirtschaftsjahre).
-- 14. Feiertage nach dem Bundesland des Arbeitsorts (am Mitarbeiter, sonst Unternehmen).
-- 15. Halber Urlaubstag und halber Krankheitstag am selben Tag (vormittags/nachmittags).
-- 16. Bis wann Ausgangsrechnungen an DATEV übergeben sind (companies.datev_invoices_until) – Hinweis schon beim Buchen.
-- 17. Eintägige Dienstreise über Mitternacht (ohne Übernachtung).

-- 7. Skonto bei Lieferantenzahlungen
ALTER TABLE vendor_bills ADD COLUMN discount numeric(14,2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE vendor_bills ADD CONSTRAINT vendor_bills_discount_ck CHECK (discount >= 0);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vendor_bill_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  o purchase_orders;
  p partners;
  dup text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Eingangsrechnung % ist freigegeben – bitte zurücknehmen oder stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'paid_at', 'bank_line_id', 'discount', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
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
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'approved'), ('approved', 'draft'), ('approved', 'paid'), ('paid', 'approved'),
        ('draft', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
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
    END IF;
    IF NEW.state = 'draft' THEN
      -- Nach der DATEV-Übergabe nicht mehr zurück in die Prüfung: Das Steuerbüro hätte die alten Beträge (Logikprüfung 6)
      IF OLD.state = 'approved' AND EXISTS (SELECT 1 FROM datev_doc_exports x WHERE x.model = 'vendor_bill' AND x.record_id = NEW.id) THEN
        RAISE EXCEPTION 'Eingangsrechnung % ist schon an DATEV übergeben – Korrekturen bitte als Gutschrift des Lieferanten (negative Eingangsrechnung) oder als weitere Rechnung erfassen', NEW.number
          USING ERRCODE = 'KR409';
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
  -- Skonto/Abzug nur an bezahlten Rechnungen, kleiner als der Rechnungsbetrag (Logikprüfung 7)
  IF NEW.state <> 'paid' THEN
    NEW.discount := 0;
  ELSIF NEW.discount <> 0 THEN
    NEW.discount := round(NEW.discount, 2);
    IF NEW.amount_total <= 0 OR NEW.discount >= NEW.amount_total THEN
      RAISE EXCEPTION 'Skonto/Abzug (%) muss kleiner sein als der Rechnungsbetrag', to_char(NEW.discount, 'FM999G999G990D00') USING ERRCODE = 'KR400', HINT = 'discount';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION vendor_bill_bank_check()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  bl bank_statement_lines;
  v_other numeric;
BEGIN
  IF NEW.bank_line_id IS NULL OR NEW.bank_line_id IS NOT DISTINCT FROM OLD.bank_line_id THEN RETURN NEW; END IF;
  SELECT * INTO bl FROM bank_statement_lines WHERE id = NEW.bank_line_id FOR UPDATE;
  IF bl.amount > 0 THEN
    RAISE EXCEPTION 'Eine Gutschrift auf dem Konto bezahlt keine Eingangsrechnung' USING ERRCODE = 'KR409';
  END IF;
  IF bl.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'Kontoumsatz und Eingangsrechnung gehören zu verschiedenen Unternehmen' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state NOT IN ('approved', 'paid') THEN
    RAISE EXCEPTION 'Nur freigegebene Eingangsrechnungen werden bezahlt' USING ERRCODE = 'KR409';
  END IF;
  SELECT coalesce(sum(amount_total - discount), 0) INTO v_other FROM vendor_bills WHERE bank_line_id = NEW.bank_line_id AND id <> NEW.id AND state = 'paid';
  IF v_other + NEW.amount_total - NEW.discount > abs(bl.amount) + 0.005 THEN
    RAISE EXCEPTION 'Die Abbuchung (% €) reicht nicht für diese Eingangsrechnung', to_char(abs(bl.amount) - v_other, 'FM999G999G990D00') USING ERRCODE = 'KR409';
  END IF;
  NEW.state := 'paid';
  NEW.paid_at := bl.booking_date;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bank_line_refresh(lid integer)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_matched numeric;
  v_sid int;
BEGIN
  SELECT coalesce((SELECT sum(abs(amount + fee)) FROM invoice_payments WHERE bank_line_id = lid), 0)
       + coalesce((SELECT sum(amount_total - discount) FROM vendor_bills WHERE bank_line_id = lid AND state = 'paid'), 0)
    INTO v_matched;
  UPDATE bank_statement_lines SET
      matched_amount = v_matched,
      state = CASE WHEN state = 'ignored' AND v_matched = 0 THEN 'ignored'
                   WHEN v_matched >= abs(amount) - 0.005 THEN 'matched'
                   WHEN v_matched > 0 THEN 'partial' ELSE 'open' END
    WHERE id = lid
    RETURNING statement_id INTO v_sid;
  UPDATE bank_statements s SET open_count = (SELECT count(*) FROM bank_statement_lines l WHERE l.statement_id = s.id AND l.state IN ('open', 'partial'))
    WHERE s.id = v_sid;
END $function$;
--> statement-breakpoint
-- 11. „Berechnet“ am Auftrag
CREATE OR REPLACE FUNCTION sale_order_amounts(oid integer)
 RETURNS void
 LANGUAGE sql
AS $function$
  UPDATE sale_orders o SET
    amount_untaxed = coalesce((SELECT sum(subtotal) FROM sale_order_lines WHERE order_id = oid AND active AND NOT optional), 0),
    -- nur, was den Auftragswert abrechnet: Positionen dieses Auftrags, seine Abschläge und deren Abzug in der Schlussrechnung.
    -- Weiterberechnete Fremdkosten, Handlingsfee und freie Zeilen gehören nicht zum Auftragswert.
    amount_invoiced = coalesce((
      SELECT sum(il.subtotal) FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE i.kind = 'invoice' AND i.state IN ('posted', 'paid') AND il.active
        AND (il.order_line_id IN (SELECT id FROM sale_order_lines WHERE order_id = oid)
             OR (il.is_down_payment AND i.order_id = oid)
             OR il.deducts_invoice_id IN (SELECT d.id FROM invoices d WHERE d.order_id = oid))
    ), 0)
  WHERE o.id = oid;
$function$;
--> statement-breakpoint
SELECT sale_order_amounts(id) FROM sale_orders;
--> statement-breakpoint
-- 13. Wirtschaftsjahr, 16. Stand der DATEV-Übergabe
ALTER TABLE companies ADD COLUMN fiscal_year_start smallint NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE companies ADD CONSTRAINT companies_fiscal_year_ck CHECK (fiscal_year_start BETWEEN 1 AND 12);
--> statement-breakpoint
ALTER TABLE companies ADD COLUMN datev_invoices_until date;
--> statement-breakpoint
UPDATE companies c SET datev_invoices_until = (
  SELECT max(i.invoice_date) FROM datev_doc_exports x JOIN invoices i ON i.id = x.record_id WHERE x.model = 'invoice' AND i.company_id = c.id);
--> statement-breakpoint
-- 14. Feiertage nach dem Arbeitsort
ALTER TABLE employees ADD COLUMN holiday_state varchar(2);
--> statement-breakpoint
ALTER TABLE employees ADD CONSTRAINT employees_holiday_state_ck CHECK (holiday_state IS NULL OR holiday_state IN
  ('BW', 'BY', 'BE', 'BB', 'HB', 'HH', 'HE', 'MV', 'NI', 'NW', 'RP', 'SL', 'SN', 'ST', 'SH', 'TH'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_is_workday(p_emp integer, d date)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT position(extract(isodow FROM d)::text IN e.work_days) > 0
     AND kraken_holiday(d, coalesce(e.holiday_state, c.holiday_state)) IS NULL
     AND (e.entry_date IS NULL OR d >= e.entry_date)
     AND (e.exit_date IS NULL OR d <= e.exit_date)
  FROM employees e JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
  WHERE e.id = p_emp
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION payroll_surcharge_minutes(p_emp integer, p_from date, p_to date)
 RETURNS TABLE(day date, surcharge_id integer, minutes integer)
 LANGUAGE sql
 STABLE
AS $function$
  WITH emp AS (
    SELECT e.company_id, coalesce(e.holiday_state, c.holiday_state) AS holiday_state
    FROM employees e LEFT JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies)) WHERE e.id = p_emp
  ), stamps AS (
    SELECT (a.check_in AT TIME ZONE 'Europe/Berlin') AS s, (a.check_out AT TIME ZONE 'Europe/Berlin') AS e,
           coalesce(least(1, ad.net_minutes::numeric / nullif(ad.worked_minutes, 0)), 1) AS factor
    FROM attendances a
    LEFT JOIN attendance_days ad ON ad.employee_id = a.employee_id AND ad.day = kraken_local_day(a.check_in)
    WHERE a.employee_id = p_emp AND a.active AND a.check_out IS NOT NULL
      AND kraken_local_day(a.check_in) BETWEEN p_from - 1 AND p_to
  ), cal AS (
    SELECT g::date AS d FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
  ), rules AS (
    SELECT r.id, r.weekdays, r.holiday_mode, r.month_day,
           split_part(r.time_from, ':', 1)::int * 60 + split_part(r.time_from, ':', 2)::int AS f,
           CASE WHEN r.time_to = '24:00' THEN 1440 ELSE split_part(r.time_to, ':', 1)::int * 60 + split_part(r.time_to, ':', 2)::int END AS t
    FROM payroll_surcharges r, emp WHERE r.active AND (r.company_id IS NULL OR r.company_id = emp.company_id)
  ), segs AS (
    SELECT r.id, c.d, v.a, v.b
    FROM rules r CROSS JOIN cal c
    CROSS JOIN LATERAL (VALUES (r.f, CASE WHEN r.t > r.f THEN r.t ELSE 1440 END), (0, CASE WHEN r.t > r.f THEN 0 ELSE r.t END)) v(a, b)
    WHERE v.b > v.a
      AND position(extract(isodow FROM c.d)::text IN r.weekdays) > 0
      AND (r.month_day IS NULL OR to_char(c.d, 'MM-DD') = r.month_day)
      AND CASE r.holiday_mode
            WHEN 'only' THEN kraken_holiday(c.d, (SELECT holiday_state FROM emp)) IS NOT NULL
            WHEN 'exclude' THEN kraken_holiday(c.d, (SELECT holiday_state FROM emp)) IS NULL
            ELSE true END
  )
  SELECT sg.d, sg.id,
         round(sum(greatest(0, extract(epoch FROM least(st.e, sg.d::timestamp + make_interval(mins => sg.b)) - greatest(st.s, sg.d::timestamp + make_interval(mins => sg.a))) / 60) * st.factor))::int
  FROM segs sg JOIN stamps st ON st.s < sg.d::timestamp + make_interval(mins => sg.b) AND st.e > sg.d::timestamp + make_interval(mins => sg.a)
  GROUP BY sg.d, sg.id
  HAVING round(sum(greatest(0, extract(epoch FROM least(st.e, sg.d::timestamp + make_interval(mins => sg.b)) - greatest(st.s, sg.d::timestamp + make_interval(mins => sg.a))) / 60) * st.factor))::int > 0
  ORDER BY 1, 2
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION attendance_day_refresh(p_emp integer, p_day date)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  emp employees;
  comp companies;
  r record;
  lv record;
  prev_out timestamptz := NULL;
  v_first timestamptz;
  v_last timestamptz;
  worked int := 0;
  brk int := 0;
  n int := 0;
  any_open boolean := false;
  any_auto boolean := false;
  deducted int;
  net int;
  target int := 0;
  credit int := 0;
  workday boolean;
  hol text;
  fl text[] := ARRAY[]::text[];
  prev_last timestamptz;
  today date := kraken_local_day(now());
BEGIN
  SELECT * INTO emp FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO comp FROM companies WHERE id = coalesce(emp.company_id, (SELECT min(id) FROM companies));

  FOR r IN SELECT * FROM attendances WHERE employee_id = p_emp AND active AND kraken_local_day(check_in) = p_day ORDER BY check_in LOOP
    n := n + 1;
    v_first := coalesce(v_first, r.check_in);
    IF r.check_out IS NULL THEN
      any_open := true;
    ELSE
      worked := worked + r.minutes;
      v_last := greatest(v_last, r.check_out);
    END IF;
    IF r.auto_closed THEN any_auto := true; END IF;
    -- Lücken ab 15 Minuten sind Pausen im Sinne des ArbZG
    IF prev_out IS NOT NULL AND extract(epoch FROM r.check_in - prev_out) / 60 >= 15 THEN
      brk := brk + round(extract(epoch FROM r.check_in - prev_out) / 60)::int;
    END IF;
    prev_out := r.check_out;
  END LOOP;

  hol := kraken_holiday(p_day, coalesce(emp.holiday_state, comp.holiday_state));
  IF hol IS NULL AND position(extract(isodow FROM p_day)::text IN emp.work_days) > 0
     AND (emp.entry_date IS NULL OR p_day >= emp.entry_date) AND (emp.exit_date IS NULL OR p_day <= emp.exit_date)
     AND coalesce(emp.weekly_hours, 0) > 0 AND length(emp.work_days) > 0 THEN
    target := round(emp.weekly_hours * 60 / length(emp.work_days))::int;
  END IF;

  workday := target > 0;
  -- genehmigte Abwesenheit an diesem Tag
  -- (auch zwei halbe Tage, z. B. vormittags Urlaub, nachmittags krank)
  SELECT min(lt.name) AS name,
         least(1.0, sum(CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END)) AS fraction,
         sum(CASE WHEN lt.effect = 'credit' THEN CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END ELSE 0 END) AS credit_fraction,
         sum(CASE WHEN lt.effect = 'none' THEN CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END ELSE 0 END) AS none_fraction,
         string_agg(lt.name || CASE l.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END, ' + ' ORDER BY l.day_part) AS label
    INTO lv
    FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
   WHERE l.employee_id = p_emp AND l.active AND l.state = 'approved' AND p_day BETWEEN l.date_from AND l.date_to;
  IF lv.name IS NOT NULL AND target > 0 THEN
    credit := round(target * least(1.0, lv.credit_fraction))::int;
    target := target - round(target * least(1.0, lv.none_fraction))::int;
  END IF;

  -- ohne Stempel: Zeile nur für vergangene Arbeitstage (fehlt oder abwesend), nicht für Wochenenden im Urlaub
  IF n = 0 AND (p_day >= today OR NOT workday) THEN
    DELETE FROM attendance_days WHERE employee_id = p_emp AND day = p_day;
  ELSE
    deducted := greatest(0, kraken_required_break(worked) - brk);
    net := worked - deducted;
    IF v_first IS NOT NULL AND extract(hour FROM v_first AT TIME ZONE 'Europe/Berlin') < comp.attendance_early_hour THEN fl := fl || 'early'::text; END IF;
    IF any_open THEN fl := fl || 'open'::text; END IF;
    IF any_auto THEN fl := fl || 'auto'::text; END IF;
    IF deducted > 0 THEN fl := fl || 'break_deducted'::text; END IF;
    IF net > 600 THEN fl := fl || 'over10h'::text; END IF;
    IF n > 0 AND (extract(isodow FROM p_day) = 7 OR hol IS NOT NULL) THEN fl := fl || 'sunday_holiday'::text; END IF;
    -- „keine Anwesenheit“ nur, wenn keine (ganztägige) Abwesenheit eingetragen ist
    IF n = 0 AND target > 0 AND (lv.name IS NULL OR lv.fraction < 1) THEN fl := fl || 'missing'::text; END IF;
    -- an einem Tag mit Urlaubs-/Krankheitsgutschrift gearbeitet: Gutschrift und Arbeitszeit addieren sich (Überstunden) – Hinweis zur Prüfung
    IF n > 0 AND credit > 0 THEN fl := fl || 'leave_work'::text; END IF;
    -- Ruhezeit nach ArbZG § 5: mindestens 11 Stunden zum letzten Gehen am Vortag
    SELECT max(check_out) INTO prev_last FROM attendances
    WHERE employee_id = p_emp AND active AND check_out IS NOT NULL AND kraken_local_day(check_in) < p_day AND check_out > coalesce(v_first, 'infinity') - interval '11 hours';
    IF v_first IS NOT NULL AND prev_last IS NOT NULL AND v_first - prev_last < interval '11 hours' THEN fl := fl || 'rest'::text; END IF;

    INSERT INTO attendance_days AS d (employee_id, day, first_in, last_out, worked_minutes, break_minutes, deducted_minutes, net_minutes,
                                      target_minutes, balance_minutes, holiday, leave_name, leave_minutes, flags, company_id)
    -- solange jemand angemeldet ist, ist der Tag nicht fertig: noch keine Differenz
    VALUES (p_emp, p_day, v_first, v_last, worked, brk, deducted, net, target, CASE WHEN any_open THEN 0 ELSE net + credit - target END,
            hol, lv.label, credit, fl, emp.company_id)
    ON CONFLICT (employee_id, day) DO UPDATE SET
      first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, worked_minutes = EXCLUDED.worked_minutes,
      break_minutes = EXCLUDED.break_minutes, deducted_minutes = EXCLUDED.deducted_minutes, net_minutes = EXCLUDED.net_minutes,
      target_minutes = EXCLUDED.target_minutes, balance_minutes = EXCLUDED.balance_minutes, holiday = EXCLUDED.holiday,
      leave_name = EXCLUDED.leave_name, leave_minutes = EXCLUDED.leave_minutes,
      flags = EXCLUDED.flags, company_id = EXCLUDED.company_id,
      -- neue Hinweise müssen neu geprüft werden
      reviewed = d.reviewed AND d.flags @> EXCLUDED.flags,
      updated_at = now()
    WHERE (d.first_in, d.last_out, d.worked_minutes, d.break_minutes, d.deducted_minutes, d.net_minutes, d.target_minutes, d.balance_minutes,
           d.holiday, d.leave_name, d.leave_minutes, d.flags)
      IS DISTINCT FROM (EXCLUDED.first_in, EXCLUDED.last_out, EXCLUDED.worked_minutes, EXCLUDED.break_minutes, EXCLUDED.deducted_minutes,
                        EXCLUDED.net_minutes, EXCLUDED.target_minutes, EXCLUDED.balance_minutes, EXCLUDED.holiday, EXCLUDED.leave_name,
                        EXCLUDED.leave_minutes, EXCLUDED.flags);
  END IF;

  -- Saldo: abgeschlossene Tage (heute zählt erst morgen)
  UPDATE employees SET overtime_minutes = attendance_account(p_emp, today)
  WHERE id = p_emp AND overtime_minutes IS DISTINCT FROM attendance_account(p_emp, today);
END $function$;
--> statement-breakpoint
-- 15. Überschneidung: vormittags und nachmittags am selben Tag sind keine
ALTER TABLE leaves DROP CONSTRAINT leaves_no_overlap;
--> statement-breakpoint
ALTER TABLE leaves ADD CONSTRAINT leaves_no_overlap EXCLUDE USING gist (
  employee_id WITH =,
  daterange(date_from, date_to, '[]') WITH &&,
  int4range(CASE WHEN day_part = 'pm' THEN 1 ELSE 0 END, CASE WHEN day_part = 'am' THEN 1 ELSE 2 END) WITH &&
) WHERE (active AND state IN ('requested', 'approved'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_sick_cuts_vacation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  k text;
  v record;
  span text;
  head_days numeric;
  tail_days numeric;
  tail_id int;
  what text;
  cut_from date;
  cut_to date;
  cuts int := 0;
BEGIN
  SELECT kind INTO k FROM leave_types WHERE id = NEW.type_id;
  IF k IS DISTINCT FROM 'sick' OR NOT NEW.active THEN RETURN NEW; END IF;
  span := to_char(NEW.date_from, 'DD.MM.YYYY') || CASE WHEN NEW.date_to <> NEW.date_from THEN '–' || to_char(NEW.date_to, 'DD.MM.YYYY') ELSE '' END;
  PERFORM set_config('kraken.leave_adjust', 'on', true);
  FOR v IN SELECT l.* FROM leaves l JOIN leave_types t ON t.id = l.type_id
           WHERE l.employee_id = NEW.employee_id AND l.active AND l.state IN ('requested', 'approved') AND t.deducts_vacation
             AND l.date_from <= NEW.date_to AND l.date_to >= NEW.date_from
             -- halber Urlaubstag in der anderen Tageshälfte bleibt
             AND NOT (NEW.day_part <> 'full' AND l.day_part <> 'full' AND NEW.day_part <> l.day_part)
           ORDER BY l.date_from FOR UPDATE OF l LOOP
    -- Arbeitstage vor und nach der Krankheit (Wochenenden und Feiertage zählen nicht)
    head_days := CASE WHEN v.date_from < NEW.date_from
      THEN coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, v.date_from, NEW.date_from - 1, v.day_part)), 0) ELSE 0 END;
    tail_days := CASE WHEN v.date_to > NEW.date_to
      THEN coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, NEW.date_to + 1, v.date_to, v.day_part)), 0) ELSE 0 END;
    -- erst den bisherigen Eintrag kürzen bzw. stornieren (sonst überschneidet sich der neue Abschnitt mit ihm)
    IF head_days > 0 THEN
      UPDATE leaves SET date_to = NEW.date_from - 1, updated_at = now() WHERE id = v.id;
    ELSE
      UPDATE leaves SET state = 'cancelled', updated_at = now() WHERE id = v.id;
    END IF;
    tail_id := NULL;
    IF tail_days > 0 THEN
      -- Rest nach der Krankheit als eigener Abschnitt (gleicher Status, gleiche Entscheidung)
      INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, state, approver_id, decided_by, decided_at, note,
                          created_by, updated_by)
      VALUES (v.employee_id, v.type_id, NEW.date_to + 1, v.date_to, v.day_part, v.state, v.approver_id, v.decided_by, v.decided_at,
              left(coalesce(v.note || ' · ', '') || 'Fortsetzung nach Krankmeldung ' || span, 500), NEW.created_by, NEW.created_by)
      RETURNING id INTO tail_id;
    END IF;
    -- herausgenommene Urlaubstage festhalten (nur wenn Arbeitstage darin liegen)
    cut_from := greatest(v.date_from, NEW.date_from);
    cut_to := least(v.date_to, NEW.date_to);
    IF coalesce((SELECT sum(fraction) FROM leave_days_of(v.employee_id, cut_from, cut_to, v.day_part)), 0) > 0 THEN
      INSERT INTO leave_sick_cuts (sick_leave_id, vacation_leave_id, tail_leave_id, employee_id, type_id, date_from, date_to, day_part, state,
                                   approver_id, decided_by, decided_at, shortened, company_id)
      VALUES (NEW.id, v.id, tail_id, v.employee_id, v.type_id, cut_from, cut_to, v.day_part, v.state,
              v.approver_id, v.decided_by, v.decided_at, head_days > 0, v.company_id);
      cuts := cuts + 1;
    END IF;
    what := CASE WHEN head_days > 0 THEN 'gekürzt' WHEN tail_id IS NOT NULL THEN 'storniert, der Urlaub danach steht als eigener Eintrag'
                 ELSE 'storniert' END;
    INSERT INTO messages (model, record_id, body, created_by)
    VALUES ('leave', v.id, 'Wegen Krankmeldung ' || span || ' ' || what || ' – die Krankheitstage gehen zurück aufs Urlaubskonto (BUrlG § 9)'
            || CASE WHEN head_days > 0 AND tail_id IS NOT NULL THEN '; der Urlaub danach steht als eigener Eintrag.' ELSE '.' END
            || ' Wird die Krankmeldung storniert (z. B. weil keine AU kommt), steht der Urlaub wieder.', NEW.created_by);
  END LOOP;
  PERFORM set_config('kraken.leave_adjust', '', true);
  IF cuts > 0 THEN
    -- Gutschrift nur mit ärztlichem Attest (BUrlG § 9) – auch für den ersten Krankheitstag
    NEW.certificate_required := true;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION expense_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  e employees;
  emp_user int;
  r expense_rates;
  rb expense_rates;
  recalc boolean;
  h numeric;
  cut numeric := 0;
  proj_user int;
  mgr_user int;
  today date := kraken_local_day(now());
  km text;
  ctry expense_countries;
  base numeric;
  fullrate numeric;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  emp_user := e.user_id;
  NEW.company_id := e.company_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Übergabe an die Lohnabrechnung bleibt alles, wie es war
    IF OLD.exported_in IS NOT NULL THEN
      IF (to_jsonb(NEW) - 'updated_at' - 'updated_by') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by') THEN
        RAISE EXCEPTION 'Dieser Eintrag ist schon an die Lohnabrechnung übergeben und lässt sich nicht mehr ändern' USING ERRCODE = 'KR409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'draft' AND NEW.state IN ('submitted', 'cancelled'))
      OR (OLD.state = 'submitted' AND NEW.state IN ('approved', 'rejected', 'draft'))
      OR (OLD.state = 'rejected' AND NEW.state = 'draft')
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state <> 'draft' AND
       (NEW.employee_id, NEW.kind, NEW.day, NEW.project_id, NEW.trip, NEW.time_from, NEW.time_to, NEW.breakfast, NEW.lunch, NEW.dinner,
        NEW.rate_id, NEW.quantity, NEW.from_place, NEW.to_place, NEW.category, NEW.merchant, NEW.receipt_amount, NEW.description, NEW.trip_id, NEW.paid_by, NEW.country_id)
       IS DISTINCT FROM
       (OLD.employee_id, OLD.kind, OLD.day, OLD.project_id, OLD.trip, OLD.time_from, OLD.time_to, OLD.breakfast, OLD.lunch, OLD.dinner,
        OLD.rate_id, OLD.quantity, OLD.from_place, OLD.to_place, OLD.category, OLD.merchant, OLD.receipt_amount, OLD.description, OLD.trip_id, OLD.paid_by, OLD.country_id) THEN
      RAISE EXCEPTION 'Nach dem Einreichen lässt sich der Eintrag nicht mehr ändern – bitte zurückziehen und dann ändern' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Eigene Spesen kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
    IF NEW.state = 'draft' AND OLD.state <> 'draft' THEN
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
    END IF;
    -- der Ablehnungsgrund bleibt beim Überarbeiten stehen und verschwindet mit dem erneuten Einreichen
    IF NEW.state = 'submitted' AND OLD.state <> 'submitted' THEN NEW.reject_reason := NULL; END IF;
    recalc := OLD.state = 'draft';
  ELSE
    IF NEW.state NOT IN ('draft', 'submitted') THEN NEW.state := 'draft'; END IF;
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.reject_reason := NULL;
    NEW.exported_in := NULL;
    recalc := true;
  END IF;

  IF recalc THEN
    IF NEW.day > today THEN
      RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
    END IF;
    NEW.hours := NULL;
    IF NEW.trip_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM expense_trips t WHERE t.id = NEW.trip_id AND t.employee_id = NEW.employee_id AND t.active) THEN
      RAISE EXCEPTION 'Diese Dienstreise gehört nicht zu dieser Person' USING ERRCODE = 'KR400', HINT = 'tripId';
    END IF;
    IF NEW.kind NOT IN ('lodging') THEN NEW.paid_by := 'employee'; END IF;
    IF NEW.kind NOT IN ('meal', 'lodging_flat') THEN NEW.country_id := NULL; END IF;
    IF NEW.country_id IS NOT NULL THEN
      ctry := expense_country_at(NEW.country_id, NEW.day);
      IF ctry.id IS NULL THEN
        RAISE EXCEPTION 'Für dieses Reiseziel fehlt der Satz (Spesen › Auslandssätze)' USING ERRCODE = 'KR400', HINT = 'countryId';
      END IF;
    END IF;

    IF NEW.kind = 'meal' THEN
      IF NEW.trip IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, wie lange Sie unterwegs waren' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = NEW.employee_id AND l.active AND l.state = 'approved'
                 AND l.day_part = 'full' AND NEW.day BETWEEN l.date_from AND l.date_to) THEN
        RAISE EXCEPTION 'An diesem Tag ist eine Abwesenheit (Urlaub, Krankheit …) eingetragen' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF EXISTS (SELECT 1 FROM expenses x WHERE x.employee_id = NEW.employee_id AND x.day = NEW.day AND x.kind = 'meal' AND x.active
                 AND x.state IN ('draft', 'submitted', 'approved') AND x.id <> coalesce(NEW.id, 0)) THEN
        RAISE EXCEPTION 'Für diesen Tag gibt es schon eine Verpflegungspauschale' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF NEW.trip = 'day' THEN
        IF NEW.time_from IS NULL OR NEW.time_to IS NULL THEN
          RAISE EXCEPTION 'Bitte Abfahrt und Rückkehr angeben' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        IF NEW.time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR NEW.time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
          RAISE EXCEPTION 'Uhrzeit bitte als HH:MM angeben, z. B. 06:30' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        h := extract(epoch FROM (NEW.time_to::time - NEW.time_from::time)) / 3600;
        -- Rückkehr am Folgetag ohne Übernachtung (EStG § 9 Abs. 4a S. 3 Nr. 3): zählt zusammen, eine Pauschale
        IF h <= 0 THEN
          h := h + 24;
        END IF;
        IF h >= 24 THEN
          RAISE EXCEPTION 'Bei 24 Stunden unterwegs bitte als mehrtägige Reise (An-/Abreise) erfassen' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        NEW.hours := round(h, 1);
        IF h <= 8 THEN
          RAISE EXCEPTION 'Bei höchstens 8 Stunden Abwesenheit gibt es keine Pauschale' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        r := expense_rate('meal_8h', NEW.day, NEW.company_id);
      ELSIF NEW.trip IN ('arrival', 'departure') THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_travel', NEW.day, NEW.company_id);
      ELSIF NEW.trip = 'full' THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_24h', NEW.day, NEW.company_id);
      ELSE
        RAISE EXCEPTION 'Unbekannte Art der Abwesenheit' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Satz der Verpflegungspauschale (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      -- gestellte Mahlzeiten kürzen um 20 % (Frühstück) bzw. 40 % (Mittag, Abend) der 24-Stunden-Pauschale
      rb := expense_rate('meal_24h', NEW.day, NEW.company_id);
      IF ctry.id IS NOT NULL THEN
        -- Ausland: Satz des Reiseziels (An-/Abreisetag und mehr als 8 Std. = zweite Spalte); Kürzung von der 24-Stunden-Pauschale des Landes
        base := CASE WHEN NEW.trip = 'full' THEN ctry.meal_24h ELSE ctry.meal_8h END;
        fullrate := ctry.meal_24h;
      ELSE
        base := r.amount;
        fullrate := coalesce(rb.amount, r.amount);
      END IF;
      cut := (CASE WHEN NEW.breakfast THEN 0.2 ELSE 0 END + CASE WHEN NEW.lunch THEN 0.4 ELSE 0 END + CASE WHEN NEW.dinner THEN 0.4 ELSE 0 END) * fullrate;
      NEW.rate_id := r.id;
      NEW.quantity := 1;
      NEW.amount := greatest(round(base - cut, 2), 0);
      NEW.taxfree_amount := NEW.amount;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := 'Verpflegung ' || to_char(NEW.day, 'DD.MM.YYYY') || CASE NEW.trip WHEN 'arrival' THEN ' (Anreise)' WHEN 'departure' THEN ' (Abreise)' WHEN 'full' THEN ' (ganztägig)' ELSE '' END || CASE WHEN ctry.id IS NOT NULL THEN ' · ' || ctry.name ELSE '' END;

    ELSIF NEW.kind = 'tariff' THEN
      SELECT * INTO r FROM expense_rates WHERE id = NEW.rate_id;
      IF r.id IS NULL OR r.kind <> 'tariff' OR NOT r.active THEN
        RAISE EXCEPTION 'Bitte eine Auslöse wählen' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      IF r.valid_from > NEW.day OR (r.company_id IS NOT NULL AND r.company_id <> NEW.company_id) THEN
        RAISE EXCEPTION 'Dieser Satz gilt an dem Tag nicht' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <= 0 OR NEW.quantity > 31 THEN
        RAISE EXCEPTION 'Anzahl bitte zwischen 0,01 und 31' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      NEW.amount := round(r.amount * NEW.quantity, 2);
      NEW.taxfree_amount := round(least(coalesce(r.taxfree_amount, r.amount), r.amount) * NEW.quantity, 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := r.name || ' ' || to_char(NEW.day, 'DD.MM.YYYY');

    ELSIF NEW.kind = 'mileage' THEN
      r := expense_rate('mileage_car', NEW.day, NEW.company_id);
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Kilometersatz (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.quantity IS NULL OR NEW.quantity <= 0 OR NEW.quantity > 5000 THEN
        RAISE EXCEPTION 'Kilometer bitte zwischen 0,1 und 5000' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      IF coalesce(trim(NEW.from_place), '') = '' OR coalesce(trim(NEW.to_place), '') = '' THEN
        RAISE EXCEPTION 'Bitte Start und Ziel der Fahrt angeben' USING ERRCODE = 'KR400', HINT = 'fromPlace';
      END IF;
      NEW.rate_id := r.id;
      NEW.amount := round(NEW.quantity * r.amount, 2);
      NEW.taxfree_amount := round(NEW.quantity * least(coalesce(r.taxfree_amount, r.amount), r.amount), 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      km := replace(trim(to_char(NEW.quantity, 'FM99990.0')), '.', ',');
      NEW.name := 'Fahrt ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || km || ' km)';

    ELSIF NEW.kind = 'receipt' THEN
      IF NEW.category IS NULL OR NEW.category NOT IN ('fuel', 'parking', 'material', 'purchase', 'train', 'flight', 'taxi', 'rental', 'other') THEN
        RAISE EXCEPTION 'Bitte angeben, wofür der Beleg ist' USING ERRCODE = 'KR400', HINT = 'category';
      END IF;
      IF NEW.receipt_amount IS NULL OR NEW.receipt_amount <= 0 OR NEW.receipt_amount > 50000 THEN
        RAISE EXCEPTION 'Betrag bitte größer als 0 und höchstens 50.000 €' USING ERRCODE = 'KR400', HINT = 'receiptAmount';
      END IF;
      r := expense_rate('receipt', NEW.day, NEW.company_id);
      NEW.rate_id := r.id;
      NEW.amount := NEW.receipt_amount;
      NEW.taxfree_amount := NEW.receipt_amount;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.quantity := NULL; NEW.from_place := NULL; NEW.to_place := NULL;
      NEW.name := 'Beleg ' || CASE NEW.category WHEN 'fuel' THEN 'Tanken' WHEN 'parking' THEN 'Parken/Maut' WHEN 'material' THEN 'Material/Werkzeug'
                                                 WHEN 'purchase' THEN 'Einkauf für die Firma' WHEN 'train' THEN 'Bahn' WHEN 'flight' THEN 'Flug' WHEN 'taxi' THEN 'Taxi/ÖPNV' WHEN 'rental' THEN 'Mietwagen' ELSE 'Sonstiges' END
                  || ' ' || replace(to_char(NEW.receipt_amount, 'FM999990.00'), '.', ',') || ' € ' || to_char(NEW.day, 'DD.MM.YYYY');
    ELSIF NEW.kind = 'lodging' THEN
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <> trunc(NEW.quantity) OR NEW.quantity < 1 OR NEW.quantity > 60 THEN
        RAISE EXCEPTION 'Anzahl der Nächte bitte zwischen 1 und 60' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      IF NEW.paid_by NOT IN ('employee', 'company') THEN
        RAISE EXCEPTION 'Bitte angeben, wer die Übernachtung bezahlt hat' USING ERRCODE = 'KR400', HINT = 'paidBy';
      END IF;
      IF NEW.paid_by = 'employee' THEN
        IF NEW.receipt_amount IS NULL OR NEW.receipt_amount <= 0 OR NEW.receipt_amount > 50000 THEN
          RAISE EXCEPTION 'Betrag der Hotelrechnung bitte größer als 0 und höchstens 50.000 €' USING ERRCODE = 'KR400', HINT = 'receiptAmount';
        END IF;
        NEW.amount := NEW.receipt_amount;
        NEW.taxfree_amount := NEW.receipt_amount;
      ELSE
        -- von der Firma gebucht (z. B. vom Einkauf): nichts zu erstatten, der Eintrag dokumentiert die Reise
        NEW.amount := 0;
        NEW.taxfree_amount := 0;
      END IF;
      r := expense_rate('receipt', NEW.day, NEW.company_id);
      NEW.rate_id := r.id;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL;
      NEW.name := 'Übernachtung ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || NEW.quantity::int || CASE WHEN NEW.quantity = 1 THEN ' Nacht' ELSE ' Nächte' END
                  || CASE WHEN NEW.paid_by = 'company' THEN ', von der Firma gebucht' ELSE '' END || ')';

    ELSIF NEW.kind = 'lodging_flat' THEN
      r := expense_rate('lodging_flat', NEW.day, NEW.company_id);
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Satz der Übernachtungspauschale (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <> trunc(NEW.quantity) OR NEW.quantity < 1 OR NEW.quantity > 60 THEN
        RAISE EXCEPTION 'Anzahl der Nächte bitte zwischen 1 und 60' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      NEW.rate_id := r.id;
      IF ctry.id IS NOT NULL THEN
        NEW.amount := round(ctry.lodging * NEW.quantity, 2);
        NEW.taxfree_amount := NEW.amount;
      ELSE
        NEW.amount := round(r.amount * NEW.quantity, 2);
        NEW.taxfree_amount := round(least(coalesce(r.taxfree_amount, r.amount), r.amount) * NEW.quantity, 2);
      END IF;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := 'Übernachtungspauschale ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || NEW.quantity::int || CASE WHEN NEW.quantity = 1 THEN ' Nacht' ELSE ' Nächte' END || ')' || CASE WHEN ctry.id IS NOT NULL THEN ' · ' || ctry.name ELSE '' END;
    ELSE
      RAISE EXCEPTION 'Unbekannte Art von Spesen' USING ERRCODE = 'KR400', HINT = 'kind';
    END IF;
  END IF;

  -- Einreichen: Beleg dabei? Wer prüft?
  IF NEW.state = 'submitted' AND (TG_OP = 'INSERT' OR OLD.state <> 'submitted') THEN
    IF (NEW.kind = 'receipt' OR (NEW.kind = 'lodging' AND NEW.paid_by = 'employee')) AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.model = 'expense' AND a.record_id = NEW.id) THEN
      IF NEW.kind = 'lodging' THEN
        RAISE EXCEPTION 'Bitte das Foto oder die Datei der Hotelrechnung anhängen' USING ERRCODE = 'KR400';
      END IF;
      RAISE EXCEPTION 'Bitte das Foto oder die Datei des Belegs anhängen' USING ERRCODE = 'KR400';
    END IF;
    SELECT pe.user_id INTO proj_user FROM projects p JOIN employees pe ON pe.id = p.manager_id WHERE p.id = NEW.project_id AND pe.active;
    SELECT m.user_id INTO mgr_user FROM employees m WHERE m.id = e.manager_id AND m.active;
    NEW.approver_id := (SELECT c FROM unnest(ARRAY[proj_user, e.leave_approver_id, mgr_user]) WITH ORDINALITY AS t(c, n)
                        WHERE c IS NOT NULL AND c IS DISTINCT FROM emp_user ORDER BY n LIMIT 1);
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint

-- Entwurf mit weiterberechneten Kosten löschen: die Kosten werden wieder frei (statt Fremdschlüssel-Fehler)
ALTER TABLE vendor_bill_lines DROP CONSTRAINT vendor_bill_lines_rebill_invoice_id_invoices_id_fk;
--> statement-breakpoint
ALTER TABLE vendor_bill_lines ADD CONSTRAINT vendor_bill_lines_rebill_invoice_id_invoices_id_fk
  FOREIGN KEY (rebill_invoice_id) REFERENCES invoices(id) ON DELETE SET NULL;
