CREATE TABLE closures (
 id uuid PRIMARY KEY, bath_id integer NOT NULL, department_id text REFERENCES departments(id),
 resource_id text, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
 mode text NOT NULL CHECK(mode IN ('pause','cancel','session')),
 public_reason text NOT NULL, actor_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 resumed_at timestamptz, resumed_by uuid, resume_reason text,
 version bigint NOT NULL DEFAULT 1,
 CHECK(ends_at>starts_at AND (resource_id IS NULL OR department_id IS NOT NULL))
);
CREATE INDEX closure_windows ON closures(bath_id,ends_at,starts_at) WHERE resumed_at IS NULL;
CREATE TABLE closure_items (
 closure_id uuid NOT NULL REFERENCES closures(id), order_id uuid NOT NULL REFERENCES orders(id),
 state text NOT NULL CHECK(state IN ('released','desk_due','web_queued','desk_paid')),
 method text NOT NULL CHECK(method IN ('none','web','cash','card')),
 amount bigint NOT NULL CHECK(amount>=0), seats integer[] NOT NULL,
 refund_id uuid UNIQUE REFERENCES test_refunds(id), version bigint NOT NULL DEFAULT 1,
 contact text NOT NULL DEFAULT 'pending' CHECK(contact IN ('pending','reached','retry','unreachable','not_needed')),
 contacted_at timestamptz, contacted_by uuid,
 PRIMARY KEY(closure_id,order_id)
);
CREATE INDEX closure_by_order ON closure_items(order_id,state);
CREATE INDEX closure_tasks ON closure_items(closure_id,state,order_id);
ALTER TABLE test_refunds DROP CONSTRAINT test_refunds_reason_check,
 ADD CONSTRAINT test_refunds_reason_check CHECK(reason IN ('unspecified','customer_request','duplicate','staff_error','other','facility_closure'));
