ALTER TABLE resources ADD COLUMN row_label text NOT NULL DEFAULT '',
 ADD COLUMN width integer NOT NULL DEFAULT 20,
 ADD COLUMN height integer NOT NULL DEFAULT 20,
 ADD COLUMN rotation integer NOT NULL DEFAULT 0;
CREATE SEQUENCE layout_revision;
CREATE TABLE department_layouts (
 department_id text PRIMARY KEY REFERENCES departments(id) ON DELETE CASCADE,
 elements jsonb NOT NULL DEFAULT '[]',
 draft jsonb
);
