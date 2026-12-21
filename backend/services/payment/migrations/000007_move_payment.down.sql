DROP INDEX active_move;
DROP INDEX bank_active;
ALTER TABLE attempts DROP CONSTRAINT attempts_part_check,DROP COLUMN move_hash,ADD CHECK(part IN ('full','deposit','balance'));
CREATE UNIQUE INDEX bank_active ON attempts(order_id,(part='balance')) WHERE provider<>'mock' AND status IN ('pending','accepted');
