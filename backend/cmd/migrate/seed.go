package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/golang-migrate/migrate/v4/source"
	"github.com/jackc/pgx/v5"
)

// Keep the migration numbers and original SQL files stable for existing installations.
type cleanSource struct{ source.Driver }

func (s cleanSource) ReadUp(version uint) (io.ReadCloser, string, error) {
	r, id, err := s.Driver.ReadUp(version)
	if err != nil || version != 2 || id != "seed" {
		return r, id, err
	}
	if err := r.Close(); err != nil {
		return nil, id, err
	}
	return io.NopCloser(strings.NewReader(`DO $$ BEGIN
 IF EXISTS (SELECT FROM departments) THEN
  RAISE EXCEPTION 'expected empty departments before clean installation';
 END IF;
END $$;
CREATE TABLE banya_clean_install (installed_at timestamptz NOT NULL DEFAULT now()); INSERT INTO banya_clean_install DEFAULT VALUES;`)), id, nil
}

func seedMode(env, mode string) (bool, error) {
	if mode == "" {
		switch env {
		case "production":
			mode = "clean"
		case "development", "test", "":
			mode = "demo"
		}
	}
	switch mode {
	case "clean":
		return true, nil
	case "demo":
		return false, nil
	}
	return false, errors.New("invalid migration data mode")
}

// An older database without provenance must never be treated as a clean installation.
// The marker travels with a normal dump and is written by migration 2 itself.
func checkOrigin(url string, clean, initial bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		return errors.New("cannot verify migration data mode")
	}
	defer conn.Close(ctx)
	var marked bool
	if err := conn.QueryRow(ctx, "SELECT to_regclass('banya_clean_install') IS NOT NULL").Scan(&marked); err != nil {
		return errors.New("cannot read migration data mode")
	}
	if marked != clean && !(initial && !marked) {
		return errors.New("database data mode mismatch, use a separate database")
	}
	return nil
}
