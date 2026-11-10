/* Vertretung (Odoo: „Genehmiger automatisch ändern bei Vertreterregelung“, „Prüfung Vertreter auf Aktivitäten“).
   Ist jemand heute ganztägig abwesend (genehmigte Abwesenheit), übernimmt die eingetragene Vertretung:
   - Entscheidungen über Abwesenheitsanträge, die bei der abwesenden Person liegen (Server: mayDecide/Liste),
   - Arbeits-Benachrichtigungen (Anträge, Fristen, Wiedervorlagen, Vertragsende, fehlgeschlagene E-Mails) als Kopie.
   Private Nachrichten (eigener Urlaub genehmigt …) bleiben bei der Person. Ist die Vertretung auch weg, deren Vertretung (bis zu 4 Stufen).
   Nichts wird umgeschrieben: zurück im Dienst liegt alles wieder bei der Person selbst. */

ALTER TABLE employees ADD CONSTRAINT employees_deputy_not_self_ck CHECK (deputy_id IS NULL OR deputy_id <> id);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_is_absent(p_employee int, p_day date DEFAULT current_date) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM leaves l
    WHERE l.employee_id = p_employee AND l.active AND l.state = 'approved' AND l.day_part = 'full'
      AND p_day BETWEEN l.date_from AND l.date_to);
$$;
--> statement-breakpoint

/* Wer heute für diesen Benutzer handelt – NULL, wenn er selbst da ist oder niemand vertritt */
CREATE OR REPLACE FUNCTION kraken_stand_in(p_user int, p_day date DEFAULT current_date) RETURNS int LANGUAGE plpgsql STABLE AS $$
DECLARE
  cur int := p_user;
  v_emp int;
  v_dep int;
  v_next int;
BEGIN
  IF p_user IS NULL THEN RETURN NULL; END IF;
  FOR i IN 1..4 LOOP
    v_emp := NULL;
    SELECT e.id, e.deputy_id INTO v_emp, v_dep FROM employees e WHERE e.user_id = cur AND e.active ORDER BY e.id LIMIT 1;
    IF v_emp IS NULL OR NOT kraken_is_absent(v_emp, p_day) THEN
      RETURN CASE WHEN cur = p_user THEN NULL ELSE cur END;
    END IF;
    IF v_dep IS NULL THEN RETURN NULL; END IF;
    v_next := NULL;
    SELECT d.user_id INTO v_next FROM employees d JOIN users u ON u.id = d.user_id AND u.active WHERE d.id = v_dep AND d.active;
    IF v_next IS NULL OR v_next = p_user THEN RETURN NULL; END IF;
    cur := v_next;
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint

/* Anlässe, die bei Abwesenheit auch an die Vertretung gehen (Arbeit, nichts Privates) */
CREATE OR REPLACE FUNCTION kraken_deputy_topic(p_topic text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_topic = ANY (ARRAY['leave.requested', 'leave.reported', 'leave.withdrawn', 'deadline', 'lead_followup',
                              'service_contract_end', 'service_contract_invoices', 'mail_failed', 'nodered.work']);
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_notify(p_users int[], p_title text, p_body text, p_url text, p_topic text, p_model text, p_record int)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  n int;
  m int := 0;
BEGIN
  INSERT INTO notifications (user_id, title, body, url, topic, model, record_id, email_state, email_next_at)
  SELECT u.id, left(p_title, 200), p_body, left(p_url, 300), p_topic, p_model, p_record,
         CASE WHEN u.notify_channel = 'app' THEN 'none' ELSE 'pending' END,
         CASE WHEN u.notify_channel = 'app' THEN NULL ELSE now() END
  FROM users u
  WHERE u.id = ANY (p_users) AND u.active;
  GET DIAGNOSTICS n = ROW_COUNT;

  -- Kopie an die Vertretung abwesender Empfänger
  IF kraken_deputy_topic(p_topic) THEN
    INSERT INTO notifications (user_id, title, body, url, topic, model, record_id, email_state, email_next_at)
    SELECT DISTINCT ON (d.id) d.id, left(p_title, 200),
           'In Vertretung für ' || a.name || '.' || coalesce(E'\n' || p_body, ''),
           left(p_url, 300), p_topic, p_model, p_record,
           CASE WHEN d.notify_channel = 'app' THEN 'none' ELSE 'pending' END,
           CASE WHEN d.notify_channel = 'app' THEN NULL ELSE now() END
    FROM (SELECT u.id AS absent, kraken_stand_in(u.id) AS dep FROM users u WHERE u.id = ANY (p_users) AND u.active) x
    JOIN users a ON a.id = x.absent
    JOIN users d ON d.id = x.dep AND d.active
    WHERE x.dep IS NOT NULL AND NOT (x.dep = ANY (p_users))
    ORDER BY d.id, a.name;
    GET DIAGNOSTICS m = ROW_COUNT;
  END IF;

  IF n + m > 0 THEN PERFORM pg_notify('kraken_mail', ''); END IF;
  RETURN n + m;
END $$;
