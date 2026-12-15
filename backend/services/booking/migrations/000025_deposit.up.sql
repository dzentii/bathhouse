ALTER TABLE orders DROP CONSTRAINT orders_confirmation_check,
 ADD COLUMN deposit_paid_kopecks bigint NOT NULL DEFAULT 0,
 ADD COLUMN balance_paid_at timestamptz,
 ADD CONSTRAINT orders_split_check CHECK (
  (deposit_paid_kopecks=0 AND balance_paid_at IS NULL) OR
  (booking_source='web' AND status='confirmed' AND (quote->>'mode') IS NOT DISTINCT FROM 'sauna'
   AND deposit_paid_kopecks>0 AND deposit_paid_kopecks<amount_kopecks
   AND deposit_paid_kopecks=(amount_kopecks+1)/2
   AND (balance_paid_at IS NOT NULL OR refunded_kopecks<=deposit_paid_kopecks))),
 ADD CONSTRAINT orders_confirmation_check CHECK (status<>'confirmed' OR (
  confirmed_at IS NOT NULL AND (booking_source<>'web' OR
   CASE WHEN deposit_paid_kopecks>0 AND balance_paid_at IS NULL
   THEN ticket_hash IS NULL AND ticket_expires_at IS NULL
   ELSE ticket_hash IS NOT NULL AND ticket_expires_at IS NOT NULL END)));
CREATE INDEX balance_dates ON orders(balance_paid_at) WHERE balance_paid_at IS NOT NULL;
ALTER TABLE payment_decisions ADD COLUMN part text NOT NULL DEFAULT 'full' CHECK(part IN ('full','deposit','balance')),
 ADD COLUMN amount_kopecks bigint;
UPDATE payment_decisions p SET amount_kopecks=o.amount_kopecks FROM orders o WHERE p.order_id=o.id AND p.status='accepted';
CREATE UNIQUE INDEX accepted_parts ON payment_decisions(order_id,part) WHERE status='accepted' AND part<>'full';
