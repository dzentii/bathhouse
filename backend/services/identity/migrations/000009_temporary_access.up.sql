ALTER TABLE admins
 ADD COLUMN temporary_bath_ids integer[],
 ADD COLUMN temporary_from timestamptz,
 ADD COLUMN temporary_until timestamptz,
 ADD CONSTRAINT admins_temporary_access CHECK (
  (temporary_bath_ids IS NULL AND temporary_from IS NULL AND temporary_until IS NULL)
  OR (temporary_bath_ids IS NOT NULL AND temporary_from IS NOT NULL AND temporary_until IS NOT NULL
      AND temporary_from < temporary_until AND active AND role <> 'owner' AND bath_ids IS NOT NULL
      AND cardinality(temporary_bath_ids) > 0 AND cardinality(temporary_bath_ids)+cardinality(bath_ids)<=100
      AND NOT (temporary_bath_ids && bath_ids) AND 0 < ALL(temporary_bath_ids)
      AND array_position(temporary_bath_ids,NULL) IS NULL));
