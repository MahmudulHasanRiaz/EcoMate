package main

import (
	"log"
	"net/http"
	"os"
	"strconv"
	"time"
)

// Dark by construction: this binary serves nothing until it is deployed
// AND the backend is configured with REALTIME_FANOUT_URL/SECRET. It
// refuses to start without a secret so it can never run open.
func main() {
	secret := os.Getenv("REALTIME_FANOUT_SECRET")
	if len(secret) < 32 {
		log.Fatal("REALTIME_FANOUT_SECRET must be set (>= 32 chars)")
	}
	port := envOr("PORT", "4100")
	hub := NewHub(envInt("FANOUT_MAX_CONNECTIONS", 20000), envInt("FANOUT_MAX_PER_TENANT", 200), 64)
	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           NewServer(hub, secret, 15*time.Second).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: SSE connections are long-lived by design.
	}
	log.Printf("realtime-fanout listening on :%s", port)
	log.Fatal(srv.ListenAndServe())
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil && v > 0 {
		return v
	}
	return fallback
}
