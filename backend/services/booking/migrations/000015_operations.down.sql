DO $$ BEGIN
 IF EXISTS(SELECT FROM cash_shifts) OR EXISTS(SELECT FROM ticket_visits) OR EXISTS(SELECT FROM walkin_policy)
 THEN RAISE EXCEPTION 'Archive operational data before removing shifts, visits and walk-in policies'; END IF;
END $$;
DROP INDEX orders_live_visits;
DROP TABLE ticket_visits,walkin_policy;
ALTER TABLE orders DROP COLUMN shift_id;
DROP TABLE cash_shifts;
ALTER TABLE departments DROP CONSTRAINT departments_mode_check,
 ADD CONSTRAINT departments_mode_check CHECK(mode IN ('session','sauna'));
