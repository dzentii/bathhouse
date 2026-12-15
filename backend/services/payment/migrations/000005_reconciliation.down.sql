DO $$ BEGIN
 IF EXISTS (SELECT FROM attempts WHERE refund_inflight IS NOT NULL OR (register_started AND bank_id IS NULL AND status='pending')) THEN
 RAISE EXCEPTION 'Cannot discard unresolved acquiring operations';
 END IF;
END $$;
DROP INDEX attempts_unsettled;
ALTER TABLE attempts DROP COLUMN register_started,DROP COLUMN refund_inflight;
