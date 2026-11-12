-- Erinnerungen: nicht eingereichte Spesen (an die Person) und lange ungeprüfte (an die Prüfenden).
-- Eine Sammelmeldung je Person, frühestens wieder nach 7 Tagen.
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
  RETURN n;
END $$;
