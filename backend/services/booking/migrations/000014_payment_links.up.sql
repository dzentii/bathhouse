CREATE TABLE payment_links(
 order_id uuid PRIMARY KEY REFERENCES orders(id),
 created_by uuid NOT NULL,
 secret_hash text,
 claimed_at timestamptz,
 revoked_at timestamptz,
 CHECK (num_nonnulls(secret_hash,claimed_at,revoked_at)=1)
);
CREATE INDEX payment_links_by_actor ON payment_links(created_by,order_id);
CREATE INDEX orders_sale_time ON orders(confirmed_at,id) WHERE status='confirmed' AND booking_source IN ('web','cashier');
ALTER TABLE order_history ADD COLUMN actor_name text NOT NULL DEFAULT '';
