ALTER TABLE orders ADD COLUMN handoff_shift_id uuid REFERENCES cash_shifts(id);
CREATE INDEX cashier_incoming ON orders(handoff_shift_id,expires_at,id)
 WHERE handoff_shift_id IS NOT NULL AND status='held';
