ALTER TABLE admins DROP CONSTRAINT admins_role_check,
 ADD CONSTRAINT admins_role_check CHECK(role IN ('owner','admin','manager','cashier','accountant','controller'));
