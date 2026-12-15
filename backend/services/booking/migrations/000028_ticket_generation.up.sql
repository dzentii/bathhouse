ALTER TABLE orders ADD COLUMN ticket_generation integer NOT NULL DEFAULT 0 CHECK(ticket_generation>=0);
