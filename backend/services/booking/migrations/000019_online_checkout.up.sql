ALTER TABLE departments ALTER COLUMN web_hold_minutes SET DEFAULT 10,
 ADD COLUMN sauna_deposit_percent integer NOT NULL DEFAULT 0 CHECK(sauna_deposit_percent IN (0,50) AND (sauna_deposit_percent=0 OR mode='sauna'));
UPDATE departments SET web_hold_minutes=10, policy_version=policy_version+1
 WHERE web_hold_minutes=15 AND NOT EXISTS (
   SELECT 1 FROM audit WHERE action='policy.update' AND entity_id=departments.id
   AND after_value ? 'web_hold_minutes');
ALTER TABLE orders ADD COLUMN pay_until timestamptz;
