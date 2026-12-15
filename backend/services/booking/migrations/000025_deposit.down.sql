DO $$ BEGIN
 IF EXISTS(SELECT FROM payment_decisions WHERE part<>'full') OR EXISTS(SELECT FROM orders WHERE deposit_paid_kopecks>0)
 THEN RAISE EXCEPTION 'Split payment history requires migration 25'; END IF;
END $$;
ALTER TABLE payment_decisions DROP COLUMN part, DROP COLUMN amount_kopecks;
ALTER TABLE orders DROP CONSTRAINT orders_confirmation_check, DROP CONSTRAINT orders_split_check,
 DROP COLUMN deposit_paid_kopecks, DROP COLUMN balance_paid_at,
 ADD CONSTRAINT orders_confirmation_check CHECK (status<>'confirmed' OR
 (confirmed_at IS NOT NULL AND (booking_source<>'web' OR (ticket_hash IS NOT NULL AND ticket_expires_at IS NOT NULL))));
