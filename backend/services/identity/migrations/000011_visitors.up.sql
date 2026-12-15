CREATE TABLE visitors (
 id uuid PRIMARY KEY, phone text UNIQUE, name text NOT NULL DEFAULT '',
 password_hash text, recovery_hash text, closed_at timestamptz,
 verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((phone IS NULL)=(closed_at IS NOT NULL))
);
CREATE TABLE visitor_sessions (
 id uuid PRIMARY KEY, visitor_id uuid NOT NULL REFERENCES visitors,
 digest text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours'
);
CREATE INDEX visitor_session_owner ON visitor_sessions(visitor_id);
CREATE TABLE visitor_codes (
 id uuid PRIMARY KEY, phone text NOT NULL, purpose text NOT NULL, binding text NOT NULL,
 digest text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 used boolean NOT NULL DEFAULT false, failures int NOT NULL DEFAULT 0, blocked_until timestamptz,
 proof text UNIQUE, verified_at timestamptz
);
CREATE INDEX visitor_codes_phone ON visitor_codes(phone,created_at);
CREATE TABLE visitor_notifications (
 id uuid PRIMARY KEY REFERENCES visitor_codes ON DELETE CASCADE,
 payload bytea, attempts int NOT NULL DEFAULT 0, next_try timestamptz NOT NULL DEFAULT clock_timestamp(),
 delivered_at timestamptz
);
CREATE TABLE visitor_recovery_audit (
 id uuid PRIMARY KEY, visitor_id uuid NOT NULL REFERENCES visitors, actor_id uuid NOT NULL,
 reason text NOT NULL, target_digest text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), used_at timestamptz
);
