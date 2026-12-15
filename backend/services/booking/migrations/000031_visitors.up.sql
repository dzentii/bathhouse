ALTER TABLE orders ADD COLUMN visitor_id uuid, ADD COLUMN original_phone text;
-- Older drafts recorded a buyer edit but not the old number. Do not treat
-- an edited phone as proof of the original contact. Guest access is unchanged.
UPDATE orders o SET original_phone=''
WHERE o.booking_source='web' AND o.access_expires_at>now() AND o.contacts_purged_at IS NULL
 AND EXISTS(SELECT FROM order_history h WHERE h.order_id=o.id AND h.action='order.updated'
            AND h.details->>'buyer_changed'='true');
CREATE INDEX visitor_orders ON orders(visitor_id,created_at DESC,id) WHERE visitor_id IS NOT NULL;
CREATE TABLE visitor_claims (
 order_id uuid PRIMARY KEY REFERENCES orders, digest text NOT NULL,
 issued_by uuid NOT NULL, expires_at timestamptz NOT NULL
);
