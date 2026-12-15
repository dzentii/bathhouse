DO $$ BEGIN
 IF EXISTS(SELECT FROM closures) THEN RAISE EXCEPTION 'Cannot remove closure history'; END IF;
END $$;
DROP TABLE closure_items;
DROP TABLE closures;
ALTER TABLE test_refunds DROP CONSTRAINT test_refunds_reason_check,
 ADD CONSTRAINT test_refunds_reason_check CHECK(reason IN ('unspecified','customer_request','duplicate','staff_error','other'));
