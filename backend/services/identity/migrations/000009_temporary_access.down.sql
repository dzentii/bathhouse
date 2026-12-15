-- An older Identity has no concept of a temporary assignment.
DELETE FROM sessions WHERE admin_id IN (SELECT id FROM admins WHERE temporary_bath_ids IS NOT NULL);
ALTER TABLE admins DROP CONSTRAINT admins_temporary_access,
 DROP COLUMN temporary_bath_ids, DROP COLUMN temporary_from, DROP COLUMN temporary_until;
