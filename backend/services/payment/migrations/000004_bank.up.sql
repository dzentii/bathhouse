ALTER TABLE attempts DROP CONSTRAINT attempts_outcome_check,
 ADD CONSTRAINT attempts_outcome_check CHECK(outcome IN ('unknown','success','declined')),
 ADD COLUMN provider text NOT NULL DEFAULT 'mock' CHECK(provider IN ('mock','alfa_emulator','alfa_test')),
 ADD COLUMN bath_id integer,
 ADD COLUMN merchant text,
 ADD COLUMN deadline timestamptz,
 ADD COLUMN bank_id text,
 ADD COLUMN form_url text,
 ADD COLUMN next_check timestamptz,
 ADD COLUMN refund_target bigint NOT NULL DEFAULT 0 CHECK(refund_target BETWEEN 0 AND amount_kopecks),
 ADD COLUMN bank_refunded bigint NOT NULL DEFAULT 0 CHECK(bank_refunded BETWEEN 0 AND amount_kopecks),
 ADD COLUMN fiscal_items jsonb,
 ADD CONSTRAINT bank_context CHECK(provider='mock' OR (bath_id IS NOT NULL AND deadline IS NOT NULL AND merchant IS NOT NULL));
CREATE UNIQUE INDEX bank_order ON attempts(provider,merchant,bank_id) WHERE bank_id IS NOT NULL;
CREATE UNIQUE INDEX bank_active ON attempts(order_id) WHERE provider<>'mock' AND status IN ('pending','accepted');
CREATE INDEX bank_queue ON attempts(next_check) WHERE next_check IS NOT NULL;
CREATE TABLE bank_operations(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 attempt_id uuid NOT NULL REFERENCES attempts(id),
 operation text NOT NULL, result text NOT NULL, amount_kopecks bigint,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX bank_history ON bank_operations(attempt_id,created_at);
