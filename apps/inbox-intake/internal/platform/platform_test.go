package platform

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// ResolveBinding must distinguish unbound (404 → drop) from
// resolution failure (error → webhook 5xx), so a platform-api outage
// never silently loses verified webhooks.
func TestResolveBindingOutcomes(t *testing.T) {
	ctx := context.Background()

	unbound := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "not found", http.StatusNotFound)
	}))
	defer unbound.Close()
	binding, err := NewClient(unbound.URL, "secret").ResolveBinding(ctx, "MESSENGER", "page-1")
	if binding != nil || err != nil {
		t.Errorf("404 = (%v, %v), want (nil, nil) unbound", binding, err)
	}

	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer broken.Close()
	if _, err := NewClient(broken.URL, "secret").ResolveBinding(ctx, "MESSENGER", "page-1"); err == nil {
		t.Error("500 = nil error, want resolution failure")
	}

	bound := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-platform-service-token") != "secret" {
			t.Errorf("missing service token header")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"tenantId":"tenant-1","connectionId":"conn-1","status":"ACTIVE"}`))
	}))
	defer bound.Close()
	binding, err = NewClient(bound.URL, "secret").ResolveBinding(ctx, "MESSENGER", "page-1")
	if err != nil || binding == nil || binding.TenantID != "tenant-1" || binding.ConnectionID != "conn-1" {
		t.Errorf("200 = (%+v, %v)", binding, err)
	}

	// Unconfigured client is a failure, not an unbound drop.
	if _, err := NewClient("", "").ResolveBinding(ctx, "MESSENGER", "page-1"); err == nil {
		t.Error("unconfigured client = nil error, want failure")
	}
	// Empty account id is unbound (nothing to resolve).
	if binding, err := NewClient(bound.URL, "secret").ResolveBinding(ctx, "MESSENGER", ""); binding != nil || err != nil {
		t.Errorf("empty account = (%v, %v), want (nil, nil)", binding, err)
	}
}

const appsJSON = `{"stored":true,"meta":{"enabled":true,"appId":"app-1","appSecret":"meta-secret","configId":"cfg-1","verifyToken":"verify-me","graphVersion":"v23.0"},"tiktok":{"enabled":true,"clientId":"tt-1","clientSecret":"tt-secret","authUrl":"https://example.com"}}`

// Channel secrets: 60s cache, outage = error (webhook 5xx, never a
// bad-signature drop), stale secrets never served past TTL, short
// negative-cache so recovery is near-immediate.
func TestGetAppsCacheAndOutage(t *testing.T) {
	ctx := context.Background()
	var calls atomic.Int32
	var down atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/internal/settings/inbox-channel-apps" {
			t.Errorf("path = %q, want /api/internal/settings/inbox-channel-apps", r.URL.Path)
		}
		if down.Load() {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(appsJSON))
	}))
	defer srv.Close()

	now := time.Unix(1_700_000_000, 0)
	client := NewClient(srv.URL+"/api", "secret")
	client.now = func() time.Time { return now }

	apps, err := client.GetApps(ctx)
	if err != nil || apps.Meta.AppSecret == nil || *apps.Meta.AppSecret != "meta-secret" {
		t.Fatalf("first GetApps = %+v, %v", apps, err)
	}
	now = now.Add(59 * time.Second)
	if _, err := client.GetApps(ctx); err != nil || calls.Load() != 1 {
		t.Fatalf("within 60s cache: err=%v calls=%d, want cached", err, calls.Load())
	}

	// Cache expires during an outage: error, NOT stale secrets and
	// NOT an empty config.
	down.Store(true)
	now = now.Add(2 * time.Second)
	if _, err := client.GetApps(ctx); err == nil {
		t.Fatal("GetApps during outage after cache expiry = nil error, want fail-closed error")
	}
	// Negative cache: immediate retry does not hammer platform-api.
	before := calls.Load()
	if _, err := client.GetApps(ctx); err == nil || calls.Load() != before {
		t.Fatalf("negative cache: err=%v calls %d->%d", err, before, calls.Load())
	}
	// Recovery after the 2s backoff, without waiting 60s.
	down.Store(false)
	now = now.Add(3 * time.Second)
	apps, err = client.GetApps(ctx)
	if err != nil || apps.Meta.AppSecret == nil {
		t.Fatalf("GetApps after recovery = %+v, %v", apps, err)
	}
}

// Unconfigured client and legitimately-unconfigured channel are
// different outcomes: the first is an error (5xx), the second is a
// fetched empty config (signature fails closed with 401).
func TestGetAppsUnconfiguredVsEmpty(t *testing.T) {
	ctx := context.Background()
	if _, err := NewClient("", "").GetApps(ctx); err == nil {
		t.Error("unconfigured client = nil error, want failure")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"stored":false,"meta":{"enabled":false},"tiktok":{"enabled":false}}`))
	}))
	defer srv.Close()
	apps, err := NewClient(srv.URL+"/api", "secret").GetApps(ctx)
	if err != nil {
		t.Fatalf("stored=false fetch = error %v, want empty config", err)
	}
	if apps.Stored || apps.Meta.AppSecret != nil {
		t.Errorf("apps = %+v, want unconfigured", apps)
	}
}

// Courier host resolution: 200 tenant, 404 unknown (nil, nil),
// 5xx/transport failure (nil, err) — the 404-vs-failure distinction
// decides drop vs courier-retry. Positive cache 60s, negative 2s.
func TestResolveHostOutcomesAndCache(t *testing.T) {
	ctx := context.Background()
	var calls atomic.Int32
	mode := atomic.Int32{} // 0 ok, 1 unknown, 2 down
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/internal/tenants/resolve-host" {
			t.Errorf("path = %s", r.URL.Path)
		}
		if r.Header.Get("x-platform-service-token") != "secret" {
			t.Errorf("missing service token")
		}
		if got := r.URL.Query().Get("host"); got != "shop.example.com" {
			t.Errorf("host query = %q, want normalised", got)
		}
		switch mode.Load() {
		case 1:
			w.WriteHeader(http.StatusNotFound)
		case 2:
			w.WriteHeader(http.StatusBadGateway)
		default:
			_, _ = w.Write([]byte(`{"tenantId":"11111111-1111-1111-1111-111111111111","slug":"shop","status":"ACTIVE"}`))
		}
	}))
	defer srv.Close()

	client := NewClient(srv.URL+"/api", "secret")
	now := time.Now()
	client.now = func() time.Time { return now }

	tenant, err := client.ResolveHost(ctx, "Shop.Example.COM:443")
	if err != nil || tenant == nil || tenant.Slug != "shop" {
		t.Fatalf("resolve = %+v, %v", tenant, err)
	}
	// Positive cache: no second fetch within 60s.
	if _, err := client.ResolveHost(ctx, "shop.example.com"); err != nil || calls.Load() != 1 {
		t.Fatalf("cached resolve calls = %d, err %v", calls.Load(), err)
	}
	// Past TTL: refetch; now unknown host.
	now = now.Add(61 * time.Second)
	mode.Store(1)
	tenant, err = client.ResolveHost(ctx, "shop.example.com")
	if err != nil || tenant != nil {
		t.Fatalf("unknown = %+v, %v; want nil, nil", tenant, err)
	}
	// Negative cache 2s, then platform failure is an error.
	mode.Store(2)
	if _, err := client.ResolveHost(ctx, "shop.example.com"); err != nil {
		t.Fatalf("negative-cached unknown = err %v, want nil", err)
	}
	now = now.Add(3 * time.Second)
	if _, err := client.ResolveHost(ctx, "shop.example.com"); err == nil {
		t.Fatal("platform 502 = nil error, want failure for 503")
	}
	// Empty host and unconfigured client.
	if tenant, err := client.ResolveHost(ctx, ""); tenant != nil || err != nil {
		t.Errorf("empty host = %+v, %v", tenant, err)
	}
	if _, err := NewClient("", "").ResolveHost(ctx, "shop.example.com"); err == nil {
		t.Error("unconfigured client = nil error")
	}
}

func TestNormaliseHost(t *testing.T) {
	for in, want := range map[string]string{
		"Shop.Example.com":          "shop.example.com",
		"shop.example.com:443":      "shop.example.com",
		"https://shop.example.com/": "shop.example.com",
		"  shop.example.com  ":      "shop.example.com",
		"":                          "",
	} {
		if got := NormaliseHost(in); got != want {
			t.Errorf("NormaliseHost(%q) = %q, want %q", in, got, want)
		}
	}
}

// Cross-request binding cache: positive 60s, unknown/failure 2s,
// concurrent misses share one fetch (singleflight).
func TestResolveBindingCacheTTLAndSingleflight(t *testing.T) {
	ctx := context.Background()
	var calls atomic.Int32
	mode := atomic.Int32{} // 0 bound, 1 unknown, 2 down
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		time.Sleep(20 * time.Millisecond) // widen the singleflight window
		switch mode.Load() {
		case 1:
			w.WriteHeader(http.StatusNotFound)
		case 2:
			w.WriteHeader(http.StatusBadGateway)
		default:
			_, _ = w.Write([]byte(`{"tenantId":"tenant-1","connectionId":"conn-1"}`))
		}
	}))
	defer srv.Close()

	client := NewClient(srv.URL, "secret")
	now := time.Now()
	client.now = func() time.Time { return now }

	// 8 concurrent resolves of one account = 1 platform call.
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		go func() {
			b, err := client.ResolveBinding(ctx, "MESSENGER", "page-1")
			if err == nil && (b == nil || b.TenantID != "tenant-1") {
				err = errTestBinding
			}
			errs <- err
		}()
	}
	for i := 0; i < 8; i++ {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent resolve: %v", err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("singleflight calls = %d, want 1", calls.Load())
	}
	// Positive cache within 60s; a different account still fetches.
	if _, err := client.ResolveBinding(ctx, "MESSENGER", "page-1"); err != nil || calls.Load() != 1 {
		t.Fatalf("cached resolve calls = %d, err %v", calls.Load(), err)
	}
	if _, err := client.ResolveBinding(ctx, "MESSENGER", "page-2"); err != nil || calls.Load() != 2 {
		t.Fatalf("other account calls = %d, err %v", calls.Load(), err)
	}
	// Past TTL: refetch; now unknown (negative-cached 2s only).
	now = now.Add(61 * time.Second)
	mode.Store(1)
	if b, err := client.ResolveBinding(ctx, "MESSENGER", "page-1"); b != nil || err != nil {
		t.Fatalf("unknown = %+v, %v; want nil, nil", b, err)
	}
	mode.Store(2)
	if b, err := client.ResolveBinding(ctx, "MESSENGER", "page-1"); b != nil || err != nil {
		t.Fatalf("negative-cached unknown = %+v, %v; want nil, nil", b, err)
	}
	now = now.Add(3 * time.Second)
	if _, err := client.ResolveBinding(ctx, "MESSENGER", "page-1"); err == nil {
		t.Fatal("platform 502 past negative TTL = nil error, want failure")
	}
}

var errTestBinding = &testBindingError{}

type testBindingError struct{}

func (*testBindingError) Error() string { return "unexpected binding" }
