package metrics

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExposition(t *testing.T) {
	r := NewRegistry()
	r.GaugeAdd("inbox_ws_connections", 3)
	r.Inc("inbox_ws_connects_total", nil)
	r.Inc("inbox_events_published_total", map[string]string{"type": "inbox.message"})
	r.Inc("inbox_events_published_total", map[string]string{"type": "inbox.message"})
	r.Inc("inbox_viewer_lock_total", map[string]string{"outcome": "refused"})

	rec := httptest.NewRecorder()
	r.Handler().ServeHTTP(rec, httptest.NewRequest("GET", "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{
		"# TYPE inbox_ws_connections gauge",
		"inbox_ws_connections 3",
		"inbox_ws_connects_total 1",
		`inbox_events_published_total{type="inbox.message"} 2`,
		`inbox_viewer_lock_total{outcome="refused"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("exposition missing %q\n%s", want, body)
		}
	}
	if got := r.Value("inbox_events_published_total", map[string]string{"type": "inbox.message"}); got != 2 {
		t.Errorf("value = %v", got)
	}
}
