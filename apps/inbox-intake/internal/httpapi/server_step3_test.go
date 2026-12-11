package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
)

// Step 3: liveness (/api/health) never flaps on dependencies;
// readiness (/readyz) checks DB + Redis and 503s when one is down.
func TestLivenessReadinessSplit(t *testing.T) {
	st := store.NewMemoryStore()
	svc := ingest.NewService(st, publish.NewMemoryPublisher(), nil, nil)
	signer, _ := token.NewSigner("test-secret")
	srv := New(svc, signer, "internal-secret", 0, nil, nil)
	redisDown := false
	srv.SetReadiness(ReadinessCheck{
		Name: "redis",
		Check: func(context.Context) error {
			if redisDown {
				return errors.New("connection refused")
			}
			return nil
		},
	})
	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		return rec
	}
	if rec := get("/api/health"); rec.Code != http.StatusOK {
		t.Fatalf("health = %d", rec.Code)
	}
	rec := get("/readyz")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"database":"ok"`) ||
		!strings.Contains(rec.Body.String(), `"redis":"ok"`) {
		t.Fatalf("readyz = %d %s", rec.Code, rec.Body.String())
	}
	redisDown = true
	rec = get("/api/readyz")
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), `"redis":"error"`) {
		t.Fatalf("readyz redis-down = %d %s", rec.Code, rec.Body.String())
	}
	// Liveness stays up while readiness is down.
	if rec := get("/api/health"); rec.Code != http.StatusOK {
		t.Fatalf("health while redis down = %d, want 200", rec.Code)
	}
	// No /metrics route on the public mux (internal listener only).
	if rec := get("/metrics"); rec.Code != http.StatusNotFound {
		t.Fatalf("public /metrics = %d, want 404", rec.Code)
	}
}
