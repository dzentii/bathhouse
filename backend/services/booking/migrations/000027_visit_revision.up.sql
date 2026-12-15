ALTER TABLE ticket_visits ADD COLUMN visit_revision uuid NOT NULL DEFAULT gen_random_uuid();
