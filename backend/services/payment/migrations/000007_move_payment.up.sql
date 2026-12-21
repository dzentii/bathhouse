ALTER TABLE attempts DROP CONSTRAINT attempts_part_check,
 ADD COLUMN move_hash text NOT NULL DEFAULT '',
 ADD CHECK(part IN ('full','deposit','balance','move')),
 ADD CONSTRAINT move_hash_check CHECK ((part='move')=(move_hash<>''));
DROP INDEX bank_active;
CREATE UNIQUE INDEX bank_active ON attempts(order_id,(part='balance')) WHERE provider<>'mock' AND status IN ('pending','accepted') AND part<>'move';
CREATE UNIQUE INDEX active_move ON attempts(order_id,move_hash) WHERE part='move' AND status IN ('pending','accepted');
