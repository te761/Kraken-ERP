-- Logikprüfung, Punkte 2–4 (Urlaub):
--  2. Eintrittsjahr: Wer die Wartezeit (6 Monate) im Kalenderjahr erfüllt, hat den vollen gesetzlichen Jahresurlaub
--     (BUrlG §§ 4, 5) – bisher wurde auch dann gezwölftelt.
--  3. Übertrag verfällt nur, wenn der Arbeitgeber rechtzeitig auf den Resturlaub und den Verfall hingewiesen hat
--     (BAG 9 AZR 541/15, EuGH C-684/16) und der Mitarbeiter am Stichtag nicht krank ist (dann frühestens 15 Monate
--     nach Ende des Urlaubsjahres, BAG 9 AZR 245/19). Hinweise stehen in vacation_notices.
--  4. Krankheit im Urlaub: Die Kürzung wird festgehalten (leave_sick_cuts), die Krankmeldung braucht dann ein Attest
--     (BUrlG § 9), und wird sie storniert oder abgelehnt, steht der gekürzte Urlaub wieder.

-- 2. Anspruch je Jahr
CREATE OR REPLACE FUNCTION leave_entitlement(p_emp integer, p_year integer)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
  e employees;
  c companies;
  base numeric;
  s date;
  t date;
  months int;
  x numeric;
  wait_end date;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT * INTO c FROM companies WHERE id = coalesce(e.company_id, (SELECT min(id) FROM companies));
  base := coalesce(e.vacation_days, round(c.vacation_days * length(e.work_days) / 5.0, 1));
  s := greatest(make_date(p_year, 1, 1), coalesce(e.entry_date, make_date(p_year, 1, 1)));
  t := least(make_date(p_year, 12, 31), coalesce(e.exit_date, make_date(p_year, 12, 31)));
  IF t < s THEN RETURN 0; END IF;
  IF s = make_date(p_year, 1, 1) AND t = make_date(p_year, 12, 31) THEN RETURN base; END IF;
  months := (extract(year FROM age(t + 1, s)) * 12 + extract(month FROM age(t + 1, s)))::int;
  x := base * months / 12.0;
  x := CASE WHEN x - floor(x) >= 0.5 THEN ceil(x) ELSE round(x, 1) END;
  -- Volle Wartezeit (6 Monate, § 4) bis zum Jahresende erfüllt und kein Fall von § 5 Abs. 1 (Eintritt nach dem 30.6.,
  -- Ausscheiden vor Ende der Wartezeit, Ausscheiden bis 30.6.): mindestens der volle gesetzliche Jahresurlaub
  -- (4 Wochen = 4 × Arbeitstage je Woche) – im Eintrittsjahr ebenso wie im Austrittsjahr. Der vertragliche Mehrurlaub
  -- bleibt gezwölftelt. Doppelansprüche mit dem Vorarbeitgeber (§ 6) bitte als Korrektur abziehen.
  -- Einstellung am Unternehmen („statutory“ = so, „prorata“ = immer 1/12 je Monat wie früher).
  wait_end := (e.entry_date + interval '6 months')::date; -- erster Tag nach der Wartezeit
  IF c.vacation_exit_rule = 'statutory'
     AND (e.entry_date IS NULL OR wait_end <= make_date(p_year + 1, 1, 1))
     AND (e.entry_date IS NULL OR e.exit_date IS NULL OR e.exit_date >= wait_end - 1)
     AND NOT (e.exit_date IS NOT NULL AND e.exit_date BETWEEN make_date(p_year, 1, 1) AND make_date(p_year, 6, 30)) THEN
    x := greatest(x, least(base, 4 * length(e.work_days)));
  END IF;
  RETURN x;
END $function$;
--> statement-breakpoint

-- 3. Hinweis des Arbeitgebers auf den Resturlaub eines Jahres und dessen Verfall
CREATE TABLE vacation_notices (
  id serial PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  year integer NOT NULL,
  notified_on date NOT NULL,
  days numeric(5,1),
  note varchar(300),
  company_id integer REFERENCES companies(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT vacation_notices_ck CHECK (year BETWEEN 2000 AND 2100)
);
--> statement-breakpoint
CREATE INDEX vacation_notices_emp_idx ON vacation_notices (employee_id, year);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vacation_notice_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  c companies;
  deadline date;
BEGIN
  SELECT co.* INTO c FROM employees e JOIN companies co ON co.id = coalesce(e.company_id, (SELECT min(id) FROM companies)) WHERE e.id = NEW.employee_id;
  NEW.company_id := (SELECT company_id FROM employees WHERE id = NEW.employee_id);
  deadline := to_date((NEW.year + 1) || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
  IF NEW.notified_on > kraken_local_day(now()) THEN
    RAISE EXCEPTION 'Der Hinweis liegt in der Zukunft – bitte erst eintragen, wenn er gegeben ist' USING ERRCODE = 'KR400', HINT = 'notifiedOn';
  END IF;
  IF NEW.notified_on < make_date(NEW.year, 1, 1) THEN
    RAISE EXCEPTION 'Ein Hinweis auf den Urlaub % kann frühestens in diesem Jahr gegeben werden', NEW.year USING ERRCODE = 'KR400', HINT = 'notifiedOn';
  END IF;
  IF NEW.notified_on >= deadline THEN
    RAISE EXCEPTION 'Für den Urlaub % ist der Stichtag (%) vorbei – der Rest bleibt stehen; bitte als Hinweis für % eintragen', NEW.year,
      to_char(deadline, 'DD.MM.YYYY'), NEW.year + 1 USING ERRCODE = 'KR400', HINT = 'year';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.days IS NULL THEN
    NEW.days := (SELECT b.remaining FROM leave_vacation_balance(NEW.employee_id, NEW.year) b);
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER vacation_notice_guard BEFORE INSERT OR UPDATE ON vacation_notices FOR EACH ROW EXECUTE FUNCTION vacation_notice_guard();
--> statement-breakpoint
CREATE TRIGGER vacation_notice_after AFTER INSERT OR DELETE OR UPDATE ON vacation_notices FOR EACH ROW EXECUTE FUNCTION leave_adjustment_after();
--> statement-breakpoint

-- Urlaubskonto: Übertrag verfällt nur nach Hinweis und nicht während Krankheit
CREATE OR REPLACE FUNCTION leave_vacation_balance(p_emp integer, p_year integer)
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
  today date := kraken_local_day(now());
  deadline date;
  taken_before numeric;
  -- Teil des Übertrags, der schon an einem Stichtag wegen Krankheit stehen blieb (verfällt am nächsten Stichtag: 15 Monate)
  held numeric := 0;
  held_in numeric;
  rest numeric;
  sick boolean;
  noticed boolean;
BEGIN
  SELECT * INTO e FROM employees WHERE id = p_emp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO c FROM companies WHERE id = coalesce(e.company_id, (SELECT min(id) FROM companies));
  -- Das Konto beginnt im ersten Jahr mit Einträgen (Abwesenheit oder Korrektur), nie vor dem Eintritt.
  -- Davor ist nichts bekannt: Resturlaub bei Einführung als Korrektur „Übertrag aus dem Vorjahr“ eintragen.
  y0 := least(
    p_year,
    coalesce((SELECT min(extract(year FROM l.date_from))::int FROM leaves l WHERE l.employee_id = p_emp AND l.active), p_year),
    coalesce((SELECT min(a.year) FROM leave_adjustments a WHERE a.employee_id = p_emp), p_year));
  y0 := greatest(y0, coalesce(extract(year FROM e.entry_date)::int, y0), p_year - 10);
  -- Eintritt erst nach diesem Jahr: leeres Konto statt NULL (sonst scheitert das Anlegen mit künftigem Eintritt)
  leave_vacation_balance.year := p_year;
  entitlement := 0; adjusted := 0; carried := 0; expired := 0; taken := 0; planned := 0; remaining := 0;
  carry_until := to_date(p_year || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
  FOR y IN y0..p_year LOOP
    deadline := to_date(y || '-' || c.vacation_carry_until, 'YYYY-MM-DD');
    leave_vacation_balance.year := y;
    entitlement := leave_entitlement(p_emp, y);
    adjusted := coalesce((SELECT sum(a.days) FROM leave_adjustments a WHERE a.employee_id = p_emp AND a.year = y), 0);
    SELECT coalesce(sum(d.fraction) FILTER (WHERE l.state = 'approved'), 0),
           coalesce(sum(d.fraction) FILTER (WHERE l.state = 'approved' AND d.day <= deadline), 0),
           coalesce(sum(d.fraction) FILTER (WHERE l.state = 'requested'), 0)
      INTO taken, taken_before, planned
      FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
      CROSS JOIN LATERAL leave_days_of(l.employee_id, greatest(l.date_from, make_date(y, 1, 1)), least(l.date_to, make_date(y, 12, 31)), l.day_part) d
     WHERE l.employee_id = p_emp AND l.active AND lt.deducts_vacation AND l.state IN ('approved', 'requested')
       AND l.date_from <= make_date(y, 12, 31) AND l.date_to >= make_date(y, 1, 1);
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

-- 4. Krankheit im Urlaub: Kürzungen festhalten, damit sie beim Storno der Krankmeldung zurückgenommen werden
CREATE TABLE leave_sick_cuts (
  id serial PRIMARY KEY,
  -- bewusst ohne Fremdschlüssel: Beim Löschen der Krankmeldung wird die Kürzung noch zum Wiederherstellen gebraucht
  sick_leave_id integer NOT NULL,
  vacation_leave_id integer NOT NULL REFERENCES leaves(id) ON DELETE CASCADE,
  tail_leave_id integer REFERENCES leaves(id) ON DELETE SET NULL,
  employee_id integer NOT NULL REFERENCES employees(id),
  type_id integer NOT NULL REFERENCES leave_types(id),
  date_from date NOT NULL,
  date_to date NOT NULL,
  day_part varchar(4) NOT NULL,
  state varchar(12) NOT NULL,
  approver_id integer REFERENCES users(id),
  decided_by integer REFERENCES users(id),
  decided_at timestamptz,
  shortened boolean NOT NULL,
  restored_leave_id integer REFERENCES leaves(id) ON DELETE SET NULL,
  restored_at timestamptz,
  note varchar(300),
  company_id integer REFERENCES companies(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX leave_sick_cuts_sick_idx ON leave_sick_cuts (sick_leave_id);
--> statement-breakpoint
CREATE INDEX leave_sick_cuts_vacation_idx ON leave_sick_cuts (vacation_leave_id);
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

-- Krankmeldung storniert, abgelehnt, archiviert oder gelöscht: gekürzten Urlaub wiederherstellen
CREATE OR REPLACE FUNCTION leave_sick_restore()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  r leave_sick_cuts;
  v leaves;
  tl leaves;
  actor int;
  span text;
  why text;
  new_id int;
  was_adjusting text := coalesce(current_setting('kraken.leave_adjust', true), '');
BEGIN
  IF NOT (OLD.active AND OLD.state IN ('requested', 'approved')) THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.active AND NEW.state IN ('requested', 'approved') THEN RETURN NULL; END IF;
    actor := coalesce(NEW.updated_by, NEW.created_by);
  ELSE
    actor := coalesce(OLD.updated_by, OLD.created_by);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM leave_sick_cuts WHERE sick_leave_id = OLD.id AND restored_at IS NULL) THEN RETURN NULL; END IF;
  span := to_char(OLD.date_from, 'DD.MM.YYYY') || CASE WHEN OLD.date_to <> OLD.date_from THEN '–' || to_char(OLD.date_to, 'DD.MM.YYYY') ELSE '' END;
  PERFORM set_config('kraken.leave_adjust', 'on', true);
  FOR r IN SELECT * FROM leave_sick_cuts WHERE sick_leave_id = OLD.id AND restored_at IS NULL ORDER BY date_from FOR UPDATE LOOP
    SELECT * INTO v FROM leaves WHERE id = r.vacation_leave_id;
    SELECT * INTO tl FROM leaves WHERE id = r.tail_leave_id;
    why := CASE
      WHEN r.shortened AND NOT (v.active AND v.state IN ('requested', 'approved')) THEN 'der Urlaub davor inzwischen storniert ist'
      WHEN r.tail_leave_id IS NOT NULL AND NOT (tl.active AND tl.state IN ('requested', 'approved')) THEN 'der Urlaub danach inzwischen storniert ist'
      WHEN EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = r.employee_id AND l.id <> OLD.id AND l.active
                     AND l.state IN ('requested', 'approved') AND l.date_from <= r.date_to AND l.date_to >= r.date_from)
        THEN 'in dem Zeitraum inzwischen eine andere Abwesenheit steht'
      END;
    IF why IS NULL THEN
      INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, state, approver_id, decided_by, decided_at, note,
                          created_by, updated_by)
      VALUES (r.employee_id, r.type_id, r.date_from, r.date_to, r.day_part, r.state, r.approver_id, r.decided_by, r.decided_at,
              left(coalesce(v.note || ' · ', '') || 'wiederhergestellt nach Storno der Krankmeldung ' || span, 500), actor, actor)
      RETURNING id INTO new_id;
      UPDATE leave_sick_cuts SET restored_leave_id = new_id, restored_at = now() WHERE id = r.id;
      INSERT INTO messages (model, record_id, body, created_by)
      VALUES ('leave', new_id, 'Wiederhergestellt: Die Krankmeldung ' || span || ' ist nicht mehr gültig, die Tage zählen wieder als Urlaub.', actor);
    ELSE
      UPDATE leave_sick_cuts SET restored_at = now(), note = left('nicht wiederhergestellt, weil ' || why, 300) WHERE id = r.id;
      INSERT INTO messages (model, record_id, body, created_by)
      VALUES ('leave', r.vacation_leave_id, 'Die Krankmeldung ' || span || ' ist nicht mehr gültig. Der Urlaub '
              || to_char(r.date_from, 'DD.MM.YYYY') || CASE WHEN r.date_to <> r.date_from THEN '–' || to_char(r.date_to, 'DD.MM.YYYY') ELSE '' END
              || ' wurde nicht wiederhergestellt, weil ' || why || ' – bitte bei Bedarf neu eintragen.', actor);
    END IF;
  END LOOP;
  PERFORM set_config('kraken.leave_adjust', was_adjusting, true);
  RETURN NULL;
END $function$;
--> statement-breakpoint
CREATE TRIGGER leave_sick_restore AFTER UPDATE OF state, active OR DELETE ON leaves FOR EACH ROW EXECUTE FUNCTION leave_sick_restore();
--> statement-breakpoint

-- Hinweise auf den Resturlaub pflegt die Rolle Personal
UPDATE roles SET permissions = permissions || ARRAY['vacation_notice.read', 'vacation_notice.create', 'vacation_notice.write', 'vacation_notice.delete']
WHERE name = 'Personal' AND NOT permissions @> ARRAY['vacation_notice.read'];
--> statement-breakpoint

-- Attest bleibt nötig, solange die Krankmeldung Urlaub gekürzt hat
CREATE OR REPLACE FUNCTION public.leave_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  e employees;
  lt leave_types;
  emp_user int;
  y int;
  need numeric;
  own numeric;
  b record;
  ot leave_types;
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

  -- Reicht der Resturlaub (beantragte zählen schon mit)? Je Kalenderjahr geprüft – beim Anlegen, beim Ändern von Zeitraum,
  -- Art oder Tagesanteil eines offenen Antrags und beim Genehmigen (Issue #15). Die eigenen bisherigen Tage zählen dabei
  -- nicht doppelt: Sie stecken schon in „beantragt“ bzw. „genommen“ und werden wieder gutgeschrieben.
  IF lt.deducts_vacation AND NEW.active AND NEW.state IN ('requested', 'approved') AND NOT adjusting AND (
       TG_OP = 'INSERT'
    OR (NEW.type_id, NEW.date_from, NEW.date_to, NEW.day_part, NEW.employee_id) IS DISTINCT FROM (OLD.type_id, OLD.date_from, OLD.date_to, OLD.day_part, OLD.employee_id)
    OR (NEW.state = 'approved' AND OLD.state = 'requested')
    OR (NEW.active AND NOT OLD.active)) THEN
    IF TG_OP = 'UPDATE' THEN SELECT * INTO ot FROM leave_types WHERE id = OLD.type_id; END IF;
    FOR y IN extract(year FROM NEW.date_from)::int .. extract(year FROM NEW.date_to)::int LOOP
      need := coalesce((SELECT sum(fraction) FROM leave_days_of(NEW.employee_id, greatest(NEW.date_from, make_date(y, 1, 1)),
                                                                least(NEW.date_to, make_date(y, 12, 31)), NEW.day_part)), 0);
      own := 0;
      IF TG_OP = 'UPDATE' AND OLD.active AND OLD.state IN ('requested', 'approved') AND ot.deducts_vacation AND OLD.employee_id = NEW.employee_id THEN
        own := coalesce((SELECT sum(fraction) FROM leave_days_of(OLD.employee_id, greatest(OLD.date_from, make_date(y, 1, 1)),
                                                                 least(OLD.date_to, make_date(y, 12, 31)), OLD.day_part)), 0);
      END IF;
      SELECT * INTO b FROM leave_vacation_balance(NEW.employee_id, y);
      IF need > 0 AND b.remaining - b.planned + own < need THEN
        RAISE EXCEPTION 'Nicht genug Resturlaub % (frei: % Tage, beantragt: % Tage)', y,
          replace(trim(to_char(b.remaining - b.planned + own, 'FM9990.0')), '.', ','), replace(trim(to_char(need, 'FM9990.0')), '.', ',')
          USING ERRCODE = 'KR400', HINT = 'dateTo';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $function$;
