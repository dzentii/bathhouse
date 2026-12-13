DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE booking_source<>'web') THEN
    RAISE EXCEPTION 'Cannot remove staff booking semantics while staff bookings exist';
  END IF;
END;
$$;
ALTER TABLE orders DROP CONSTRAINT orders_confirmation_check;
ALTER TABLE orders ADD CONSTRAINT orders_check2 CHECK (
  status<>'confirmed' OR (confirmed_at IS NOT NULL AND ticket_hash IS NOT NULL AND ticket_expires_at IS NOT NULL)
);
ALTER TABLE orders DROP CONSTRAINT orders_booking_source_check;
ALTER TABLE orders DROP COLUMN staff_actor_id, DROP COLUMN booking_source;
