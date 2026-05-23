package main

import (
	"log"

	"github.com/mark3labs/mcp-go/server"
)

func main() {
	s := server.NewMCPServer("debug-mcp", "1.0.0",
		server.WithToolCapabilities(true),
	)
	if err := server.ServeStdio(s); err != nil {
		log.Fatal(err)
	}
}
