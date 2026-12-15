ALTER TABLE test_refunds
 ADD COLUMN reason text NOT NULL DEFAULT 'unspecified' CHECK(reason IN ('unspecified','customer_request','duplicate','staff_error','other')),
 ADD COLUMN comment text NOT NULL DEFAULT '' CHECK(char_length(comment)<=500),
 ADD CONSTRAINT refund_explanation CHECK(reason NOT IN ('staff_error','other') OR length(btrim(comment))>0);
CREATE INDEX test_refunds_period ON test_refunds(created_at,id);
CREATE INDEX test_refunds_order ON test_refunds(order_id,created_at);
