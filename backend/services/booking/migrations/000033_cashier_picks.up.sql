CREATE TABLE cashier_picks (
 id uuid PRIMARY KEY,
 actor_id uuid NOT NULL,
 department_id text NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
 resource_ids text[] NOT NULL CHECK(cardinality(resource_ids) BETWEEN 1 AND 100),
 starts_at timestamptz NOT NULL,
 ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),
 busy_until timestamptz NOT NULL CHECK(busy_until>=ends_at),
 expires_at timestamptz NOT NULL CHECK(expires_at<=starts_at)
);
CREATE INDEX cashier_picks_active ON cashier_picks(department_id,expires_at);
CREATE INDEX cashier_picks_expiry ON cashier_picks(expires_at);
