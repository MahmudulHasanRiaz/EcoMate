package httpapi

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
)

const tenant = "tenant-1"

type fakeBindings struct{ m map[string]platform.Binding }

func (f *fakeBindings) ResolveBinding(_ context.Context, channel, account string) (*platform.Binding, error) {
	b, ok := f.m[channel+"|"+account]
	if !ok {
		return nil, nil
	}
	return &b, nil
}

type fakeApps struct {
	apps platform.ChannelApps
	err  error
}

func (f *fakeApps) GetApps(_ context.Context) (platform.ChannelApps, error) { return f.apps, f.err }

func strPtr(s string) *string { return &s }

func testServer() (*Server, *store.MemoryStore, *publish.MemoryPublisher) {
	st := store.NewMemoryStore()
	pub := publish.NewMemoryPublisher()
	bindings := &fakeBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
		"WHATSAPP|pn-1":    {TenantID: tenant, ConnectionID: "conn-wa"},
		"TIKTOK|biz-1":     {TenantID: tenant, ConnectionID: "conn-tt"},
	}}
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
	srv := New(svc, signer, "internal-secret", 1<<20, nil, nil)
	return srv, st, pub
}

func metaSig(raw []byte) string {
	mac := hmac.New(sha256.New, []byte("meta-secret"))
	mac.Write(raw)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func doReq(t *testing.T, srv *Server, method, target string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	// Default peer is a private overlay address (direct internal
	// caller); httptest's default 192.0.2.1 is public and the
	// internal-peer guard rightly rejects it.
	return doReqFrom(t, srv, method, target, body, headers, "10.0.0.5:1234")
}

func doReqFrom(t *testing.T, srv *Server, method, target string, body []byte, headers map[string]string, remoteAddr string) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, target, rdr)
	req.RemoteAddr = remoteAddr
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func countMessages(t *testing.T, pub *publish.MemoryPublisher) int {
	t.Helper()
	evs, _, _ := pub.Snapshot()
	n := 0
	for _, e := range evs {
		if e.Type == events.TypeMessage {
			n++
		}
	}
	return n
}

func TestHealth(t *testing.T) {
	srv, _, _ := testServer()
	rec := doReq(t, srv, "GET", "/api/health", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("health = %d", rec.Code)
	}
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body["status"] != "ok" || body["service"] != "go-api" {
		t.Errorf("health body = %v", body)
	}
}

func TestMetaWebhookEndToEnd(t *testing.T) {
	srv, _, pub := testServer()
	raw := []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[
		{"sender":{"id":"user-1"},"message":{"mid":"mid-1","text":"hello"}},
		{"sender":{"id":"user-1"},"delivery":{"mids":["mid-0"]}}
	]}]}`)
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("webhook = %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body["received"] != true {
		t.Errorf("body = %v, want {received:true}", body)
	}
	if n := countMessages(t, pub); n != 1 {
		t.Fatalf("inbox.message events = %d, want 1", n)
	}
	// Replay: same provider event → still 200, still exactly 1 message.
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("replay = %d", rec.Code)
	}
	if n := countMessages(t, pub); n != 1 {
		t.Errorf("after replay, inbox.message events = %d, want 1", n)
	}
}

func TestMetaWebhookBadSignature(t *testing.T) {
	srv, _, pub := testServer()
	raw := []byte(`{"object":"page","entry":[]}`)
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": "sha256=deadbeef"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("bad signature = %d, want 401", rec.Code)
	}
	if n := countMessages(t, pub); n != 0 {
		t.Errorf("bad-signature webhook published %d events", n)
	}
	// Missing signature header is also 401.
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing signature = %d, want 401", rec.Code)
	}
}

func TestMetaWebhookUnknownAccountDropsSilently(t *testing.T) {
	srv, _, pub := testServer()
	raw := []byte(`{"object":"page","entry":[{"id":"page-unknown","messaging":[
		{"sender":{"id":"user-1"},"message":{"mid":"mid-9","text":"hello"}}
	]}]}`)
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("unknown account = %d, want 200 (no oracle)", rec.Code)
	}
	if n := countMessages(t, pub); n != 0 {
		t.Errorf("unknown account published %d events", n)
	}
}

func TestHubVerification(t *testing.T) {
	srv, _, _ := testServer()
	rec := doReq(t, srv, "GET", "/api/webhooks/inbox/meta?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=ch-123", nil, nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != "ch-123" {
		t.Fatalf("verify = %d %q, want 200 ch-123", rec.Code, rec.Body.String())
	}
	rec = doReq(t, srv, "GET", "/api/webhooks/inbox/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch-123", nil, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token = %d, want 401", rec.Code)
	}
	rec = doReq(t, srv, "GET", "/api/webhooks/inbox/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=wa-1", nil, nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != "wa-1" {
		t.Fatalf("whatsapp verify = %d %q", rec.Code, rec.Body.String())
	}
}

func TestWhatsAppWebhookEndToEnd(t *testing.T) {
	srv, st, pub := testServer()
	raw := []byte(`{"object":"whatsapp_business_account","entry":[{"changes":[{"value":{
		"metadata":{"phone_number_id":"pn-1"},
		"contacts":[{"profile":{"name":"Ana"}}],
		"messages":[{"from":"8801711111111","id":"wamid-1","type":"text","text":{"body":"hi"}}]
	}}]}]}`)
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/whatsapp", raw,
		map[string]string{"X-Hub-Signature-256": metaSig(raw)})
	if rec.Code != http.StatusOK {
		t.Fatalf("whatsapp = %d: %s", rec.Code, rec.Body.String())
	}
	if n := countMessages(t, pub); n != 1 {
		t.Fatalf("inbox.message events = %d, want 1", n)
	}
	conv, err := st.GetConversation(context.Background(), tenant, mustConversationID(t, st))
	if err != nil {
		t.Fatal(err)
	}
	if conv.CustomerName == nil || *conv.CustomerName != "Ana" {
		t.Errorf("customerName = %v, want Ana", conv.CustomerName)
	}
	if conv.CustomerPhone == nil || *conv.CustomerPhone != "+8801711111111" {
		t.Errorf("customerPhone = %v", conv.CustomerPhone)
	}
}

// mustConversationID returns the WhatsApp conversation the webhook
// created (SeedConversation with the same key returns the existing
// row, so this is a lookup, not a new conversation).
func mustConversationID(t *testing.T, st *store.MemoryStore) string {
	t.Helper()
	return st.SeedConversation(tenant, "conn-wa", domain.ChannelWhatsApp, "8801711111111", nil).ID
}

func TestTikTokWebhookEndToEnd(t *testing.T) {
	srv, _, pub := testServer()
	raw := []byte(`{"event":"im_receive_msg","data":{"business_id":"biz-1","conversation_id":"conv-9","message_id":"tt-1","text":{"body":"hello"}}}`)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	mac := hmac.New(sha256.New, []byte("tiktok-secret"))
	mac.Write([]byte(ts + "."))
	mac.Write(raw)
	sig := "t=" + ts + ",s=" + hex.EncodeToString(mac.Sum(nil))
	rec := doReq(t, srv, "POST", "/api/webhooks/inbox/tiktok", raw,
		map[string]string{"TikTok-Signature": sig})
	if rec.Code != http.StatusOK {
		t.Fatalf("tiktok = %d: %s", rec.Code, rec.Body.String())
	}
	if n := countMessages(t, pub); n != 1 {
		t.Fatalf("inbox.message events = %d, want 1", n)
	}
	// Bad signature → 401.
	rec = doReq(t, srv, "POST", "/api/webhooks/inbox/tiktok", raw,
		map[string]string{"TikTok-Signature": "t=" + ts + ",s=deadbeef"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("bad tiktok signature = %d, want 401", rec.Code)
	}
}

func TestVerifyTicketEndpoint(t *testing.T) {
	srv, _, _ := testServer()
	signer, _ := token.NewSigner("test-secret")
	ticket, err := signer.SignSocketTicket(tenant, "admin", "u1", []string{"view_inbox"}, "")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]string{"ticket": ticket})
	rec := doReq(t, srv, "POST", "/internal/inbox/socket-ticket/verify", body,
		map[string]string{"x-platform-service-token": "internal-secret"})
	if rec.Code != http.StatusOK {
		t.Fatalf("verify = %d: %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["valid"] != true || out["tenantId"] != tenant || out["actor"] != "admin" {
		t.Errorf("verify body = %v", out)
	}
	// Wrong service token → 401.
	rec = doReq(t, srv, "POST", "/internal/inbox/socket-ticket/verify", body,
		map[string]string{"x-platform-service-token": "wrong"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong service token = %d, want 401", rec.Code)
	}
	// Invalid ticket → valid:false, still 200.
	body, _ = json.Marshal(map[string]string{"ticket": "garbage"})
	rec = doReq(t, srv, "POST", "/internal/inbox/socket-ticket/verify", body,
		map[string]string{"x-platform-service-token": "internal-secret"})
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["valid"] != false {
		t.Errorf("garbage ticket body = %v, want valid:false", out)
	}

	// F3 parity: valid token from a PUBLIC peer → 401 (token-only
	// was the finding; the Node guards also require a direct
	// private peer).
	goodBody, _ := json.Marshal(map[string]string{"ticket": ticket})
	rec = doReqFrom(t, srv, "POST", "/internal/inbox/socket-ticket/verify", goodBody,
		map[string]string{"x-platform-service-token": "internal-secret"}, "203.0.113.9:1234")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("public peer + valid token = %d, want 401", rec.Code)
	}
	// Valid token via a proxy relay (private peer, forwarded
	// headers — the Caddy-relayed public request shape) → 401.
	for _, hdr := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Forwarded"} {
		rec = doReq(t, srv, "POST", "/internal/inbox/socket-ticket/verify", goodBody,
			map[string]string{"x-platform-service-token": "internal-secret", hdr: "203.0.113.9"})
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("forwarded header %s + valid token = %d, want 401", hdr, rec.Code)
		}
	}
	// Loopback and IPv6 ULA/link-local direct peers pass the peer
	// check (valid token → 200).
	for _, peer := range []string{"127.0.0.1:1234", "[::1]:1234", "[fd00::5]:1234", "[fe80::5]:1234", "172.18.0.5:1234", "192.168.1.5:1234"} {
		rec = doReqFrom(t, srv, "POST", "/internal/inbox/socket-ticket/verify", goodBody,
			map[string]string{"x-platform-service-token": "internal-secret"}, peer)
		if rec.Code != http.StatusOK {
			t.Fatalf("private peer %s = %d, want 200", peer, rec.Code)
		}
	}
	// CGNAT is not private in the Node guard — parity rejects it.
	rec = doReqFrom(t, srv, "POST", "/internal/inbox/socket-ticket/verify", goodBody,
		map[string]string{"x-platform-service-token": "internal-secret"}, "100.64.0.5:1234")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("CGNAT peer = %d, want 401", rec.Code)
	}
}

// Global ingest semaphore: jobs from concurrent POSTs (separate
// runJobs calls) share one bound, however large each batch is.
func TestGlobalIngestSemaphoreBoundsAcrossRequests(t *testing.T) {
	srv, _, _ := testServer()
	srv.SetWebhookConcurrency(12)
	srv.SetGlobalWebhookConcurrency(3)

	var inFlight, maxInFlight atomic.Int32
	job := func(key string) webhookJob {
		return webhookJob{key: key, run: func(context.Context) error {
			cur := inFlight.Add(1)
			for {
				old := maxInFlight.Load()
				if cur <= old || maxInFlight.CompareAndSwap(old, cur) {
					break
				}
			}
			time.Sleep(25 * time.Millisecond)
			inFlight.Add(-1)
			return nil
		}}
	}
	done := make(chan error, 3)
	for r := 0; r < 3; r++ {
		go func(r int) {
			jobs := make([]webhookJob, 6)
			for i := range jobs {
				jobs[i] = job(strconv.Itoa(r) + "-" + strconv.Itoa(i))
			}
			done <- srv.runJobs(context.Background(), jobs)
		}(r)
	}
	for r := 0; r < 3; r++ {
		if err := <-done; err != nil {
			t.Fatalf("runJobs: %v", err)
		}
	}
	if maxInFlight.Load() > 3 {
		t.Fatalf("max in-flight = %d, want <= global bound 3", maxInFlight.Load())
	}
	if maxInFlight.Load() < 2 {
		t.Fatalf("max in-flight = %d, want parallelism up to the bound", maxInFlight.Load())
	}
}
