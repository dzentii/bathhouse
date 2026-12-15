-- An older Identity must never accept a temporary password as permanent.
-- Pending recoveries need a fresh owner reset after a downgrade.
UPDATE admins SET password_hash='disabled', version=version+1 WHERE password_reset_until IS NOT NULL;
ALTER TABLE admins DROP COLUMN password_reset_until;
