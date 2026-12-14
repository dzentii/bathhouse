CREATE TABLE scheduled_layouts(
 department_id text PRIMARY KEY REFERENCES department_layouts(department_id) ON DELETE CASCADE,
 revision bigint NOT NULL, publish_at timestamptz NOT NULL, changed_ids text[] NOT NULL,
 actor_id uuid NOT NULL, actor_name text NOT NULL
);
CREATE INDEX layout_due ON scheduled_layouts(publish_at);
