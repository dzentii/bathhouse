ALTER TABLE departments ADD COLUMN overtime_minutes int NOT NULL DEFAULT 30 CHECK(overtime_minutes BETWEEN 1 AND 1440),
 ADD COLUMN overtime_kopecks bigint NOT NULL DEFAULT 0 CHECK(overtime_kopecks BETWEEN 0 AND 100000000);
ALTER TABLE walkin_policy ADD COLUMN child_kopecks bigint CHECK(child_kopecks BETWEEN 0 AND 100000000),
 ADD COLUMN overtime_minutes int NOT NULL DEFAULT 30 CHECK(overtime_minutes BETWEEN 1 AND 1440),
 ADD COLUMN overtime_kopecks bigint NOT NULL DEFAULT 0 CHECK(overtime_kopecks BETWEEN 0 AND 100000000);

CREATE TABLE overtime_sales (
 order_id uuid NOT NULL, seat_index integer NOT NULL,
 shift_id uuid NOT NULL REFERENCES cash_shifts(id),
 test_tender text NOT NULL CHECK(test_tender IN ('cash','card')),
 amount_kopecks bigint NOT NULL CHECK(amount_kopecks>0),
 confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(order_id,seat_index),
 FOREIGN KEY(order_id,seat_index) REFERENCES ticket_visits(order_id,seat_index)
);
CREATE INDEX overtime_shift ON overtime_sales(shift_id);
CREATE INDEX overtime_confirmed ON overtime_sales(confirmed_at);
