DO $$ BEGIN
 IF EXISTS(SELECT FROM test_refunds) THEN RAISE EXCEPTION 'Cannot remove recorded refunds'; END IF;
END $$;
DROP TABLE test_refunds;
ALTER TABLE orders DROP COLUMN returned_seats, DROP COLUMN refunded_kopecks;
