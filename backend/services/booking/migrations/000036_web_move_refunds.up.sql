ALTER TABLE move_adjustments
 DROP CONSTRAINT move_adjustments_method_check,
 ALTER COLUMN shift_id DROP NOT NULL,
 ADD CONSTRAINT move_channel CHECK (
   (method IN ('cash','card') AND shift_id IS NOT NULL) OR
   (method='web' AND shift_id IS NULL AND difference<0));
ALTER TABLE orders DROP CONSTRAINT orders_split_check,
 ADD COLUMN move_refund_kopecks bigint NOT NULL DEFAULT 0,
 ADD CONSTRAINT web_move_credit CHECK (move_refund_kopecks=0 OR
   (move_refund_kopecks>0 AND booking_source='web' AND status='confirmed'
    AND (deposit_paid_kopecks=0 OR balance_paid_at IS NOT NULL))),
 ADD CONSTRAINT orders_split_check CHECK (
  (deposit_paid_kopecks=0 AND balance_paid_at IS NULL) OR
  (booking_source='web' AND status='confirmed' AND (quote->>'mode') IS NOT DISTINCT FROM 'sauna'
   AND deposit_paid_kopecks>0 AND deposit_paid_kopecks<(amount_kopecks+move_refund_kopecks)
   AND deposit_paid_kopecks=((amount_kopecks+move_refund_kopecks)+1)/2
   AND (balance_paid_at IS NOT NULL OR refunded_kopecks<=deposit_paid_kopecks)));
