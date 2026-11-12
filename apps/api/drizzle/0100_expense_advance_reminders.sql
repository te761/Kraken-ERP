-- Erinnerung an Reisekostenvorschüsse ohne Abrechnung (ergänzt expense_remind())
CREATE OR REPLACE FUNCTION expense_remind() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
BEGIN
  FOR r IN SELECT e.employee_id, emp.user_id, count(*)::int AS cnt, min(e.day) AS oldest
           FROM expenses e JOIN employees emp ON emp.id = e.employee_id
           WHERE e.state = 'draft' AND e.active AND e.day <= v_today - 3 AND emp.user_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM expense_reminders x WHERE x.kind = 'draft' AND x.target_id = e.employee_id AND x.sent_on > v_today - 7)
           GROUP BY e.employee_id, emp.user_id LOOP
    PERFORM kraken_notify(ARRAY[r.user_id],
      CASE WHEN r.cnt = 1 THEN 'Eine Spesenposition ist noch nicht eingereicht' ELSE r.cnt || ' Spesenpositionen sind noch nicht eingereicht' END,
      'Älteste vom ' || to_char(r.oldest, 'DD.MM.YYYY') || ' – bitte einreichen, damit sie mit der Lohnabrechnung ausgezahlt werden',
      '/spesen', 'expense', 'expense', NULL);
    INSERT INTO expense_reminders (kind, target_id, sent_on) VALUES ('draft', r.employee_id, v_today)
      ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  FOR r IN SELECT who.u AS user_id, count(*)::int AS cnt, min(e.day) AS oldest
           FROM expenses e
           CROSS JOIN LATERAL unnest(CASE WHEN e.approver_id IS NOT NULL THEN ARRAY[e.approver_id]
                                          WHEN cardinality(kraken_users_with('expense.approve', e.company_id)) > 0 THEN kraken_users_with('expense.approve', e.company_id)
                                          ELSE kraken_users_with('*', e.company_id) END) AS who(u)
           WHERE e.state = 'submitted' AND e.active AND e.day <= v_today - 5
             AND NOT EXISTS (SELECT 1 FROM expense_reminders x WHERE x.kind = 'review' AND x.target_id = who.u AND x.sent_on > v_today - 7)
           GROUP BY who.u LOOP
    PERFORM kraken_notify(ARRAY[r.user_id],
      CASE WHEN r.cnt = 1 THEN 'Eine Spesenposition wartet auf Prüfung' ELSE r.cnt || ' Spesenpositionen warten auf Prüfung' END,
      'Älteste vom ' || to_char(r.oldest, 'DD.MM.YYYY'), '/spesen/pruefen', 'expense', 'expense', NULL);
    INSERT INTO expense_reminders (kind, target_id, sent_on) VALUES ('review', r.user_id, v_today)
      ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  -- genehmigte Vorschüsse, deren Reise nicht abgerechnet wurde: nach 3 Tagen an die Person, nach 14 Tagen auch an die Prüfenden
  FOR r IN SELECT a.employee_id, emp.user_id, count(*)::int AS cnt, sum(a.amount)::numeric AS total, min(t.end_day) AS oldest
           FROM expense_advances a JOIN expense_trips t ON t.id = a.trip_id AND t.planned AND t.active
           JOIN employees emp ON emp.id = a.employee_id
           WHERE a.state = 'approved' AND a.active AND a.settled_in IS NULL AND t.end_day <= v_today - 3 AND emp.user_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM expense_reminders x WHERE x.kind = 'advance' AND x.target_id = a.employee_id AND x.sent_on > v_today - 7)
           GROUP BY a.employee_id, emp.user_id LOOP
    PERFORM kraken_notify(ARRAY[r.user_id],
      CASE WHEN r.cnt = 1 THEN 'Ein Reisekostenvorschuss ist noch nicht abgerechnet' ELSE r.cnt || ' Reisekostenvorschüsse sind noch nicht abgerechnet' END,
      'Reise zu Ende seit ' || to_char(r.oldest, 'DD.MM.YYYY') || ' – bitte unter „Meine Spesen“ die Reise abrechnen (Vorschuss ' || replace(to_char(r.total, 'FM999990.00'), '.', ',') || ' €)',
      '/spesen', 'expense', 'expense', NULL);
    INSERT INTO expense_reminders (kind, target_id, sent_on) VALUES ('advance', r.employee_id, v_today)
      ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;

  FOR r IN SELECT who.u AS user_id, count(*)::int AS cnt, min(t.end_day) AS oldest
           FROM expense_advances a JOIN expense_trips t ON t.id = a.trip_id AND t.planned AND t.active
           CROSS JOIN LATERAL unnest(CASE WHEN a.approver_id IS NOT NULL THEN ARRAY[a.approver_id]
                                          WHEN cardinality(kraken_users_with('expense.approve', a.company_id)) > 0 THEN kraken_users_with('expense.approve', a.company_id)
                                          ELSE kraken_users_with('*', a.company_id) END) AS who(u)
           WHERE a.state = 'approved' AND a.active AND a.exported_in IS NOT NULL AND a.settled_in IS NULL AND t.end_day <= v_today - 14
             AND NOT EXISTS (SELECT 1 FROM expense_reminders x WHERE x.kind = 'advapprov' AND x.target_id = who.u AND x.sent_on > v_today - 7)
           GROUP BY who.u LOOP
    PERFORM kraken_notify(ARRAY[r.user_id],
      CASE WHEN r.cnt = 1 THEN 'Ein ausgezahlter Vorschuss ist seit über 14 Tagen nicht abgerechnet' ELSE r.cnt || ' ausgezahlte Vorschüsse sind seit über 14 Tagen nicht abgerechnet' END,
      'Älteste Reise zu Ende seit ' || to_char(r.oldest, 'DD.MM.YYYY'), '/spesen/pruefen', 'expense', 'expense', NULL);
    INSERT INTO expense_reminders (kind, target_id, sent_on) VALUES ('advapprov', r.user_id, v_today)
      ON CONFLICT (kind, target_id) DO UPDATE SET sent_on = EXCLUDED.sent_on;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
