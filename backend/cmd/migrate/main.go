package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"

	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/postgres"
	"github.com/golang-migrate/migrate/v4/source/file"
)

func main() {
	p, e := filepath.Abs(os.Getenv("MIGRATIONS_PATH"))
	if e != nil {
		log.Fatal("invalid migration path")
	}
	url := os.Getenv("DATABASE_URL")
	src, e := (&file.File{}).Open("file://" + p)
	if e != nil {
		log.Fatal("cannot read migration directory")
	}
	clean, e := seedMode(os.Getenv("APP_ENV"), os.Getenv("MIGRATION_DATA"))
	if e != nil {
		log.Fatal(e)
	}
	_, e = os.Stat(filepath.Join(p, "000002_seed.up.sql"))
	seeded := e == nil
	if e != nil && !os.IsNotExist(e) {
		log.Fatal("cannot inspect seed migration")
	}
	if seeded && clean {
		src = cleanSource{src}
	}
	m, e := migrate.NewWithSourceInstance("file", src, url)
	if e != nil {
		log.Fatal("cannot initialize migrations")
	}
	defer func() {
		sourceErr, dbErr := m.Close()
		if sourceErr != nil || dbErr != nil {
			log.Print("migration connections did not close cleanly")
		}
	}()
	direction := "up"
	if len(os.Args) > 1 {
		direction = os.Args[1]
	}
	if seeded {
		v, dirty, err := m.Version()
		if dirty || (err != nil && !errors.Is(err, migrate.ErrNilVersion)) {
			log.Fatal("cannot verify clean schema version")
		}
		if err := checkOrigin(url, clean, err != nil || v < 2); err != nil {
			log.Fatal(err)
		}
		if clean && direction == "down" {
			log.Fatal("clean installations do not support downgrade")
		}
	}
	switch direction {
	case "up":
		e = m.Up()
	case "down":
		e = m.Steps(-1)
	default:
		log.Fatal("usage: migrate [up|down]")
	}
	if e != nil && !errors.Is(e, migrate.ErrNoChange) {
		log.Fatal("migration failed, inspect the schema version and database logs")
	}
	if seeded && direction == "up" {
		if err := checkOrigin(url, clean, false); err != nil {
			log.Fatal(err)
		}
	}
	log.Print("migrations applied")
}
