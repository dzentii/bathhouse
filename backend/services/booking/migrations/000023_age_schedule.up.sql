ALTER TABLE departments
 ADD COLUMN age_schedule jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(age_schedule)='array' AND jsonb_array_length(age_schedule)<=32),
 ADD COLUMN max_minors_per_adult integer NOT NULL DEFAULT 0 CHECK(max_minors_per_adult BETWEEN 0 AND 1000);
ALTER TABLE walkin_policy ADD COLUMN max_minors_per_adult integer NOT NULL DEFAULT 0 CHECK(max_minors_per_adult BETWEEN 0 AND 1000);
