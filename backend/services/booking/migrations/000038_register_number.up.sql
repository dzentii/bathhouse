ALTER TABLE cash_shifts ADD COLUMN register_number integer CHECK(register_number BETWEEN 1 AND 9999);
CREATE UNIQUE INDEX open_bath_register ON cash_shifts(bath_id,register_number)
 WHERE closed_at IS NULL AND register_number IS NOT NULL;
