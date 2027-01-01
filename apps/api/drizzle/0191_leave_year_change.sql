-- Urlaub über den Jahreswechsel: Resturlaub wurde je Kalenderjahr geprüft und der Übertrag dabei zu hoch angesetzt. Ein offener
-- Antrag im alten Jahr und ein Antrag im neuen konnten dieselben Tage verbrauchen, und Urlaub nach dem Stichtag durfte einen
-- Übertrag nutzen, der bis dahin verfallen ist. Nach der Genehmigung stand das Konto im Minus.
-- Außerdem ging der Resturlaub verloren, wenn jemand im alten Jahr noch gar keine Abwesenheit hatte (z. B. Eintritt im Oktober).
-- leave_vacation_account = bisherige Rechnung von leave_vacation_balance, dazu wählbar: Tag, offene Anträge als genommen, ohne eine Abwesenheit
CREATE OR REPLACE FUNCTION public.leave_vacation_account(p_emp integer, p_year integer, p_today date, p_requested boolean, p_skip integer)
 RETURNS TABLE(year integer, entitlement numeric, adjusted numeric, carried numeric, expired numeric, taken numeric, planned numeric, remaining numeric, carry_until date)
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
  e employees;
  c companies;
  y int;
  y0 int;
  prev numeric := 0;
  today date := p_today;
  deadline date;
  taken_before numeric;
  -- Teil des Übertrags, der schon an einem Stichtag wegen Krankheit stehen blieb (verfällt am nächsten Stichtag: 15 Monate)
  held numeric := 0;
  held_in numeric;
  rest numeric;
  sick boolean;
  noticed boolean;
  used_since date;
  known int;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO c FROM companies WHERE id = coalesce(e.company_id, (SELECT min(id) FROM companies));
  -- Das Konto beginnt im ersten Jahr mit Einträgen (Abwesenheit oder Korrektur), nie vor dem Eintritt.
  -- Davor ist nichts bekannt: Resturlaub bei Einführung als Korrektur „Übertrag aus dem Vorjahr“ eintragen.
  y0 := least(
    p_year,
    coalesce((SELECT min(extract(year FROM l.date_from))::int FROM leaves l WHERE l.employee_id = p_emp AND l.active AND l.id IS DISTINCT FROM p_skip), p_year),
    coalesce((SELECT min(a.year) FROM leave_adjustments a WHERE a.employee_id = p_emp), p_year));
  -- Auch ohne Einträge bekannt ist das Konto, wenn die Person erst kam, als Abwesenheiten schon in Kraken geführt wurden (angelegt
  -- spätestens einen Monat nach dem Eintritt), sonst ab dem ersten vollen Jahr danach. Wer noch keinen Urlaub genommen hat, verlöre
  -- sonst zum Jahreswechsel seinen ganzen Rest.
  SELECT min(created_at)::date INTO used_since FROM leaves;
  known := CASE WHEN e.entry_date >= used_since AND e.created_at::date <= e.entry_date + 31 THEN extract(year FROM e.entry_date)::int
                ELSE greatest(extract(year FROM e.created_at)::int, extract(year FROM used_since)::int) + 1 END;
  y0 := least(y0, known);
  y0 := greatest(y0, coalesce(extract(year FROM e.entry_date)::int, y0), p_year - 10);
  -- Eintritt erst nach diesem Jahr: leeres Konto statt NULL (sonst scheitert das Anlegen mit künftigem Eintritt)
  leave_vacation_account.year := p_year;
  entitlement := 0; adjusted := 0; carried := 0; expired := 0; taken := 0; planned := 0; remaining := 0;
  carry_until := to_date(p_year || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
  FOR y IN y0..p_year LOOP
    deadline := to_date(y || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
    leave_vacation_account.year := y;
    entitlement := leave_entitlement(p_emp, y);
    adjusted := coalesce((SELECT sum(a.days) FROM leave_adjustments a WHERE a.employee_id = p_emp AND a.year = y), 0);
    SELECT coalesce(sum(d.fraction) FILTER (WHERE l.state = 'approved' OR p_requested), 0),
           coalesce(sum(d.fraction) FILTER (WHERE (l.state = 'approved' OR p_requested) AND d.day <= deadline), 0),
           coalesce(sum(d.fraction) FILTER (WHERE l.state = 'requested'), 0)
      INTO taken, taken_before, planned
      FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
      CROSS JOIN LATERAL leave_days_of(l.employee_id, greatest(l.date_from, make_date(y, 1, 1)), least(l.date_to, make_date(y, 12, 31)), l.day_part) d
     WHERE l.employee_id = p_emp AND l.active AND lt.deducts_vacation AND l.state IN ('approved', 'requested')
       AND l.date_from <= make_date(y, 12, 31) AND l.date_to >= make_date(y, 1, 1) AND l.id IS DISTINCT FROM p_skip;
    carried := prev;
    held_in := held;
    held := 0;
    expired := 0;
    IF today > deadline AND carried > 0 THEN
      -- genommener Urlaub verbraucht zuerst den ältesten Übertrag
      rest := greatest(0, carried - taken_before);
      sick := EXISTS (SELECT 1 FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
                       WHERE l.employee_id = p_emp AND l.active AND l.state = 'approved' AND lt.kind = 'sick'
                         AND deadline BETWEEN l.date_from AND l.date_to);
      noticed := EXISTS (SELECT 1 FROM vacation_notices n WHERE n.employee_id = p_emp AND n.year = y - 1 AND n.notified_on < deadline);
      IF sick THEN
        -- am Stichtag krank: Übertrag bleibt stehen; was schon ein Jahr länger stand (15 Monate), verfällt jetzt
        expired := greatest(0, held_in - taken_before);
        held := rest - expired;
      ELSIF noticed THEN
        expired := rest;
      END IF;
      -- ohne Hinweis verfällt nichts: Der Rest kommt zum neuen Jahr und verfällt erst nach einem Hinweis für dieses Jahr
    END IF;
    remaining := entitlement + adjusted + carried - expired - taken;
    -- nach dem Stichtag genommener Urlaub verbraucht zuerst den stehen gebliebenen Übertrag
    held := least(greatest(0, held - (taken - taken_before)), greatest(0, remaining));
    carry_until := deadline;
    prev := remaining;
  END LOOP;
  RETURN NEXT;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_vacation_balance(p_emp integer, p_year integer)
 RETURNS TABLE(year integer, entitlement numeric, adjusted numeric, carried numeric, expired numeric, taken numeric, planned numeric, remaining numeric, carry_until date)
 LANGUAGE sql STABLE
AS $function$
  SELECT * FROM leave_vacation_account(p_emp, p_year, kraken_local_day(now()), false, NULL)
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.leave_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  e employees;
  lt leave_types;
  emp_user int;
  -- Urlaub wird durch eine Krankmeldung gekürzt (leave_sick_cuts_vacation): Zeitraum und Status bleiben wie gesetzt
  adjusting boolean := coalesce(current_setting('kraken.leave_adjust', true), '') = 'on';
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  SELECT * INTO lt FROM leave_types WHERE id = NEW.type_id;
  emp_user := e.user_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Entscheidung bleiben Zeitraum und Art fest – stornieren und neu beantragen
    IF OLD.state <> 'requested' AND NOT adjusting AND (NEW.employee_id, NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part)
                                     IS DISTINCT FROM (OLD.employee_id, OLD.type_id, OLD.date_from, OLD.date_to, OLD.day_part) THEN
      RAISE EXCEPTION 'Entschiedene Abwesenheiten lassen sich nicht mehr ändern – bitte stornieren und neu eintragen' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'requested' AND NEW.state IN ('approved', 'rejected', 'cancelled'))
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Eigene Anträge kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
  ELSIF adjusting THEN
    NULL; -- abgespaltener Teil eines Urlaubs: Status und Entscheidung wie beim ursprünglichen Antrag
  ELSE
    -- neu: Arten ohne Freigabe (z. B. Krankmeldung) gelten sofort
    IF lt.needs_approval THEN
      NEW.state := 'requested';
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
    ELSE
      NEW.state := 'approved';
      NEW.decided_by := NEW.created_by;
      NEW.decided_at := now();
    END IF;
    IF NEW.approver_id IS NULL THEN
      NEW.approver_id := coalesce(e.leave_approver_id, (SELECT m.user_id FROM employees m WHERE m.id = e.manager_id AND m.active));
    END IF;
    IF NEW.approver_id = emp_user THEN
      NEW.approver_id := NULL;
    END IF;
  END IF;

  IF NOT lt.active AND (TG_OP = 'INSERT' OR NEW.type_id <> OLD.type_id) THEN
    RAISE EXCEPTION 'Diese Abwesenheitsart ist archiviert' USING ERRCODE = 'KR400', HINT = 'typeId';
  END IF;

  NEW.company_id := e.company_id;
  NEW.days := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, NEW.date_from, NEW.date_to, NEW.day_part)), 0);
  IF NEW.days = 0 THEN
    RAISE EXCEPTION 'Im gewählten Zeitraum liegt kein Arbeitstag (Wochenende, Feiertag oder außerhalb der Beschäftigung)'
      USING ERRCODE = 'KR400', HINT = 'dateTo';
  END IF;
  NEW.certificate_required := lt.certificate_after_days IS NOT NULL AND (NEW.date_to - NEW.date_from + 1) > lt.certificate_after_days;
  -- Krankheit im Urlaub: Die Tage gehen nur mit ärztlichem Attest zurück aufs Konto (BUrlG § 9) – AU ab dem ersten Tag
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM leave_sick_cuts WHERE sick_leave_id = NEW.id) THEN
    NEW.certificate_required := true;
  END IF;
  NEW.name := lt.name || ' ' || CASE
    WHEN NEW.date_from = NEW.date_to THEN to_char(NEW.date_from, 'DD.MM.YYYY')
      || CASE NEW.day_part WHEN 'am' THEN ' (vormittags)' WHEN 'pm' THEN ' (nachmittags)' ELSE '' END
    WHEN extract(year FROM NEW.date_from) = extract(year FROM NEW.date_to) THEN to_char(NEW.date_from, 'DD.MM.') || '–' || to_char(NEW.date_to, 'DD.MM.YYYY')
    ELSE to_char(NEW.date_from, 'DD.MM.YYYY') || '–' || to_char(NEW.date_to, 'DD.MM.YYYY') END;

  -- Ob der Resturlaub reicht, prüft leave_balance_check nach dem Speichern (auch in den Folgejahren)
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION leave_balance_check()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  lt leave_types;
  y int;
  y_from int := extract(year FROM NEW.date_from)::int;
  y_to int := extract(year FROM NEW.date_to)::int;
  y_last int;
  need numeric;
  a record;   -- Konto mit dieser Abwesenheit
  b record;   -- Konto ohne sie
  num text;
BEGIN
  -- durch eine Krankmeldung gekürzter Urlaub (leave_sick_cuts_vacation) gibt nur Tage zurück
  IF coalesce(current_setting('kraken.leave_adjust', true), '') = 'on' THEN RETURN NULL; END IF;
  SELECT * INTO lt FROM leave_types WHERE id = NEW.type_id;
  IF NOT lt.deducts_vacation OR NOT NEW.active OR NEW.state NOT IN ('requested', 'approved') THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND OLD.active
     AND (NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part, NEW.employee_id) IS NOT DISTINCT FROM (OLD.type_id, OLD.date_from, OLD.date_to, OLD.day_part, OLD.employee_id)
     AND NOT (NEW.state = 'approved' AND OLD.state = 'requested') THEN RETURN NULL; END IF;

  -- bis zum letzten Jahr, in dem schon Urlaub steht: Was hier genommen wird, fehlt dort als Übertrag
  SELECT least(y_to + 5, greatest(y_to, max(extract(year FROM l.date_to))::int)) INTO y_last
    FROM leaves l JOIN leave_types t ON t.id = l.type_id
    WHERE l.employee_id = NEW.employee_id AND l.active AND t.deducts_vacation AND l.state IN ('requested', 'approved');
  FOR y IN y_from .. y_last LOOP
    -- vorausschauend: offene Anträge zählen als genommen, ein Übertrag mit Hinweis gilt nur bis zum Stichtag
    SELECT * INTO a FROM leave_vacation_account(NEW.employee_id, y, 'infinity', true, NULL);
    CONTINUE WHEN a.remaining >= 0;
    IF y <= y_to THEN
      need := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, greatest(NEW.date_from, make_date(y, 1, 1)),
                                                                least(NEW.date_to, make_date(y, 12, 31)), NEW.day_part)), 0);
      CONTINUE WHEN need = 0;
      SELECT * INTO b FROM leave_vacation_account(NEW.employee_id, y, kraken_local_day(now()), true, NULL);
      RAISE EXCEPTION 'Nicht genug Resturlaub % (frei: % Tage, beantragt: % Tage)%', y,
        replace(trim(to_char(a.remaining + need, 'FM9990.0')), '.', ','), replace(trim(to_char(need, 'FM9990.0')), '.', ','),
        CASE WHEN a.expired > b.expired THEN ' – der Übertrag aus dem Vorjahr verfällt am ' || to_char(a.carry_until, 'DD.MM.YYYY') ELSE '' END
        USING ERRCODE = 'KR400', HINT = 'dateTo';
    END IF;
    SELECT * INTO b FROM leave_vacation_account(NEW.employee_id, y, 'infinity', true, NEW.id);
    IF a.remaining < b.remaining THEN
      num := replace(trim(to_char(-a.remaining, 'FM9990.0')), '.', ',');
      RAISE EXCEPTION 'Nicht genug Resturlaub: Der Übertrag ist % schon verplant, dort fehlten dann % Tage', y, num USING ERRCODE = 'KR400', HINT = 'dateTo';
    END IF;
  END LOOP;
  RETURN NULL;
END $function$;
--> statement-breakpoint
CREATE TRIGGER leave_balance_check AFTER INSERT OR UPDATE ON leaves FOR EACH ROW EXECUTE FUNCTION leave_balance_check();
--> statement-breakpoint
-- „Resturlaub“ am Mitarbeiter gleich richtig, nicht erst mit dem nächsten Tageslauf
SELECT leave_refresh_all();
