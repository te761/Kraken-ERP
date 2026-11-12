ALTER TABLE payroll_surcharges ADD CONSTRAINT payroll_surcharges_percent_ck CHECK (percent >= 0 AND percent <= 500);
