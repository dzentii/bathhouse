ALTER TABLE resources ADD COLUMN seat_comment text NOT NULL DEFAULT '' CHECK (char_length(seat_comment)<=200);
