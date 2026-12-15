DO $$ BEGIN
 IF EXISTS(SELECT FROM orders WHERE ticket_generation<>0) THEN RAISE EXCEPTION 'Cannot revert revoked ticket credentials'; END IF;
END $$;
ALTER TABLE orders DROP COLUMN ticket_generation;
