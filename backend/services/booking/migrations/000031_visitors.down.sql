DO $$ BEGIN
 IF EXISTS(SELECT FROM orders WHERE visitor_id IS NOT NULL OR original_phone<>'')
    OR EXISTS(SELECT FROM visitor_claims WHERE expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'Cannot remove visitor ownership or active claims';
 END IF;
END $$;
DROP TABLE visitor_claims;
ALTER TABLE orders DROP COLUMN visitor_id, DROP COLUMN original_phone;
