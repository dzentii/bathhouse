DO $$ BEGIN
 IF EXISTS(SELECT FROM visitors) OR EXISTS(SELECT FROM visitor_codes) THEN
  RAISE EXCEPTION 'Cannot remove visitor history or verification records';
 END IF;
END $$;
DROP TABLE visitor_recovery_audit, visitor_notifications, visitor_codes, visitor_sessions, visitors;
