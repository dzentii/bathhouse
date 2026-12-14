ALTER TABLE departments ADD COLUMN counter_resource_ids text[] NOT NULL DEFAULT '{}',
 ADD COLUMN release_before_minutes int NOT NULL DEFAULT 60 CHECK(release_before_minutes BETWEEN 0 AND 1440),
 ADD COLUMN sauna_extra_from_age int NOT NULL DEFAULT 13 CHECK(sauna_extra_from_age BETWEEN 0 AND 18);
-- Only adjust the untouched demo policy. Do not recalculate existing quotes.
UPDATE departments SET base_guests=5,policy_version=policy_version+1
 WHERE id='b2-sauna-pool' AND mode='sauna' AND policy_version=1 AND base_guests=6;
