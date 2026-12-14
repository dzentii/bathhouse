ALTER TABLE departments
 ADD COLUMN web_hold_minutes integer NOT NULL DEFAULT 10 CHECK (web_hold_minutes BETWEEN 1 AND 30),
 ADD COLUMN cash_hold_minutes integer NOT NULL DEFAULT 5 CHECK (cash_hold_minutes BETWEEN 1 AND 30),
 ADD COLUMN entry_lead_minutes integer NOT NULL DEFAULT 15 CHECK (entry_lead_minutes BETWEEN 0 AND 60),
 ADD COLUMN advance_days integer NOT NULL DEFAULT 7 CHECK (advance_days BETWEEN 1 AND 31),
 ADD COLUMN max_order_seats integer NOT NULL DEFAULT 100 CHECK (max_order_seats BETWEEN 1 AND 100);
ALTER TABLE ticket_visits ADD COLUMN seat_index integer NOT NULL DEFAULT 0 CHECK(seat_index BETWEEN 0 AND 100),
 DROP CONSTRAINT ticket_visits_pkey, ADD PRIMARY KEY(order_id,seat_index);
