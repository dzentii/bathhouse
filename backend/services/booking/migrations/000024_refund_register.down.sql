DO $$ BEGIN
 IF EXISTS(SELECT FROM test_refunds WHERE reason<>'unspecified' OR comment<>'') THEN
 RAISE EXCEPTION 'Refund explanations would be lost';
 END IF;
END $$;
DROP INDEX test_refunds_period;
DROP INDEX test_refunds_order;
ALTER TABLE test_refunds DROP COLUMN reason,DROP COLUMN comment;
