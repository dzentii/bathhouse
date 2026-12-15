ALTER TABLE departments
 ADD COLUMN child_from_age integer NOT NULL DEFAULT 3,
 ADD COLUMN full_from_age integer NOT NULL DEFAULT 8,
 ADD CONSTRAINT age_range CHECK(child_from_age>=1 AND child_from_age<full_from_age AND full_from_age<=18);
ALTER TABLE walkin_policy
 ADD COLUMN child_from_age integer NOT NULL DEFAULT 3,
 ADD COLUMN full_from_age integer NOT NULL DEFAULT 8,
 ADD CONSTRAINT age_range CHECK(child_from_age>=1 AND child_from_age<full_from_age AND full_from_age<=18);
CREATE INDEX orders_session_capacity ON orders(department_id,ends_at,starts_at) WHERE status IN ('held','confirmed');
