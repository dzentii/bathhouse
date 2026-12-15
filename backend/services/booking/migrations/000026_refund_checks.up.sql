-- Only new, explicitly issued refunds are eligible for automatic re-delivery.
CREATE TABLE refund_checks(
 order_id uuid PRIMARY KEY REFERENCES orders(id),
 expected bigint NOT NULL CHECK(expected>0),
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 minute',
 last_state text,
 checks integer NOT NULL DEFAULT 0
);
CREATE INDEX refund_checks_due ON refund_checks(next_check);
