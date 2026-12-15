ALTER TABLE attempts
 ADD COLUMN register_started boolean NOT NULL DEFAULT false,
 ADD COLUMN refund_inflight bigint CHECK(refund_inflight > bank_refunded AND refund_inflight <= refund_target);
-- Never submit a second registration after an ambiguous pre-upgrade request.
UPDATE attempts SET register_started=true WHERE provider='alfa_test' AND bank_id IS NULL
 AND EXISTS (SELECT FROM bank_operations b WHERE b.attempt_id=attempts.id AND operation='register');
CREATE INDEX attempts_unsettled ON attempts(bath_id,created_at,id)
 WHERE provider<>'mock' AND (status='pending' OR refund_target>bank_refunded);
