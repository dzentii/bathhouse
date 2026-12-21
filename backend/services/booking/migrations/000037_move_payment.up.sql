ALTER TABLE cashier_picks ADD COLUMN move_order uuid UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
 ADD COLUMN move_data jsonb, ADD COLUMN move_guests int;
CREATE FUNCTION release_move_pick() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM cashier_picks WHERE move_order=NEW.id;
 RETURN NEW;
END $$;
CREATE TRIGGER release_move_pick AFTER UPDATE OF version ON orders
 FOR EACH ROW WHEN (OLD.version<>NEW.version) EXECUTE FUNCTION release_move_pick();
ALTER TABLE move_adjustments DROP CONSTRAINT move_channel,
 ADD CONSTRAINT move_channel CHECK ((method IN ('cash','card') AND shift_id IS NOT NULL) OR (method='web' AND shift_id IS NULL));
ALTER TABLE payment_decisions DROP CONSTRAINT payment_decisions_part_check,
 ADD CHECK(part IN ('full','deposit','balance','move'));
DROP INDEX accepted_parts;
CREATE UNIQUE INDEX accepted_parts ON payment_decisions(order_id,part) WHERE status='accepted' AND part IN ('deposit','balance');
ALTER TABLE orders DROP CONSTRAINT orders_split_check,
 ADD COLUMN move_paid_kopecks bigint NOT NULL DEFAULT 0 CHECK(move_paid_kopecks>=0 AND (move_paid_kopecks=0 OR (booking_source='web' AND status='confirmed' AND (deposit_paid_kopecks=0 OR balance_paid_at IS NOT NULL)))),
 ADD CONSTRAINT orders_split_check CHECK (
  (deposit_paid_kopecks=0 AND balance_paid_at IS NULL) OR
  (booking_source='web' AND status='confirmed' AND (quote->>'mode') IS NOT DISTINCT FROM 'sauna'
   AND deposit_paid_kopecks>0 AND deposit_paid_kopecks<(amount_kopecks+move_refund_kopecks-move_paid_kopecks)
   AND deposit_paid_kopecks=((amount_kopecks+move_refund_kopecks-move_paid_kopecks)+1)/2
   AND (balance_paid_at IS NOT NULL OR refunded_kopecks<=deposit_paid_kopecks)));
