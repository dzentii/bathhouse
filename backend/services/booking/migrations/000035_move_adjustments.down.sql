DO $$ BEGIN
 IF EXISTS (SELECT FROM move_adjustments) THEN
  RAISE EXCEPTION 'Cannot remove recorded price adjustments';
 END IF;
END $$;
DROP TABLE move_adjustments;
