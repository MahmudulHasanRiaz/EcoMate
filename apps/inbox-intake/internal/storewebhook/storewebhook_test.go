package storewebhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const secret = "test-secret"

var raw = []byte(`{"id":123,"status":"processing"}`)

func b64Sig() string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write(raw)
	return base64.StdEncoding.EncodeToString(m.Sum(nil))
}

type fakeResolver struct {
	store Store
	err   error
}

func (f fakeResolver) Resolve(context.Context, Slug, string) (Store, error) { return f.store, f.err }

type fakeSink struct {
	got []Delivery
	dup bool
	err error
}

func (f *fakeSink) Record(_ context.Context, d Delivery) (bool, error) {
	f.got = append(f.got, d)
	return f.dup, f.err
}

func handler(enabled bool, sink *fakeSink) *Handler {
	return NewHandler(Config{Enabled: enabled, Now: func() time.Time { return time.Unix(1_700_000_000, 0) }},
		fakeResolver{store: Store{ID: "store1", TenantID: "t1", Kind: "WOOCOMMERCE", Status: "CONNECTED", Secret: secret}}, sink)
}

func post(h *Handler, slug Slug, hdr map[string]string, body string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	h.Routes(mux)
	req := httptest.NewRequest("POST", "/api/webhooks/stores/"+string(slug)+"/store1", strings.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestWooValidAndDuplicateKey(t *testing.T) {
	sink := &fakeSink{}
	rec := post(handler(true, sink), WooCommerce, map[string]string{
		"X-WC-Webhook-Signature": b64Sig(), "X-WC-Webhook-Delivery-ID": "d1", "X-WC-Webhook-Topic": "order.created",
	}, string(raw))
	if rec.Code != 200 || len(sink.got) != 1 || !sink.got[0].OrderTopic {
		t.Fatalf("code=%d got=%+v", rec.Code, sink.got)
	}
	if sink.got[0].DeliveryKey != DeliveryKey("store1", "d1") {
		t.Fatal("deliveryKey parity")
	}
}

func TestWooProbeQuiet200NoSink(t *testing.T) {
	sink := &fakeSink{}
	rec := post(handler(true, sink), WooCommerce, map[string]string{}, `{}`)
	if rec.Code != 200 || len(sink.got) != 0 {
		t.Fatalf("probe code=%d sink=%d", rec.Code, len(sink.got))
	}
}

func TestBadSignatureGeneric401(t *testing.T) {
	sink := &fakeSink{}
	rec := post(handler(true, sink), WooCommerce, map[string]string{
		"X-WC-Webhook-Signature": "AAAA", "X-WC-Webhook-Topic": "order.created", "X-WC-Webhook-Delivery-ID": "d1",
	}, string(raw))
	if rec.Code != 401 || len(sink.got) != 0 {
		t.Fatalf("code=%d", rec.Code)
	}
}

func TestWooMissingDelivery400Shopify401(t *testing.T) {
	sink := &fakeSink{}
	rec := post(handler(true, sink), WooCommerce, map[string]string{
		"X-WC-Webhook-Signature": b64Sig(), "X-WC-Webhook-Topic": "order.created",
	}, string(raw))
	if rec.Code != 400 {
		t.Fatalf("woo code=%d", rec.Code)
	}
	rec = post(handler(true, sink), Shopify, map[string]string{
		"X-Shopify-Hmac-Sha256": b64Sig(), "X-Shopify-Topic": "orders/create",
	}, string(raw))
	if rec.Code != 401 {
		t.Fatalf("shopify code=%d", rec.Code)
	}
}

func TestCustomReplayWindow(t *testing.T) {
	now := int64(1_700_000_000)
	sign := func(ts int64) string {
		m := hmac.New(sha256.New, []byte(secret))
		if _, err := fmt.Fprintf(m, "d9.%d.", ts); err != nil {
			t.Fatalf("sign prefix: %v", err)
		}
		if _, err := m.Write(raw); err != nil {
			t.Fatalf("sign body: %v", err)
		}
		return hex.EncodeToString(m.Sum(nil))
	}
	sink := &fakeSink{}
	rec := post(handler(true, sink), Custom, map[string]string{
		"X-EcoMate-Signature": sign(now), "X-EcoMate-Delivery-Id": "d9",
		"X-EcoMate-Timestamp": fmt.Sprint(now), "X-EcoMate-Topic": "order.created",
	}, string(raw))
	if rec.Code != 200 {
		t.Fatalf("fresh code=%d", rec.Code)
	}
	stale := now - 3600
	rec = post(handler(true, sink), Custom, map[string]string{
		"X-EcoMate-Signature": sign(stale), "X-EcoMate-Delivery-Id": "d9",
		"X-EcoMate-Timestamp": fmt.Sprint(stale), "X-EcoMate-Topic": "order.created",
	}, string(raw))
	if rec.Code != 401 {
		t.Fatalf("stale code=%d", rec.Code)
	}
}

func TestSinkFailure503Dark404Oversize413(t *testing.T) {
	rec := post(handler(true, &fakeSink{err: errors.New("queue down")}), Shopify, map[string]string{
		"X-Shopify-Hmac-Sha256": b64Sig(), "X-Shopify-Webhook-Id": "w1", "X-Shopify-Topic": "orders/create",
	}, string(raw))
	if rec.Code != 503 {
		t.Fatalf("sink code=%d", rec.Code)
	}
	rec = post(handler(false, &fakeSink{}), Shopify, map[string]string{}, string(raw))
	if rec.Code != 404 {
		t.Fatalf("dark code=%d", rec.Code)
	}
	big := strings.Repeat("x", DefaultMaxBodyBytes+1)
	rec = post(handler(true, &fakeSink{}), Shopify, map[string]string{"X-Shopify-Topic": "orders/create"}, big)
	if rec.Code != 413 {
		t.Fatalf("oversize code=%d", rec.Code)
	}
}

func TestIsOrderTopic(t *testing.T) {
	for topic, want := range map[string]bool{
		"orders/create": true, "order.updated": true, "orders": true,
		"products/update": false, "": false, " Orders/Create ": true,
	} {
		if got := IsOrderTopic(topic); got != want {
			t.Fatalf("%q=%v want %v", topic, got, want)
		}
	}
}
