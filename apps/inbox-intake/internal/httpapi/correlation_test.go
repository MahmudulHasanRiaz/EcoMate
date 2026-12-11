package httpapi

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
)

// Launch-gap audit 2026-12-10: x-correlation-id is read, echoed, and
// stamped on the courier forward so Node rows share the Go id.
func TestCorrelationEchoAndMint(t *testing.T) {
	srv, _, _ := testServer()
	rec := doReq(t, srv, "GET", "/api/health", nil,
		map[string]string{"X-Correlation-Id": "corr-inbound-1"})
	if got := rec.Header().Get("X-Correlation-Id"); got != "corr-inbound-1" {
		t.Errorf("echo = %q, want corr-inbound-1", got)
	}
	rec = doReq(t, srv, "GET", "/api/health", nil, nil)
	if got := rec.Header().Get("X-Correlation-Id"); len(got) != 36 {
		t.Errorf("minted id = %q, want UUID", got)
	}
	rec = doReq(t, srv, "GET", "/api/health", nil,
		map[string]string{"X-Correlation-Id": "bad id with spaces"})
	if got := rec.Header().Get("X-Correlation-Id"); got == "bad id with spaces" || len(got) != 36 {
		t.Errorf("invalid inbound id not replaced: %q", got)
	}
}

func TestCourierForwardStampsCorrelationID(t *testing.T) {
	srv, _, _ := courierTestServer(t)
	srv.courier.Allowlist = courier.Allowlist{} // forward path

	var gotCorr string
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		gotCorr = r.Header.Get("X-Correlation-Id")
		w.WriteHeader(202)
	}))
	defer fallback.Close()
	srv.courier.FallbackURL = fallback.URL

	body := []byte(`{"tracking_number":"R1","status":"delivered"}`)
	rec := courierReq(t, srv, "redx", "", body,
		map[string]string{"X-Correlation-Id": "corr-courier-9"})
	if rec.Code != 202 {
		t.Fatalf("forward = %d", rec.Code)
	}
	if gotCorr != "corr-courier-9" {
		t.Errorf("forwarded correlation id = %q, want corr-courier-9", gotCorr)
	}
	if got := rec.Header().Get("X-Correlation-Id"); got != "corr-courier-9" {
		t.Errorf("response echo = %q, want corr-courier-9", got)
	}
}
