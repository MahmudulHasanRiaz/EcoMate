package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
)

// Step 1 handler semantics: no silent loss (5xx on failure),
// per-POST binding dedupe, 3MiB cap, signature before parse.

type countingBindings struct {
	mu    sync.Mutex
	calls map[string]int
	m     map[string]platform.Binding
	err   error
}

func (c *countingBindings) ResolveBinding(_ context.Context, channel, account string) (*platform.Binding, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.calls == nil {
		c.calls = map[string]int{}
	}
	c.calls[channel+"|"+account]++
	if c.err != nil {
		return nil, c.err
	}
	b, ok := c.m[channel+"|"+account]
	if !ok {
		return nil, nil
	}
	return &b, nil
}

// failingStore fails ingest like a dead database would.
type failingStore struct {
	store.Store
}

func (failingStore) IngestInbound(context.Context, store.IngestParams) (store.IngestResult, error) {
	return store.IngestResult{}, errors.New("database unavailable")
}

func step1Server(bindings platform.BindingResolver, st store.Store) (*Server, *publish.MemoryPublisher) {
	pub := publish.NewMemoryPublisher()
	apps := platform.ChannelApps{
		Stored: true,
		Meta: platform.MetaApp{
			Enabled: true, AppID: strPtr("app-1"), AppSecret: strPtr("meta-secret"),
			ConfigID: strPtr("cfg-1"), VerifyToken: strPtr("verify-me"), GraphVersion: strPtr("v23.0"),
		},
		TikTok: platform.TikTokApp{Enabled: true, ClientID: strPtr("tt-1"), ClientSecret: strPtr("tiktok-secret")},
	}
	svc := ingest.NewService(st, pub, bindings, &fakeApps{apps: apps})
	signer, _ := token.NewSigner("test-secret")
	return New(svc, signer, "internal-secret", 0, nil, nil), pub
}

func metaBatch(events int, account string) []byte {
	var b strings.Builder
	b.WriteString(`{"object":"page","entry":[{"id":"` + account + `","messaging":[`)
	for i := 0; i < events; i++ {
		if i > 0 {
			b.WriteString(",")
		}
		fmt.Fprintf(&b, `{"sender":{"id":"user-%d"},"message":{"mid":"mid-%d","text":"hello %d"}}`, i, i, i)
	}
	b.WriteString(`]}]}`)
	return []byte(b.String())
}

func TestWebhookIngestFailureAnswers5xx(t *testing.T) {
	bindings := &countingBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
	}}
	srv, pub := step1Server(bindings, failingStore{store.NewMemoryStore()})
	raw := metaBatch(1, "page-1")
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code < 500 {
		t.Fatalf("ingest failure = %d, want 5xx (provider must retry): %s", rec.Code, rec.Body.String())
	}
	if n := countMessages(t, pub); n != 0 {
		t.Errorf("published %d messages for a failed ingest", n)
	}
}

func TestWebhookBindingFailureAnswers5xx(t *testing.T) {
	bindings := &countingBindings{err: errors.New("platform-api unavailable")}
	srv, _ := step1Server(bindings, store.NewMemoryStore())
	raw := metaBatch(1, "page-1")
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code < 500 {
		t.Fatalf("binding failure = %d, want 5xx (never silently drop): %s", rec.Code, rec.Body.String())
	}
}

func TestWebhookBindingDedupePerPost(t *testing.T) {
	bindings := &countingBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
	}}
	st := store.NewMemoryStore()
	srv, pub := step1Server(bindings, st)
	raw := metaBatch(10, "page-1")
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("batch = %d: %s", rec.Code, rec.Body.String())
	}
	if got := bindings.calls["MESSENGER|page-1"]; got != 1 {
		t.Errorf("binding resolved %d times for one account in one POST, want 1", got)
	}
	if n := countMessages(t, pub); n != 10 {
		t.Errorf("messages = %d, want 10", n)
	}
	// A second POST resolves again (no cross-request cache).
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("replay batch = %d", rec.Code)
	}
	if got := bindings.calls["MESSENGER|page-1"]; got != 2 {
		t.Errorf("binding calls after second POST = %d, want 2", got)
	}
	if n := countMessages(t, pub); n != 10 {
		t.Errorf("messages after duplicate batch = %d, want still 10", n)
	}
}

func TestWebhookBodyCap3MiB(t *testing.T) {
	bindings := &countingBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
	}}
	srv, pub := step1Server(bindings, store.NewMemoryStore())

	// ~2MiB of signed padding in the text: accepted (old 1MiB cap
	// would have dropped this legitimate batch).
	bigText := strings.Repeat("a", 2<<20)
	raw := []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[{"sender":{"id":"user-1"},"message":{"mid":"mid-big","text":"` + bigText + `"}}]}]}`)
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("2MiB signed body = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if n := countMessages(t, pub); n != 1 {
		t.Fatalf("messages = %d, want 1", n)
	}

	// Over 3MiB: 413 before signature/parse work.
	overText := strings.Repeat("a", 3<<20)
	raw = []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[{"sender":{"id":"user-1"},"message":{"mid":"mid-over","text":"` + overText + `"}}]}]}`)
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("over-cap body = %d, want 413", rec.Code)
	}
}

func TestWebhookSignatureBeforeParse(t *testing.T) {
	srv, _, _ := testServer()
	malformed := []byte(`{"object":"page",broken`)
	// Bad signature + malformed JSON: 401, proving the signature is
	// checked before any parsing.
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", malformed,
		map[string]string{"X-Hub-Signature-256": "sha256=deadbeef"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("bad sig + malformed = %d, want 401", rec.Code)
	}
	// Good signature + malformed JSON: 400.
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/meta", malformed,
		map[string]string{"X-Hub-Signature-256": metaSig(malformed)})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("good sig + malformed = %d, want 400", rec.Code)
	}
	// WhatsApp + TikTok take the same order.
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/whatsapp", malformed,
		map[string]string{"X-Hub-Signature-256": "sha256=deadbeef"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("whatsapp bad sig + malformed = %d, want 401", rec.Code)
	}
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/tiktok", malformed,
		map[string]string{"TikTok-Signature": "t=1,s=deadbeef"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("tiktok bad sig + malformed = %d, want 401", rec.Code)
	}
}
