-- Leave business settings, including the base party size, as last published.
ALTER TABLE departments DROP COLUMN counter_resource_ids,DROP COLUMN release_before_minutes,DROP COLUMN sauna_extra_from_age;
