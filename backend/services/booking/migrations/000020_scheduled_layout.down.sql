DO $$ BEGIN
 IF EXISTS(SELECT FROM scheduled_layouts) THEN RAISE EXCEPTION 'Cancel pending layout releases before downgrade'; END IF;
END $$;
DROP TABLE scheduled_layouts;
