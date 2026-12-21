ALTER TABLE move_adjustments DROP CONSTRAINT move_channel,
 ALTER COLUMN shift_id SET NOT NULL,
 ADD CONSTRAINT move_adjustments_method_check CHECK(method IN ('cash','card'));
ALTER TABLE orders DROP CONSTRAINT orders_split_check,
 DROP COLUMN move_refund_kopecks,
 ADD CONSTRAINT orders_split_check CHECK (
  (deposit_paid_kopecks=0 AND balance_paid_at IS NULL) OR
  (booking_source='web' AND status='confirmed' AND (quote->>'mode') IS NOT DISTINCT FROM 'sauna'
   AND deposit_paid_kopecks>0 AND deposit_paid_kopecks<amount_kopecks
   AND deposit_paid_kopecks=(amount_kopecks+1)/2
   AND (balance_paid_at IS NOT NULL OR refunded_kopecks<=deposit_paid_kopecks)));
