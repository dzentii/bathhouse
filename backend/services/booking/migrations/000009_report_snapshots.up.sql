CREATE TABLE report_snapshots (
 id uuid PRIMARY KEY,
 saved_at timestamptz NOT NULL,
 saved_by uuid NOT NULL,
 from_date date NOT NULL,
 to_date date NOT NULL CHECK (to_date - from_date BETWEEN 0 AND 13),
 bath_ids integer[] NOT NULL CHECK (cardinality(bath_ids)>0),
 department_id text NOT NULL,
 report jsonb NOT NULL
);
CREATE INDEX report_snapshots_recent ON report_snapshots(saved_at DESC,id DESC);
