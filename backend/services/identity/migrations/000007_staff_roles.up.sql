ALTER TABLE admins DROP CONSTRAINT admins_role_check, DROP CONSTRAINT admins_bath_scope_check;
ALTER TABLE admins ADD CONSTRAINT admins_role_check CHECK(role IN ('owner','admin','manager','cashier','accountant')),
 ADD CONSTRAINT admins_bath_scope_check CHECK (bath_ids IS NULL OR (
 role <> 'owner' AND cardinality(bath_ids)<=100 AND 0<ALL(bath_ids) AND array_position(bath_ids,NULL) IS NULL));
