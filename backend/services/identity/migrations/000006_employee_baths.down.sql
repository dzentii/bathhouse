DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM admins WHERE bath_ids IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot remove bath assignments while restricted employees exist';
    END IF;
END $$;
ALTER TABLE admins DROP COLUMN bath_ids;
