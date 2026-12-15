DROP INDEX orders_session_capacity;
ALTER TABLE walkin_policy DROP COLUMN child_from_age, DROP COLUMN full_from_age;
ALTER TABLE departments DROP COLUMN child_from_age, DROP COLUMN full_from_age;
