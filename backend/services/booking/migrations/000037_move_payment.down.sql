DROP TRIGGER release_move_pick ON orders;
DROP FUNCTION release_move_pick();
DELETE FROM cashier_picks WHERE move_order IS NOT NULL;
ALTER TABLE cashier_picks DROP COLUMN move_order,DROP COLUMN move_data,DROP COLUMN move_guests;
ALTER TABLE move_adjustments DROP CONSTRAINT move_channel,
 ADD CONSTRAINT move_channel CHECK ((method IN ('cash','card') AND shift_id IS NOT NULL) OR (method='web' AND shift_id IS NULL AND difference<0));
ALTER TABLE payment_decisions DROP CONSTRAINT payment_decisions_part_check, ADD CHECK(part IN ('full','deposit','balance'));
DROP INDEX accepted_parts;
CREATE UNIQUE INDEX accepted_parts ON payment_decisions(order_id,part) WHERE status='accepted' AND part<>'full';
ALTER TABLE orders DROP CONSTRAINT orders_split_check,DROP COLUMN move_paid_kopecks,
 ADD CONSTRAINT orders_split_check CHECK (
  (deposit_paid_kopecks=0 AND balance_paid_at IS NULL) OR
  (booking_source='web' AND status='confirmed' AND (quote->>'mode') IS NOT DISTINCT FROM 'sauna'
   AND deposit_paid_kopecks>0 AND deposit_paid_kopecks<(amount_kopecks+move_refund_kopecks)
   AND deposit_paid_kopecks=((amount_kopecks+move_refund_kopecks)+1)/2
   AND (balance_paid_at IS NOT NULL OR refunded_kopecks<=deposit_paid_kopecks)));
