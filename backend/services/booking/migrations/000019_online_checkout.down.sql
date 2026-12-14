UPDATE orders SET expires_at=least(expires_at,pay_until) WHERE status='held' AND pay_until IS NOT NULL;
ALTER TABLE orders DROP COLUMN pay_until;
ALTER TABLE departments DROP COLUMN sauna_deposit_percent;
