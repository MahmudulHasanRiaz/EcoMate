package httpapi

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ratelimit"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
)

// Step 2 handler semantics: bucket post-signature only, verified
// traffic never 429'd, spoof-proof client IP, platform outage 5xx.

func step2Server(policy ratelimit.Policy, appsErr error) *Server {
	st := store.NewMemoryStore()
	pub := publish.NewMemoryPublisher()
	bindings := &fakeBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
	}}
	apps := platform.ChannelApps{
		Stored: true,
		Meta: platform.MetaApp{
			Enabled: true, AppID: strPtr("app-1"), AppSecret: strPtr("meta-secret"),
			ConfigID: strPtr("cfg-1"), VerifyToken: strPtr("verify-me"), GraphVersion: strPtr("v23.0"),
		},
		TikTok: platform.TikTokApp{Enabled: true, ClientID: strPtr("tt-1"), ClientSecret: strPtr("tiktok-secret")},
	}
	svc := ingest.NewService(st, pub, bindings, &fakeApps{apps: apps, err: appsErr})
	signer, _ := token.NewSigner("test-secret")
	srv := New(svc, signer, "internal-secret", 0, nil, nil)
	srv.SetLimiter(ratelimit.NewMemoryLimiter(policy))
	return srv
}

var tinyPolicy = ratelimit.Policy{Capacity: 1, RefillPerMinute: 1, Tenant: "default"}

func metaPost(srv *Server, raw []byte, sig, remoteAddr, xff string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/webhooks/inbox/meta", bytes.NewReader(raw))
	if sig != "" {
		req.Header.Set("X-Hub-Signature-256", sig)
	}
	if xff != "" {
		req.Header.Set("X-Forwarded-For", xff)
	}
	if remoteAddr != "" {
		req.RemoteAddr = remoteAddr
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

// Verified webhooks never consume a token and are never 429'd,
// even with the bucket drained by unverified traffic from the
// same IP (the §1.1 regression, Boss-approved fix).
func TestVerifiedWebhookBypassesBucket(t *testing.T) {
	srv := step2Server(tinyPolicy, nil)
	raw := []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[
		{"sender":{"id":"user-1"},"message":{"mid":"mid-1","text":"hello"}}]}]}`)

	// Verified first: must not consume the single token.
	if rec := metaPost(srv, raw, metaSig(raw), "", ""); rec.Code != http.StatusOK {
		t.Fatalf("verified webhook = %d: %s", rec.Code, rec.Body.String())
	}
	// Token still there: first bad signature is 401, second is 429.
	if rec := metaPost(srv, raw, "sha256=deadbeef", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("first bad signature = %d, want 401 (verified traffic consumed a token?)", rec.Code)
	}
	rec := metaPost(srv, raw, "sha256=deadbeef", "", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("second bad signature = %d, want 429", rec.Code)
	}
	if got := rec.Header().Get("X-RateLimit-Policy"); got != "store_webhook" {
		t.Errorf("X-RateLimit-Policy = %q, want store_webhook", got)
	}
	if got := rec.Header().Get("Retry-After"); got == "" {
		t.Error("429 missing Retry-After")
	}
	// Bucket drained — verified traffic still sails through.
	for i := 0; i < 5; i++ {
		if rec := metaPost(srv, raw, metaSig(raw), "", ""); rec.Code != http.StatusOK {
			t.Fatalf("verified webhook %d with drained bucket = %d, want 200", i, rec.Code)
		}
	}
	// Missing signature header is unverified traffic too.
	if rec := metaPost(srv, raw, "", "", ""); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("unsigned with drained bucket = %d, want 429", rec.Code)
	}
}

// Spoofed XFF: client-supplied entries sit left of Caddy's appended
// entry and must not rotate the bucket. Direct public peers get no
// XFF trust at all.
func TestSpoofedXFFDoesNotRotateBucket(t *testing.T) {
	raw := []byte(`{"object":"page","entry":[]}`)
	caddyPeer := "172.18.0.5:44321" // docker-network peer = Caddy

	srv := step2Server(tinyPolicy, nil) // trustedProxies default 1
	// Real client 203.0.113.9 (rightmost, Caddy-appended); left
	// entry is attacker-spoofed.
	if rec := metaPost(srv, raw, "sha256=bad", caddyPeer, "9.9.9.9, 203.0.113.9"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("first bad sig = %d, want 401", rec.Code)
	}
	if rec := metaPost(srv, raw, "sha256=bad", caddyPeer, "8.8.8.8, 203.0.113.9"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("rotated spoofed XFF = %d, want 429 (spoof rotated the bucket)", rec.Code)
	}
	// A genuinely different client IP has its own bucket.
	if rec := metaPost(srv, raw, "sha256=bad", caddyPeer, "9.9.9.9, 198.51.100.7"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("different client IP = %d, want 401 (own bucket)", rec.Code)
	}

	// Public direct peer (port exposed, no Caddy): XFF ignored.
	srv2 := step2Server(tinyPolicy, nil)
	if rec := metaPost(srv2, raw, "sha256=bad", "203.0.113.9:5555", "1.1.1.1"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("public peer first = %d, want 401", rec.Code)
	}
	if rec := metaPost(srv2, raw, "sha256=bad", "203.0.113.9:5555", "2.2.2.2"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("public peer rotated XFF = %d, want 429", rec.Code)
	}
}

func TestClientIPTrustModel(t *testing.T) {
	srv := step2Server(tinyPolicy, nil)
	cases := []struct {
		name    string
		trusted int
		peer    string
		xff     string
		want    string
	}{
		{"caddy only, direct client", 1, "172.18.0.5:1", "203.0.113.9", "203.0.113.9"},
		{"caddy only, spoof prepended", 1, "172.18.0.5:1", "1.1.1.1, 203.0.113.9", "203.0.113.9"},
		{"cloudflare+caddy", 2, "172.18.0.5:1", "1.1.1.1, 198.51.100.7, 203.0.113.9", "198.51.100.7"},
		{"chain shorter than trust", 2, "172.18.0.5:1", "203.0.113.9", "172.18.0.5"},
		{"no trust", 0, "172.18.0.5:1", "203.0.113.9", "172.18.0.5"},
		{"public peer never trusted", 1, "203.0.113.9:1", "1.1.1.1", "203.0.113.9"},
		{"loopback peer (dev)", 1, "127.0.0.1:1", "203.0.113.9", "203.0.113.9"},
		{"malformed entry", 1, "172.18.0.5:1", "not-an-ip", "172.18.0.5"},
		{"empty xff", 1, "172.18.0.5:1", "", "172.18.0.5"},
		{"ipv6 client", 1, "172.18.0.5:1", "2001:db8::1", "2001:db8::1"},
	}
	for _, tc := range cases {
		srv.SetTrustedProxyCount(tc.trusted)
		req := httptest.NewRequest("POST", "/api/webhooks/inbox/meta", nil)
		req.RemoteAddr = tc.peer
		if tc.xff != "" {
			req.Header.Set("X-Forwarded-For", tc.xff)
		}
		if got := srv.clientIP(req); got != tc.want {
			t.Errorf("%s: clientIP = %q, want %q", tc.name, got, tc.want)
		}
	}
}

// Platform-api outage (secrets unfetchable) = 5xx so the provider
// retries — never 401 (bad-signature drop) and never 200.
func TestPlatformOutageWebhook5xx(t *testing.T) {
	srv := step2Server(tinyPolicy, errors.New("platform-api down"))
	raw := []byte(`{"object":"page","entry":[]}`)
	rec := metaPost(srv, raw, metaSig(raw), "", "")
	if rec.Code < 500 || rec.Code > 599 {
		t.Fatalf("webhook during platform outage = %d, want 5xx", rec.Code)
	}
	req := httptest.NewRequest("GET",
		"/api/webhooks/inbox/meta?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc", nil)
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, req)
	if rec2.Code < 500 || rec2.Code > 599 {
		t.Fatalf("hub verify during platform outage = %d, want 5xx", rec2.Code)
	}
}

// Failed hub handshakes are bucketed; valid ones bypass.
func TestHubVerifyBucketing(t *testing.T) {
	srv := step2Server(tinyPolicy, nil)
	get := func(token string) int {
		req := httptest.NewRequest("GET",
			"/api/webhooks/inbox/meta?hub.mode=subscribe&hub.verify_token="+token+"&hub.challenge=abc", nil)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec.Code
	}
	if code := get("verify-me"); code != http.StatusOK {
		t.Fatalf("valid hub verify = %d, want 200", code)
	}
	if code := get("wrong"); code != http.StatusUnauthorized {
		t.Fatalf("bad hub verify = %d, want 401 (valid verify consumed a token?)", code)
	}
	if code := get("wrong"); code != http.StatusTooManyRequests {
		t.Fatalf("second bad hub verify = %d, want 429", code)
	}
	if code := get("verify-me"); code != http.StatusOK {
		t.Fatalf("valid hub verify with drained bucket = %d, want 200", code)
	}
}
