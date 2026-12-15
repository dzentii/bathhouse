DO $$ BEGIN
 IF EXISTS (SELECT FROM orders WHERE handoff_shift_id IS NOT NULL AND status='held' AND expires_at>clock_timestamp()) THEN
 RAISE EXCEPTION 'Resolve active cashier handoffs before downgrade';
 END IF;
END $$;
ALTER TABLE orders DROP COLUMN handoff_shift_id;
