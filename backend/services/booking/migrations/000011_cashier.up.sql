ALTER TABLE orders DROP CONSTRAINT orders_booking_source_check,
 ADD COLUMN test_tender text NOT NULL DEFAULT '',
 ADD CONSTRAINT orders_booking_source_check CHECK (
  (booking_source='web' AND staff_actor_id IS NULL AND test_tender='') OR
  (booking_source IN ('phone','front_desk') AND staff_actor_id IS NOT NULL AND test_tender='' AND ticket_hash IS NULL AND ticket_expires_at IS NULL) OR
  (booking_source='cashier' AND staff_actor_id IS NOT NULL AND
    ((status='confirmed' AND test_tender IN ('cash','card') AND ticket_hash IS NOT NULL AND ticket_expires_at IS NOT NULL) OR
     (status IN ('held','released','expired') AND test_tender='' AND ticket_hash IS NULL AND ticket_expires_at IS NULL)))
 );
CREATE INDEX cashier_active ON orders(staff_actor_id,expires_at,id) WHERE booking_source='cashier' AND status='held';
CREATE INDEX audit_actor_time ON audit(admin_id,created_at DESC);
ALTER TABLE audit ADD COLUMN actor_name text NOT NULL DEFAULT '';
