DO $$ BEGIN
 IF EXISTS(SELECT FROM overtime_sales) THEN
  RAISE EXCEPTION 'Cannot remove recorded overtime payments';
 END IF;
END $$;
DROP TABLE overtime_sales;
ALTER TABLE walkin_policy DROP COLUMN child_kopecks,DROP COLUMN overtime_minutes,DROP COLUMN overtime_kopecks;
ALTER TABLE departments DROP COLUMN overtime_minutes,DROP COLUMN overtime_kopecks;
