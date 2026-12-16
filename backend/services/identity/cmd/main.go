package main

import (
	"banya.local/backend/internal/platform"
	identity "banya.local/backend/services/identity/internal"
	"fmt"
	"os"
)

func main() {
	if len(os.Args) == 1 {
		platform.Run(identity.Start)
		return
	}
	if len(os.Args) != 2 || os.Args[1] != "init-owner" {
		fmt.Fprintln(os.Stderr, "usage: service [init-owner]")
		os.Exit(2)
	}
	platform.Run(identity.InitOwner)
}
