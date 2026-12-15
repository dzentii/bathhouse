DO $$ BEGIN
 IF EXISTS (SELECT FROM refund_checks) THEN RAISE EXCEPTION 'Refund reconciliation still pending'; END IF;
END $$;
DROP TABLE refund_checks;
