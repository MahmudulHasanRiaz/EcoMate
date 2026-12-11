package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ratelimit"
)

const courierTenant = "11111111-1111-1111-1111-111111111111"

type fakeHostResolver struct {
	tenants map[string]*platform.HostTenant
	err     error
}

func (f *fakeHostResolver) ResolveHost(_ context.Context, host string) (*platform.HostTenant, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.tenants[platform.NormaliseHost(host)], nil
}

// fakeCourierStore simulates the PG unique dedupe key in memory.
type fakeCourierStore struct {
	mu         sync.Mutex
	secrets    map[courier.Name]courier.Secrets
	secretsErr error
	insertErr  error
	events     []courier.Event
	attempts   []courier.Attempt
	seen       map[string]bool
}

func newFakeCourierStore() *fakeCourierStore {
	return &fakeCourierStore{
		secrets: map[courier.Name]courier.Secrets{},
		seen:    map[string]bool{},
	}
}

func (f *fakeCourierStore) LoadSecrets(_ context.Context, _ string, name courier.Name, _ string) (courier.Secrets, error) {
	if f.secretsErr != nil {
		return courier.Secrets{}, f.secretsErr
	}
	return f.secrets[name], nil
}

func (f *fakeCourierStore) InsertEvent(_ context.Context, ev courier.Event, attempt courier.Attempt) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.insertErr != nil {
		return false, f.insertErr
	}
	if ev.DedupeKey != nil {
		key := ev.TenantID + "|" + string(ev.Courier) + "|" + *ev.DedupeKey
		if f.seen[key] {
			attempt.Outcome = courier.OutcomeSuccess
			attempt.IsDuplicate = true
			f.attempts = append(f.attempts, attempt)
			return true, nil
		}
		f.seen[key] = true
	}
	f.events = append(f.events, ev)
	f.attempts = append(f.attempts, attempt)
	return false, nil
}

func (f *fakeCourierStore) RecordAttempt(_ context.Context, attempt courier.Attempt) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.attempts = append(f.attempts, attempt)
	return nil
}

func courierTestServer(t *testing.T) (*Server, *fakeCourierStore, *metrics.Registry) {
	t.Helper()
	srv, _, _ := testServer()
	st := newFakeCourierStore()
	reg := metrics.NewRegistry()
	srv.SetCourierIntake(&CourierIntake{
		Resolver: &fakeHostResolver{tenants: map[string]*platform.HostTenant{
			"shop.example.com": {TenantID: courierTenant, Slug: "shop", Status: "ACTIVE"},
		}},
		Store:        st,
		Limiter:      ratelimit.NewMemoryLimiter(ratelimit.CourierPolicy()),
		Allowlist:    courier.Allowlist{IDs: map[string]bool{courierTenant: true}},
		FallbackURL:  "http://tenant-api:4000",
		MaxBodyBytes: 1 << 20,
		Metrics:      reg,
	})
	return srv, st, reg
}

func courierReq(t *testing.T, srv *Server, courierName, query string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	target := "http://shop.example.com/api/webhooks/courier/" + courierName
	if query != "" {
		target += "?" + query
	}
	req := httptest.NewRequest(http.MethodPost, target, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func courierHMAC(body []byte, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

func TestCourierDarkByDefault(t *testing.T) {
	srv, _, _ := testServer() // no courier intake installed
	rec := courierReq(t, srv, "steadfast", "", []byte(`{}`), nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("dark courier route = %d, want 404 (absent)", rec.Code)
	}
}

func TestCourierSteadfastAcceptedDuplicateAndKeyless(t *testing.T) {
	srv, st, reg := courierTestServer(t)
	st.secrets[courier.Steadfast] = courier.Secrets{LegacyWebhookSecret: strPtr("sf-secret")}
	body := []byte(`{"notification_type":"delivery_status","consignment_id":"SF1","invoice":"INV-1","status":"delivered"}`)
	headers := map[string]string{
		"X-Signature":     courierHMAC(body, "sf-secret"),
		"Idempotency-Key": "key-1",
	}
	rec := courierReq(t, srv, "steadfast", "", body, headers)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"Webhook received"`) {
		t.Fatalf("accepted = %d %s", rec.Code, rec.Body.String())
	}
	if len(st.events) != 1 || len(st.attempts) != 1 {
		t.Fatalf("events/attempts = %d/%d, want 1/1", len(st.events), len(st.attempts))
	}
	ev := st.events[0]
	if ev.TenantID != courierTenant || ev.ConsignmentID != "SF1" || ev.Invoice != "INV-1" ||
		ev.AuthResult != "MATCHED" || ev.AttemptID != st.attempts[0].ID ||
		string(ev.RawBody) != string(body) {
		t.Errorf("event = %+v", ev)
	}
	if st.attempts[0].Outcome != courier.OutcomeUnknownError || st.attempts[0].CompletedAt != nil {
		t.Errorf("attempt not open: %+v", st.attempts[0])
	}

	// Replay with the same Idempotency-Key: duplicate ack, no event.
	rec = courierReq(t, srv, "steadfast", "", body, headers)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"duplicate":true`) {
		t.Fatalf("duplicate = %d %s", rec.Code, rec.Body.String())
	}
	if len(st.events) != 1 {
		t.Fatalf("duplicate created an event: %d", len(st.events))
	}
	if !st.attempts[1].IsDuplicate || st.attempts[1].Outcome != courier.OutcomeSuccess {
		t.Errorf("duplicate attempt = %+v", st.attempts[1])
	}

	// Keyless identical bodies are NOT deduped (parity pin).
	delete(headers, "Idempotency-Key")
	for i := 0; i < 2; i++ {
		if rec := courierReq(t, srv, "steadfast", "", body, headers); rec.Code != 200 {
			t.Fatalf("keyless %d = %d", i, rec.Code)
		}
	}
	if len(st.events) != 3 {
		t.Fatalf("keyless events = %d, want 3 total", len(st.events))
	}
	if got := reg.Value("courier_webhook_total", map[string]string{"courier": "steadfast", "outcome": "accepted"}); got != 3 {
		t.Errorf("accepted metric = %v, want 3", got)
	}
	if got := reg.Value("courier_webhook_total", map[string]string{"courier": "steadfast", "outcome": "duplicate"}); got != 1 {
		t.Errorf("duplicate metric = %v, want 1", got)
	}
}

func TestCourierEchoHeadersOnlyAfterAuth(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	st.secrets[courier.Pathao] = courier.Secrets{LegacyWebhookSecret: strPtr("pa-secret")}
	st.secrets[courier.Carrybee] = courier.Secrets{LegacyWebhookSecret: strPtr("cb-secret")}

	body := []byte(`{"event":"order.delivered","consignment_id":"P1"}`)
	rec := courierReq(t, srv, "pathao", "", body, map[string]string{"X-PATHAO-Signature": "pa-secret"})
	if rec.Code != 202 || rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret") != courier.PathaoIntegrationConstant {
		t.Fatalf("pathao matched = %d echo %q", rec.Code, rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret"))
	}
	rec = courierReq(t, srv, "pathao", "", body, map[string]string{"X-PATHAO-Signature": "wrong"})
	if rec.Code != 401 || rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret") != "" {
		t.Fatalf("pathao bad sig = %d echo %q, want 401 no echo", rec.Code, rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret"))
	}

	rec = courierReq(t, srv, "carrybee", "", body, map[string]string{"X-Carrybee-Webhook-Signature": "cb-secret"})
	if rec.Code != 202 || rec.Header().Get("X-CB-Webhook-Integration-Header") != "cb-secret" {
		t.Fatalf("carrybee matched = %d echo %q", rec.Code, rec.Header().Get("X-CB-Webhook-Integration-Header"))
	}
	rec = courierReq(t, srv, "carrybee", "", body, map[string]string{"X-Carrybee-Webhook-Signature": "wrong"})
	if rec.Code != 401 || rec.Header().Get("X-CB-Webhook-Integration-Header") != "" {
		t.Fatalf("carrybee bad sig = %d echo %q, want 401 no echo", rec.Code, rec.Header().Get("X-CB-Webhook-Integration-Header"))
	}
	// Auth failures recorded, no events for them.
	authFails := 0
	for _, a := range st.attempts {
		if a.Outcome == courier.OutcomeAuthFailed && a.FailureStage == courier.StageAuth {
			authFails++
		}
	}
	if authFails != 2 || len(st.events) != 2 {
		t.Errorf("authFails/events = %d/%d, want 2/2", authFails, len(st.events))
	}
}

func TestCourierUnconfiguredFailsClosed(t *testing.T) {
	srv, st, reg := courierTestServer(t)
	// All four couriers, no secret configured anywhere: 401, no
	// event stored, auth-failed attempt with the setup hint.
	for _, name := range []string{"steadfast", "pathao", "redx", "carrybee"} {
		body := []byte(`{"tracking_number":"R1","status":"delivered","invoice_number":"INV-9","event":"order.delivered","consignment_id":"C1"}`)
		rec := courierReq(t, srv, name, "", body, nil)
		if rec.Code != 401 {
			t.Fatalf("%s unconfigured = %d %s, want 401", name, rec.Code, rec.Body.String())
		}
		if rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret") != "" ||
			rec.Header().Get("X-CB-Webhook-Integration-Header") != "" {
			t.Fatalf("%s unconfigured leaked an echo header", name)
		}
	}
	if len(st.events) != 0 {
		t.Fatalf("unconfigured stored events: %+v", st.events)
	}
	authFails := 0
	for _, a := range st.attempts {
		if a.Outcome == courier.OutcomeAuthFailed && strings.Contains(a.AuthResult, "fail closed") {
			authFails++
		}
	}
	if authFails != 4 {
		t.Errorf("auth-failed attempts = %d, want 4 (%+v)", authFails, st.attempts)
	}
	if got := reg.Value("courier_webhook_total", map[string]string{"courier": "redx", "outcome": "auth_failed"}); got != 1 {
		t.Errorf("auth_failed metric = %v", got)
	}
}

func TestCourierRedXTokenNeverPersisted(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	st.secrets[courier.RedX] = courier.Secrets{LegacyWebhookSecret: strPtr("redx-secret")}
	body := []byte(`{"tracking_number":"R1","status":"paid","invoice_number":"INV-1"}`)
	rec := courierReq(t, srv, "redx", "token=redx-secret", body, nil)
	if rec.Code != 200 {
		t.Fatalf("redx token = %d", rec.Code)
	}
	for _, a := range st.attempts {
		if strings.Contains(a.Path, "token") || strings.Contains(a.Path, "redx-secret") {
			t.Errorf("attempt path leaks token: %q", a.Path)
		}
	}
	if strings.Contains(string(st.events[0].RawBody), "redx-secret") {
		t.Error("event rawBody contains the token")
	}
}

func TestCourierUnknownHostAndPlatformFailure(t *testing.T) {
	srv, _, reg := courierTestServer(t)
	req := httptest.NewRequest(http.MethodPost,
		"http://unknown.example.com/api/webhooks/courier/redx", bytes.NewReader([]byte(`{}`)))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != 404 {
		t.Fatalf("unknown host = %d, want generic 404", rec.Code)
	}
	if got := reg.Value("courier_webhook_total", map[string]string{"courier": "redx", "outcome": "unknown_host"}); got != 1 {
		t.Errorf("unknown_host metric = %v", got)
	}

	srv.courier.Resolver = &fakeHostResolver{err: errors.New("platform down")}
	rec = courierReq(t, srv, "redx", "", []byte(`{}`), nil)
	if rec.Code != 503 {
		t.Fatalf("platform failure = %d, want 503 for retry", rec.Code)
	}
}

func TestCourierFailClosedOnStoreErrors(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	body := []byte(`{"event":"order.delivered","consignment_id":"P1"}`)
	st.secretsErr = errors.New("db down")
	if rec := courierReq(t, srv, "pathao", "", body, nil); rec.Code != 503 {
		t.Fatalf("secrets error = %d, want 503", rec.Code)
	}
	st.secretsErr = nil
	st.secrets[courier.Pathao] = courier.Secrets{LegacyWebhookSecret: strPtr("pa-secret")}
	st.insertErr = errors.New("db down")
	if rec := courierReq(t, srv, "pathao", "", body,
		map[string]string{"X-PATHAO-Signature": "pa-secret"}); rec.Code != 503 {
		t.Fatalf("insert error = %d, want 503 (no ack without ledger)", rec.Code)
	}
	if len(st.events) != 0 {
		t.Errorf("events = %d, want 0", len(st.events))
	}
}

func TestCourierInvalidJSONAndBodyCap(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	st.secrets[courier.Pathao] = courier.Secrets{LegacyWebhookSecret: strPtr("pa-secret")}
	rec := courierReq(t, srv, "pathao", "", []byte(`not json`),
		map[string]string{"X-PATHAO-Signature": "pa-secret"})
	if rec.Code != 400 {
		t.Fatalf("invalid JSON = %d, want 400", rec.Code)
	}
	if rec.Header().Get("X-Pathao-Merchant-Webhook-Integration-Secret") == "" {
		t.Error("echo missing on auth-passed 400")
	}
	if len(st.events) != 0 || len(st.attempts) != 1 ||
		st.attempts[0].Outcome != courier.OutcomePayloadInvalid {
		t.Errorf("events/attempts = %d/%+v", len(st.events), st.attempts)
	}

	srv.courier.MaxBodyBytes = 16
	rec = courierReq(t, srv, "pathao", "", []byte(`{"event":"order.delivered","consignment_id":"P1"}`),
		map[string]string{"X-PATHAO-Signature": "pa-secret"})
	if rec.Code != 413 {
		t.Fatalf("oversized = %d, want 413", rec.Code)
	}
}

func TestCourierRateLimitUnverifiedOnly(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	policy := ratelimit.CourierPolicy()
	policy.Capacity = 2
	srv.courier.Limiter = ratelimit.NewMemoryLimiter(policy)
	st.secrets[courier.Carrybee] = courier.Secrets{LegacyWebhookSecret: strPtr("cb-secret")}
	body := []byte(`{"event":"order.delivered","consignment_id":"CB1"}`)

	for i := 0; i < 2; i++ {
		rec := courierReq(t, srv, "carrybee", "", body, map[string]string{"X-Carrybee-Webhook-Signature": "wrong"})
		if rec.Code != 401 {
			t.Fatalf("bad sig %d = %d, want 401", i, rec.Code)
		}
		if rec.Header().Get("X-RateLimit-Policy") != "courier_webhook" {
			t.Errorf("rate policy header = %q", rec.Header().Get("X-RateLimit-Policy"))
		}
	}
	rec := courierReq(t, srv, "carrybee", "", body, map[string]string{"X-Carrybee-Webhook-Signature": "wrong"})
	if rec.Code != 429 {
		t.Fatalf("drained bucket = %d, want 429", rec.Code)
	}
	if rec.Header().Get("X-CB-Webhook-Integration-Header") != "" {
		t.Error("echo leaked on 429")
	}
	var rl *courier.Attempt
	for i := range st.attempts {
		if st.attempts[i].Outcome == courier.OutcomeRateLimited {
			rl = &st.attempts[i]
		}
	}
	if rl == nil || rl.FailureStage != courier.StageRateLimit {
		t.Errorf("rate-limited attempt = %+v", rl)
	}
	// Verified traffic bypasses the drained bucket entirely.
	rec = courierReq(t, srv, "carrybee", "", body, map[string]string{"X-Carrybee-Webhook-Signature": "cb-secret"})
	if rec.Code != 202 {
		t.Fatalf("verified after drain = %d, want 202", rec.Code)
	}
}

func TestCourierForwardVerbatimWhenNotAllowlisted(t *testing.T) {
	srv, st, reg := courierTestServer(t)
	srv.courier.Allowlist = courier.Allowlist{} // nobody

	var gotBody []byte
	var gotHost, gotQuery, gotSig string
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		gotHost = r.Host
		gotQuery = r.URL.RawQuery
		gotSig = r.Header.Get("X-RedX-Signature")
		w.Header().Set("X-Node", "yes")
		w.WriteHeader(202)
		_, _ = w.Write([]byte(`{"status":"success","message":"from node"}`))
	}))
	defer fallback.Close()
	srv.courier.FallbackURL = fallback.URL

	body := []byte(`{"tracking_number":"R1","status":"delivered"}`)
	rec := courierReq(t, srv, "redx", "token=abc", body,
		map[string]string{"X-RedX-Signature": "sig-value"})
	if rec.Code != 202 || !strings.Contains(rec.Body.String(), "from node") ||
		rec.Header().Get("X-Node") != "yes" {
		t.Fatalf("forward relay = %d %s", rec.Code, rec.Body.String())
	}
	if string(gotBody) != string(body) || gotHost != "shop.example.com" ||
		gotQuery != "token=abc" || gotSig != "sig-value" {
		t.Errorf("forwarded body/host/query/sig = %q %q %q %q", gotBody, gotHost, gotQuery, gotSig)
	}
	if len(st.events) != 0 || len(st.attempts) != 0 {
		t.Error("forwarded delivery wrote Go rows")
	}
	if got := reg.Value("courier_webhook_total", map[string]string{"courier": "redx", "outcome": "forwarded"}); got != 1 {
		t.Errorf("forwarded metric = %v", got)
	}

	// Forward failure: 503, never ack-drop.
	fallback.Close()
	rec = courierReq(t, srv, "redx", "", body, nil)
	if rec.Code != 503 {
		t.Fatalf("forward failure = %d, want 503", rec.Code)
	}
}

func TestCourierDuplicateStorm(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	st.secrets[courier.Steadfast] = courier.Secrets{LegacyWebhookSecret: strPtr("sf-secret")}
	body := []byte(`{"consignment_id":"SF1","status":"delivered"}`)
	headers := map[string]string{
		"X-Signature":     courierHMAC(body, "sf-secret"),
		"Idempotency-Key": "storm-key",
	}
	var wg sync.WaitGroup
	codes := make([]int, 24)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = courierReq(t, srv, "steadfast", "", body, headers).Code
		}(i)
	}
	wg.Wait()
	for i, code := range codes {
		if code != 200 {
			t.Errorf("storm %d = %d, want 200", i, code)
		}
	}
	if len(st.events) != 1 {
		t.Fatalf("storm events = %d, want 1", len(st.events))
	}
}

func TestCourierSuccessBodyShape(t *testing.T) {
	srv, st, _ := courierTestServer(t)
	st.secrets[courier.Pathao] = courier.Secrets{LegacyWebhookSecret: strPtr("pa-secret")}
	rec := courierReq(t, srv, "pathao", "", []byte(`{"event":"webhook_integration"}`),
		map[string]string{"X-PATHAO-Signature": "pa-secret"})
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["status"] != "success" || decoded["message"] != "Webhook received" {
		t.Errorf("body = %v", decoded)
	}
}
