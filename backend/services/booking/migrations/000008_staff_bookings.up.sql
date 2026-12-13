ALTER TABLE orders
  ADD COLUMN booking_source text NOT NULL DEFAULT 'web',
  ADD COLUMN staff_actor_id uuid,
  ADD CONSTRAINT orders_booking_source_check CHECK (
    (booking_source='web' AND staff_actor_id IS NULL) OR
    (booking_source IN ('phone','front_desk') AND staff_actor_id IS NOT NULL AND ticket_hash IS NULL AND ticket_expires_at IS NULL)
  );
ALTER TABLE orders DROP CONSTRAINT orders_check2;
ALTER TABLE orders ADD CONSTRAINT orders_confirmation_check CHECK (
  status<>'confirmed' OR (
    confirmed_at IS NOT NULL AND
    (booking_source<>'web' OR (ticket_hash IS NOT NULL AND ticket_expires_at IS NOT NULL))
  )
);
