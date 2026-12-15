ALTER TABLE attempts ADD COLUMN part text NOT NULL DEFAULT 'full' CHECK(part IN ('full','deposit','balance'));
DROP INDEX bank_active;
CREATE UNIQUE INDEX bank_active ON attempts(order_id,(part='balance')) WHERE provider<>'mock' AND status IN ('pending','accepted');
