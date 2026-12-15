DO $$ BEGIN
 IF EXISTS(SELECT FROM attempts WHERE part<>'full') THEN RAISE EXCEPTION 'Split payment history requires migration 6'; END IF;
END $$;
DROP INDEX bank_active;
CREATE UNIQUE INDEX bank_active ON attempts(order_id) WHERE provider<>'mock' AND status IN ('pending','accepted');
ALTER TABLE attempts DROP COLUMN part;
