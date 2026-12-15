DO $$ BEGIN
 IF EXISTS (SELECT FROM attempts WHERE provider<>'mock') THEN
 RAISE EXCEPTION 'Bank history present, rollback would lose data';
 END IF;
END $$;
DROP TABLE bank_operations;
ALTER TABLE attempts DROP CONSTRAINT attempts_outcome_check,
 ADD CONSTRAINT attempts_outcome_check CHECK(outcome IN ('success','declined')),
 DROP COLUMN provider,DROP COLUMN bath_id,DROP COLUMN merchant,DROP COLUMN deadline,
 DROP COLUMN bank_id,DROP COLUMN form_url,DROP COLUMN next_check,DROP COLUMN refund_target,
 DROP COLUMN bank_refunded,DROP COLUMN fiscal_items;
