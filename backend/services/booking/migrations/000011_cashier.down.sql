-- Cashier operations must not silently become unpaid manual bookings.
DROP INDEX audit_actor_time;
DROP INDEX cashier_active;
ALTER TABLE orders DROP CONSTRAINT orders_booking_source_check, DROP COLUMN test_tender,
 ADD CONSTRAINT orders_booking_source_check CHECK (
 (booking_source='web' AND staff_actor_id IS NULL) OR
 (booking_source IN ('phone','front_desk') AND staff_actor_id IS NOT NULL AND ticket_hash IS NULL AND ticket_expires_at IS NULL));
ALTER TABLE audit DROP COLUMN actor_name;
