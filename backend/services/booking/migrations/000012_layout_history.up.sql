CREATE TABLE layout_versions(
 department_id text NOT NULL REFERENCES departments(id),
 version bigint NOT NULL, plan jsonb NOT NULL,
 saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(department_id,version)
);
CREATE INDEX payment_decisions_accepted ON payment_decisions(order_id) WHERE status='accepted';
