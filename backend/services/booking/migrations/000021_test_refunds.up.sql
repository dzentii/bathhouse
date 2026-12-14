ALTER TABLE orders ADD COLUMN returned_seats integer[] NOT NULL DEFAULT '{}',
 ADD COLUMN refunded_kopecks bigint NOT NULL DEFAULT 0 CHECK(refunded_kopecks BETWEEN 0 AND amount_kopecks);
CREATE TABLE test_refunds (
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), actor_id uuid NOT NULL,
 shift_id uuid REFERENCES cash_shifts(id), method text NOT NULL CHECK(method IN ('web','cash','card')),
 seat_indices integer[] NOT NULL CHECK(cardinality(seat_indices)>0),
 amount_kopecks bigint NOT NULL CHECK(amount_kopecks>0),
 withheld_kopecks bigint NOT NULL CHECK(withheld_kopecks>=0),
 CHECK((method='web')=(shift_id IS NULL))
);
CREATE INDEX test_refunds_by_order ON test_refunds(order_id);
CREATE INDEX test_refunds_by_shift ON test_refunds(shift_id);
CREATE INDEX test_refunds_by_date ON test_refunds(created_at);
