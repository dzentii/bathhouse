CREATE TABLE cash_shifts (
 id uuid PRIMARY KEY, bath_id integer NOT NULL, actor_id uuid NOT NULL, actor_name text NOT NULL,
 opened_at timestamptz NOT NULL DEFAULT clock_timestamp(), opening_kopecks bigint NOT NULL CHECK(opening_kopecks>=0),
 closed_at timestamptz, closed_by uuid, actual_kopecks bigint CHECK(actual_kopecks>=0), comment text NOT NULL DEFAULT '',
 version bigint NOT NULL DEFAULT 1,
 CHECK(num_nonnulls(closed_at,closed_by,actual_kopecks) IN (0,3))
);
CREATE UNIQUE INDEX one_open_shift ON cash_shifts(actor_id,bath_id) WHERE closed_at IS NULL;
CREATE INDEX shifts_by_bath ON cash_shifts(bath_id,opened_at DESC);
ALTER TABLE orders ADD COLUMN shift_id uuid REFERENCES cash_shifts(id);
CREATE INDEX orders_shift ON orders(shift_id) WHERE shift_id IS NOT NULL;
ALTER TABLE departments DROP CONSTRAINT departments_mode_check,
 ADD CONSTRAINT departments_mode_check CHECK(mode IN ('session','sauna','info'));
CREATE TABLE walkin_policy (
 department_id text PRIMARY KEY REFERENCES departments(id), version bigint NOT NULL DEFAULT 1,
 enabled boolean NOT NULL, unit_kopecks bigint NOT NULL CHECK(unit_kopecks>0),
 duration_minutes integer NOT NULL CHECK(duration_minutes BETWEEN 1 AND 1440),
 capacity integer NOT NULL CHECK(capacity BETWEEN 1 AND 10000)
);
CREATE TABLE ticket_visits (
 order_id uuid PRIMARY KEY REFERENCES orders(id), entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 entered_by uuid NOT NULL, exited_at timestamptz, exited_by uuid,
 CHECK((exited_at IS NULL)=(exited_by IS NULL)), CHECK(exited_at>=entered_at)
);
CREATE INDEX active_visits ON ticket_visits(entered_at) WHERE exited_at IS NULL;
CREATE INDEX orders_live_visits ON orders(department_id,ends_at) WHERE status='confirmed';
