package provider

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// The production decryptor must satisfy the Node-generated fixture
// (testdata/aes256gcm/token.json): hex(iv16):hex(tag16):hex(ct).
func TestTokenCipherNodeFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "aes256gcm", "token.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		KeyHex    string `json:"keyHex"`
		Stored    string `json:"stored"`
		Plaintext string `json:"plaintext"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	cipher, err := NewTokenCipher(fx.KeyHex)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := cipher.Decrypt(fx.Stored)
	if err != nil {
		t.Fatalf("Decrypt(fixture) = %v", err)
	}
	if plain != fx.Plaintext {
		t.Errorf("Decrypt = %q, want %q", plain, fx.Plaintext)
	}
	// Round-trip in Node's format (16-byte iv/tag hex segments).
	enc, err := cipher.Encrypt("round-trip-token")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(enc, ":")
	if len(parts) != 3 || len(parts[0]) != 32 || len(parts[1]) != 32 {
		t.Errorf("Encrypt format = %q, want hex(iv16):hex(tag16):hex(ct)", enc)
	}
	back, err := cipher.Decrypt(enc)
	if err != nil || back != "round-trip-token" {
		t.Errorf("round trip = %q %v", back, err)
	}
	// Tampered ciphertext and bad keys fail closed.
	if _, err := cipher.Decrypt(fx.Stored[:len(fx.Stored)-2] + "00"); err == nil {
		t.Error("tampered ciphertext decrypted")
	}
	for _, bad := range []string{"", "xyz", strings.Repeat("ab", 16)} {
		if _, err := NewTokenCipher(bad); err == nil {
			t.Errorf("NewTokenCipher(%q) accepted", bad)
		}
	}
}

type recordedCall struct {
	Path    string
	Headers http.Header
	Body    map[string]any
	RawBody string
}

type fakeProvider struct {
	mu    sync.Mutex
	calls []recordedCall
	// respond customizes per-path responses; nil = default success.
	respond func(path string, call int) (int, string)
}

func (f *fakeProvider) handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		f.mu.Lock()
		f.calls = append(f.calls, recordedCall{Path: r.URL.Path, Headers: r.Header.Clone(), Body: body, RawBody: string(raw)})
		n := len(f.calls)
		respond := f.respond
		f.mu.Unlock()
		status, payload := http.StatusOK, ""
		if respond != nil {
			status, payload = respond(r.URL.Path, n)
		}
		if payload == "" {
			switch {
			case strings.Contains(r.URL.Path, "/business/message/media/upload/"):
				payload = `{"code":0,"message":"OK","data":{"media_id":"tt-media-1"}}`
			case strings.Contains(r.URL.Path, "/business/message/send/"):
				payload = `{"code":0,"message":"OK","data":{"message":{"message_id":"tt-msg-1"}}}`
			case strings.Contains(r.URL.Path, "refresh_token"):
				payload = `{"code":0,"message":"OK","data":{"access_token":"tt-new","refresh_token":"tt-ref-new","expires_in":86400}}`
			default:
				// Meta + WhatsApp share the graph host in tests; the
				// payload carries both id shapes.
				payload = `{"message_id":"meta-mid-1","messages":[{"id":"wa-mid-1"}]}`
			}
		}
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(payload))
	}
}

func (f *fakeProvider) snapshot() []recordedCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]recordedCall(nil), f.calls...)
}

func strPtr(s string) *string { return &s }

func testCatalog() *domain.Catalog {
	return &domain.Catalog{Products: []domain.CatalogProduct{
		{ProductID: "p1", Name: "Panjabi", Price: 1250, ImageURL: strPtr("https://cdn.example.com/p1.jpg"), URL: strPtr("/product/panjabi")},
		{ProductID: "p2", Name: "Shirt", Price: 899.5, URL: strPtr("https://shop.example.com/product/shirt")},
	}}
}

func sendAll(t *testing.T, client *Client, channel, body string, att *domain.Attachment, catalog *domain.Catalog) []string {
	t.Helper()
	parts, err := client.Plan(channel, body, att, catalog)
	if err != nil {
		t.Fatalf("Plan(%s): %v", channel, err)
	}
	ids, err := client.Send(context.Background(), SendRequest{
		Channel: channel, AccountID: "acct-1", RecipientID: "user-1", Token: "tok", Parts: parts,
	})
	if err != nil {
		t.Fatalf("Send(%s): %v", channel, err)
	}
	return ids
}

func TestMetaTextMediaCatalogPayloads(t *testing.T) {
	fake := &fakeProvider{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := &Client{GraphBase: srv.URL, PublicBase: "https://shop.example.com"}

	ids := sendAll(t, client, domain.ChannelMessenger, "hello",
		&domain.Attachment{Kind: "image", URL: "/media/a.jpg"}, testCatalog())
	if len(ids) != 3 {
		t.Fatalf("parts sent = %d, want 3 (text+media+catalog or media+text+catalog)", len(ids))
	}
	calls := fake.snapshot()
	// Body + catalog: text first, then media, then template.
	if got := calls[0].Body["message"].(map[string]any)["text"]; got != "hello" {
		t.Errorf("first part text = %v", got)
	}
	if calls[0].Body["messaging_type"] != "RESPONSE" {
		t.Errorf("messaging_type = %v", calls[0].Body["messaging_type"])
	}
	if got := calls[0].Headers.Get("authorization"); got != "Bearer tok" {
		t.Errorf("authorization = %q", got)
	}
	if calls[0].Path != "/v23.0/acct-1/messages" {
		t.Errorf("path = %s", calls[0].Path)
	}
	att := calls[1].Body["message"].(map[string]any)["attachment"].(map[string]any)
	if att["type"] != "image" || att["payload"].(map[string]any)["url"] != "https://shop.example.com/media/a.jpg" {
		t.Errorf("media attachment = %v", att)
	}
	tmpl := calls[2].Body["message"].(map[string]any)["attachment"].(map[string]any)
	payload := tmpl["payload"].(map[string]any)
	if tmpl["type"] != "template" || payload["template_type"] != "generic" {
		t.Errorf("catalog template = %v", tmpl)
	}
	elements := payload["elements"].([]any)
	if len(elements) != 2 {
		t.Fatalf("elements = %d", len(elements))
	}
	first := elements[0].(map[string]any)
	if first["title"] != "Panjabi" || first["image_url"] != "https://cdn.example.com/p1.jpg" {
		t.Errorf("element = %v", first)
	}
	// Relative product URL absolutized via public base for the button.
	buttons := first["buttons"].([]any)
	if buttons[0].(map[string]any)["url"] != "https://shop.example.com/product/panjabi" {
		t.Errorf("button url = %v", buttons[0])
	}
	if !strings.Contains(first["subtitle"].(string), "1,250") {
		t.Errorf("subtitle = %v", first["subtitle"])
	}

	// Voice -> audio attachment; media-only + text order media first.
	fake.calls = nil
	sendAll(t, client, domain.ChannelInstagram, "listen",
		&domain.Attachment{Kind: "voice", URL: "https://cdn.example.com/v.ogg"}, nil)
	calls = fake.snapshot()
	att = calls[0].Body["message"].(map[string]any)["attachment"].(map[string]any)
	if att["type"] != "audio" {
		t.Errorf("voice attachment type = %v, want audio", att["type"])
	}
	if got := calls[1].Body["message"].(map[string]any)["text"]; got != "listen" {
		t.Errorf("caption text part = %v", got)
	}
}

func TestWhatsAppTextMediaCatalogPayloads(t *testing.T) {
	fake := &fakeProvider{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := &Client{GraphBase: srv.URL, PublicBase: "https://shop.example.com"}

	ids := sendAll(t, client, domain.ChannelWhatsApp, "caption here",
		&domain.Attachment{Kind: "video", URL: "https://cdn.example.com/v.mp4"}, testCatalog())
	// video+caption, then 2 product cards.
	if len(ids) != 3 {
		t.Fatalf("parts = %d, want 3", len(ids))
	}
	calls := fake.snapshot()
	if calls[0].Body["type"] != "video" || calls[0].Body["messaging_product"] != "whatsapp" {
		t.Errorf("media payload = %v", calls[0].Body)
	}
	video := calls[0].Body["video"].(map[string]any)
	if video["link"] != "https://cdn.example.com/v.mp4" || video["caption"] != "caption here" {
		t.Errorf("video obj = %v", video)
	}
	// Product 1 has an image -> image card with caption.
	if calls[1].Body["type"] != "image" {
		t.Errorf("product card 1 type = %v", calls[1].Body["type"])
	}
	caption := calls[1].Body["image"].(map[string]any)["caption"].(string)
	if !strings.Contains(caption, "Panjabi") || !strings.Contains(caption, "Price: 1,250") ||
		!strings.Contains(caption, "https://shop.example.com/product/panjabi") {
		t.Errorf("product caption = %q", caption)
	}
	// Product 2 has no image -> text card (never dropped).
	if calls[2].Body["type"] != "text" {
		t.Errorf("product card 2 type = %v", calls[2].Body["type"])
	}
}

func TestTikTokTextImageCatalogPayloads(t *testing.T) {
	fake := &fakeProvider{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := &Client{
		TikTokBase: srv.URL,
		PublicBase: "https://shop.example.com",
		FetchMedia: func(_ context.Context, rawURL string) ([]byte, string, error) {
			return []byte{0xFF, 0xD8, 0xFF, 0x00}, "a.jpg", nil
		},
	}

	ids := sendAll(t, client, domain.ChannelTikTok, "hi",
		&domain.Attachment{Kind: "image", URL: "https://cdn.example.com/a.jpg"}, testCatalog())
	// upload + image + text + catalog text = 4 HTTP calls, 3 parts.
	if len(ids) != 3 {
		t.Fatalf("parts = %d, want 3", len(ids))
	}
	calls := fake.snapshot()
	if len(calls) != 4 {
		t.Fatalf("calls = %d, want 4 (upload+3 sends)", len(calls))
	}
	if !strings.Contains(calls[0].Path, "/business/message/media/upload/") {
		t.Errorf("first call = %s, want media upload", calls[0].Path)
	}
	if !strings.Contains(calls[0].RawBody, "business_id") || !strings.Contains(calls[0].RawBody, "IMAGE") {
		t.Errorf("upload body missing fields: %q", calls[0].RawBody[:min(200, len(calls[0].RawBody))])
	}
	img := calls[1].Body
	if img["message_type"] != "IMAGE" || img["image"].(map[string]any)["media_id"] != "tt-media-1" {
		t.Errorf("image payload = %v", img)
	}
	if img["recipient"] != "user-1" || img["recipient_type"] != "CONVERSATION" {
		t.Errorf("recipient fields = %v", img)
	}
	if calls[1].Headers.Get("Access-Token") != "tok" {
		t.Errorf("Access-Token header = %q", calls[1].Headers.Get("Access-Token"))
	}
	if calls[2].Body["message_type"] != "TEXT" || calls[2].Body["text"].(map[string]any)["body"] != "hi" {
		t.Errorf("text payload = %v", calls[2].Body)
	}
	catalogText := calls[3].Body["text"].(map[string]any)["body"].(string)
	if !strings.Contains(catalogText, "Panjabi") || !strings.Contains(catalogText, "Shirt") {
		t.Errorf("catalog text = %q", catalogText)
	}

	// Video on TikTok: best equivalent text with link, never dropped.
	fake.calls = nil
	sendAll(t, client, domain.ChannelTikTok, "watch",
		&domain.Attachment{Kind: "video", URL: "https://cdn.example.com/v.mp4"}, nil)
	calls = fake.snapshot()
	if len(calls) != 1 {
		t.Fatalf("video calls = %d, want 1 text", len(calls))
	}
	body := calls[0].Body["text"].(map[string]any)["body"].(string)
	if !strings.Contains(body, "watch") || !strings.Contains(body, "Video: https://cdn.example.com/v.mp4") {
		t.Errorf("video fallback body = %q", body)
	}
}

func TestProviderErrorClassification(t *testing.T) {
	cases := []struct {
		name      string
		status    int
		payload   string
		retryable bool
	}{
		{"meta 400 window", 400, `{"error":{"message":"(#10) outside window"}}`, false},
		{"meta 429", 429, `{"error":{"message":"rate limited"}}`, true},
		{"meta 500", 500, `{"error":{"message":"boom"}}`, true},
	}
	for _, tc := range cases {
		fake := &fakeProvider{respond: func(string, int) (int, string) { return tc.status, tc.payload }}
		srv := httptest.NewServer(fake.handler())
		client := &Client{GraphBase: srv.URL}
		parts, _ := client.Plan(domain.ChannelMessenger, "hi", nil, nil)
		_, err := client.Send(context.Background(), SendRequest{
			Channel: domain.ChannelMessenger, AccountID: "a", RecipientID: "u", Token: "t", Parts: parts,
		})
		srv.Close()
		var perr *Error
		if err == nil || !errors.As(err, &perr) {
			t.Fatalf("%s: err = %v", tc.name, err)
		}
		if perr.Retryable != tc.retryable {
			t.Errorf("%s: retryable = %v, want %v (%s)", tc.name, perr.Retryable, tc.retryable, perr.Message)
		}
	}

	// TikTok HTTP 200 with code != 0 is a real error (Node missed it).
	fake := &fakeProvider{respond: func(string, int) (int, string) {
		return 200, `{"code":40001,"message":"invalid params"}`
	}}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := &Client{TikTokBase: srv.URL}
	parts, _ := client.Plan(domain.ChannelTikTok, "hi", nil, nil)
	_, err := client.Send(context.Background(), SendRequest{
		Channel: domain.ChannelTikTok, AccountID: "a", RecipientID: "u", Token: "t", Parts: parts,
	})
	var perr *Error
	if err == nil || !errors.As(err, &perr) || perr.Retryable || perr.Message != "invalid params" {
		t.Errorf("tiktok code error = %v", err)
	}
}

func TestPlanSplitsLongTextAndRejectsBadMedia(t *testing.T) {
	client := &Client{}
	long := strings.Repeat("word ", 600) // 3000 chars > Messenger 2000
	parts, err := client.Plan(domain.ChannelMessenger, long, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) < 2 {
		t.Fatalf("long text parts = %d, want split", len(parts))
	}
	for _, p := range parts {
		if len([]rune(p.Text)) > 2000 {
			t.Errorf("part too long: %d runes", len([]rune(p.Text)))
		}
	}
	// Relative attachment with no public base: clear failure, no drop.
	if _, err := client.Plan(domain.ChannelWhatsApp, "", &domain.Attachment{Kind: "image", URL: "/media/x.jpg"}, nil); err == nil {
		t.Error("relative media without public base planned ok")
	}
	// Non-https media: clear failure.
	if _, err := client.Plan(domain.ChannelMessenger, "", &domain.Attachment{Kind: "image", URL: "http://cdn.example.com/x.jpg"}, nil); err == nil {
		t.Error("http media planned ok")
	}
	// Empty message: clear failure.
	if _, err := client.Plan(domain.ChannelMessenger, "  ", nil, nil); err == nil {
		t.Error("empty message planned ok")
	}
}
