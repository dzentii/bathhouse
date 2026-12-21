CREATE TABLE move_adjustments (
 id uuid PRIMARY KEY,
 order_id uuid NOT NULL REFERENCES orders(id),
 order_version bigint NOT NULL,
 shift_id uuid NOT NULL REFERENCES cash_shifts(id),
 actor_id uuid NOT NULL,
 method text NOT NULL CHECK(method IN ('cash','card')),
 previous_amount bigint NOT NULL CHECK(previous_amount>0),
 difference bigint NOT NULL CHECK(difference<>0 AND previous_amount+difference>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(order_id,order_version)
);
CREATE INDEX move_adjustments_shift ON move_adjustments(shift_id);
CREATE INDEX move_adjustments_date ON move_adjustments(created_at);
