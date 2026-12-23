/* Drei Tage vor Monatsende: an ungeprüfte Tage erinnern, deren Zeiten der Lohnexport zurückhält.
   Empfänger: wer Tage prüfen darf, sonst die Administratoren; je Person, Unternehmen und Monat einmal. */
CREATE OR REPLACE FUNCTION attendance_review_remind(p_today date DEFAULT kraken_local_day(now())) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_month date := date_trunc('month', p_today)::date;
  v_url text := '/zeiten/pruefen?monat=' || to_char(p_today, 'YYYY-MM');
  r record;
  v_users int[];
  n int := 0;
BEGIN
  -- letzter Tag des Monats minus drei
  IF p_today < (v_month + interval '1 month')::date - 4 THEN RETURN 0; END IF;
  FOR r IN SELECT d.company_id, count(*)::int AS days FROM attendance_days d
           WHERE NOT d.reviewed AND d.flags && ARRAY['open', 'auto', 'offline'] AND d.day >= v_month AND d.day < p_today AND d.company_id IS NOT NULL
           GROUP BY d.company_id LOOP
    v_users := kraken_users_with('attendance_day.write', r.company_id);
    IF cardinality(v_users) = 0 THEN v_users := kraken_users_with('*', r.company_id); END IF;
    v_users := ARRAY(SELECT u FROM unnest(v_users) u
                     WHERE NOT EXISTS (SELECT 1 FROM notifications x WHERE x.user_id = u AND x.topic = 'attendance.review' AND x.record_id = r.company_id AND x.url = v_url));
    CONTINUE WHEN cardinality(v_users) = 0;
    n := n + kraken_notify(v_users,
      'Vor dem Lohnexport: ' || CASE WHEN r.days = 1 THEN 'ein Tag ist' ELSE r.days || ' Tage sind' END || ' noch nicht geprüft',
      'Automatisch beendet, nicht abgemeldet oder ohne Netz gestempelt. Bis zur Prüfung gehen betroffene Stunden und Zuschläge nicht in den Lohnexport.',
      v_url, 'attendance.review', 'company', r.company_id);
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kraken_deputy_topic(p_topic text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT p_topic = ANY (ARRAY['leave.requested', 'leave.reported', 'leave.withdrawn', 'deadline', 'lead_followup',
                              'service_contract_end', 'service_contract_invoices', 'mail_failed', 'automation.work', 'attendance.review']);
$function$
;
