ALTER TABLE departments ADD COLUMN online_resource_ids text[] NOT NULL DEFAULT '{}', ADD CONSTRAINT separate_sales_channels CHECK (NOT (online_resource_ids && counter_resource_ids));
