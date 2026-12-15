package main

import (
	"banya.local/backend/internal/acquiring"
	emulator "banya.local/backend/services/alfa-emulator"
	"context"
	"log"
	"net/http"
	"os"
	"time"
)

func main() {
	accounts, e := acquiring.Load(os.Getenv("ACQUIRING_FILE"), true)
	if e != nil {
		log.Fatal(e)
	}
	s, e := emulator.New(accounts, "/data/orders.json", "http://payment:8080/api/v1/acquiring/callback", os.Getenv("EMULATOR_FAULT"))
	if e != nil {
		log.Fatal(e)
	}
	go s.Run(context.Background())
	server := http.Server{Addr: ":8080", Handler: s, ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	log.Fatal(server.ListenAndServe())
}
