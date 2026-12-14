DO $$ BEGIN
 IF EXISTS(SELECT FROM ticket_visits WHERE seat_index<>0) THEN
  RAISE EXCEPTION 'Cannot downgrade with individual admissions';
 END IF;
END $$;
ALTER TABLE ticket_visits DROP CONSTRAINT ticket_visits_pkey, DROP COLUMN seat_index, ADD PRIMARY KEY(order_id);
ALTER TABLE departments DROP COLUMN web_hold_minutes, DROP COLUMN cash_hold_minutes, DROP COLUMN entry_lead_minutes, DROP COLUMN advance_days, DROP COLUMN max_order_seats;
