/* SEPA-Lastschrift nach den Regeln der Banken (Issue #13):
   - Einzugstag nur an TARGET2-Bankarbeitstagen; beim Verbuchen mindestens ein Bankarbeitstag Vorlauf (CORE)
   - Mandat: „zuletzt genutzt“; erster Einzug FRST, danach RCUR; nach 36 Monaten ohne Einzug erloschen (Prüfung im Programm)
   - verbuchter Lauf lässt sich stornieren (Zahlungen werden zurückgenommen), danach unveränderlich */

ALTER TABLE "partners" ADD COLUMN "mandate_last_used" date;
--> statement-breakpoint
ALTER TABLE "debit_run_lines" ADD COLUMN "seq_type" varchar(4) DEFAULT 'RCUR' NOT NULL;
--> statement-breakpoint
ALTER TABLE "debit_runs" ADD COLUMN "cancel_reason" varchar(300);
--> statement-breakpoint
ALTER TABLE debit_runs DROP CONSTRAINT debit_runs_state_ck;
--> statement-breakpoint
ALTER TABLE debit_runs ADD CONSTRAINT debit_runs_state_ck CHECK (state IN ('draft', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE debit_run_lines ADD CONSTRAINT debit_run_lines_seq_type_ck CHECK (seq_type IN ('FRST', 'RCUR'));
--> statement-breakpoint

-- bisherige Läufe: das Mandat war schon in Gebrauch (sonst bekämen alle Bestandskunden beim nächsten Lauf FRST)
UPDATE partners p SET mandate_last_used = x.last
FROM (SELECT l.partner_id, l.mandate_ref, max(r.execution_date) AS last FROM debit_run_lines l JOIN debit_runs r ON r.id = l.run_id
      WHERE r.state = 'done' GROUP BY l.partner_id, l.mandate_ref) x
WHERE x.partner_id = p.id AND x.mandate_ref = p.mandate_ref;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_easter(y int) RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  a int := y % 19; b int := y / 100; c int := y % 100; d int := b / 4; e int := b % 4;
  f int := (b + 8) / 25; g int := (b - f + 1) / 3; h int := (19 * a + b - d - g + 15) % 30;
  i int := c / 4; k int := c % 4; l int := (32 + 2 * e + 2 * i - h - k) % 7; m int := (a + 11 * h + 22 * l) / 451;
BEGIN
  RETURN make_date(y, (h + l - 7 * m + 114) / 31, ((h + l - 7 * m + 114) % 31) + 1);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_target_day(d date) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT extract(isodow FROM d) < 6
     AND to_char(d, 'MM-DD') NOT IN ('01-01', '05-01', '12-25', '12-26')
     AND d NOT IN (kraken_easter(extract(year FROM d)::int) - 2, kraken_easter(extract(year FROM d)::int) + 1)
$$;
--> statement-breakpoint
-- erster Bankarbeitstag nach d
CREATE OR REPLACE FUNCTION kraken_next_target_day(d date) RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  x date := d + 1;
BEGIN
  WHILE NOT kraken_target_day(x) LOOP x := x + 1; END LOOP;
  RETURN x;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION debit_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date := kraken_local_day(now());
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state IN ('done', 'cancelled')
     AND (NEW.execution_date <> OLD.execution_date OR coalesce(NEW.notes, '') <> coalesce(OLD.notes, '')
          OR NEW.amount_total <> OLD.amount_total OR NEW.line_count <> OLD.line_count OR NEW.company_id <> OLD.company_id) THEN
    RAISE EXCEPTION 'Der Lauf ist verbucht und kann nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'done' AND NEW.state = 'draft' THEN
    RAISE EXCEPTION 'Ein verbuchter Lauf kann nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
    RAISE EXCEPTION 'Der Lauf ist storniert' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state = 'cancelled' AND (TG_OP = 'INSERT' OR OLD.state = 'draft') THEN
    RAISE EXCEPTION 'Nur verbuchte Läufe werden storniert – einen Entwurf einfach löschen' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state = 'draft' AND (TG_OP = 'INSERT' OR NEW.execution_date <> OLD.execution_date) THEN
    IF NEW.execution_date < today THEN
      RAISE EXCEPTION 'Der Einzugstag kann nicht in der Vergangenheit liegen' USING ERRCODE = 'KR400', HINT = 'executionDate';
    END IF;
    IF NOT kraken_target_day(NEW.execution_date) THEN
      RAISE EXCEPTION 'Der % ist kein Bankarbeitstag (Wochenende oder TARGET-Feiertag) – nächster Bankarbeitstag: %',
        to_char(NEW.execution_date, 'DD.MM.YYYY'), to_char(kraken_next_target_day(NEW.execution_date - 1), 'DD.MM.YYYY')
        USING ERRCODE = 'KR400', HINT = 'executionDate';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'draft' AND NEW.state = 'done' AND NEW.execution_date < kraken_next_target_day(today) THEN
    RAISE EXCEPTION 'Die Bank braucht die Datei mindestens einen Bankarbeitstag vor dem Einzug – frühester Einzugstag bei Einreichung heute: %',
      to_char(kraken_next_target_day(today), 'DD.MM.YYYY') USING ERRCODE = 'KR400', HINT = 'executionDate';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION debit_run_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
BEGIN
  SELECT state INTO v_state FROM debit_runs WHERE id = coalesce(NEW.run_id, OLD.run_id);
  IF v_state IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'Der Lauf ist verbucht – Zeilen können nicht mehr geändert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
--> statement-breakpoint

-- neues Mandat (andere Referenz): wieder Erstlastschrift
CREATE OR REPLACE FUNCTION partner_mandate_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mandate_ref IS DISTINCT FROM OLD.mandate_ref THEN NEW.mandate_last_used := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER partner_mandate_reset BEFORE UPDATE OF mandate_ref ON partners FOR EACH ROW EXECUTE FUNCTION partner_mandate_reset();
