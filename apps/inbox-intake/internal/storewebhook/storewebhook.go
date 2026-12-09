// Package storewebhook is the dark Go front door for WooCommerce /
// Shopify / custom-bridge store webhooks (audit slice A, 2026-12-10).
//
// It mirrors the Nest intake semantics exactly (sources of truth:
// apps/backend/src/stores/webhooks/store-webhook.service.ts,
// stores/providers/{woocommerce,shopify,custom-bridge}.provider.ts
// verifyWebhook, stores/providers/webhook-crypto.ts):
//
//   - WooCommerce: base64 HMAC-SHA256(secret, rawBody) in
//     X-WC-Webhook-Signature; delivery X-WC-Webhook-Delivery-ID;
//     topic X-WC-Webhook-Topic. A request with none of
//     topic/event/source headers is scanner noise -> quiet 200
//     before any resolver/DB work (J-07).
//   - Shopify: base64 HMAC-SHA256(effectiveSecret, rawBody) in
//     X-Shopify-Hmac-Sha256 (effective secret = webhookSecret ??
//     clientSecret, resolved by the Resolver, never here);
//     delivery X-Shopify-Webhook-Id (missing -> invalid, as Nest);
//     topic X-Shopify-Topic.
//   - Custom: hex HMAC-SHA256(secret, deliveryId+"."+timestamp+"."+raw)
//     in X-EcoMate-Signature; 5-minute replay window mandatory.
//   - Optional timestamp headers (x-wc-webhook-timestamp /
//     x-shopify-timestamp / x-ecomate-timestamp) enforce the same
//     5-minute window when present (Nest service layer).
//   - Unknown / NATIVE / DISCONNECTED store, bad signature, stale
//     timestamp -> identical generic 401 (no oracle).
//   - Verified Woo delivery without a delivery id -> 400 (J-06);
//     Shopify/custom missing id already fails verification -> 401.
//   - Body cap 256KiB default (STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT)
//     -> 413. Sink failure -> 503, never a false 200 (J-03).
//   - deliveryKey = hex sha256(storeId + ":" + deliveryId)
//     (buildStoreDeliveryKey parity).
//
// What Go does NOT own: tenant resolution policy, secret storage /
// decryption, entitlement + sync-scope + Woo status gates, failure
// rows, heal. Those stay Nest/Postgres. The Sink contract is the
// seam: Record must atomically dedupe-insert the delivery row and
// enqueue (or write the outbox row the Nest relay enqueues from) in
// one Postgres transaction, applying the Nest gates inside that
// transaction or in the ingest processor (which already re-checks).
// Until a Sink with that contract exists, this handler stays dark:
// Config.Enabled=false answers 404 and nothing is mounted.
package storewebhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Slug string

const (
	WooCommerce Slug = "woocommerce"
	Shopify     Slug = "shopify"
	Custom      Slug = "custom"
)

const (
	DefaultMaxBodyBytes = 256 * 1024
	ReplayWindow        = 5 * time.Minute
)

// Store is the resolver's answer: identity + effective webhook secret.
// Secret must never be logged.
type Store struct {
	ID       string
	TenantID string
	Kind     string // "NATIVE" is rejected, as in Nest
	Status   string // "DISCONNECTED" is rejected, as in Nest
	Secret   string // effective secret (Shopify fallback already applied)
}

// Resolver maps (slug, storeKey) to a store. Implementations cache
// (Redis extstore binding + secret cache with rotation TTL); a cache
// miss on platform outage must fail closed (return error -> 401).
type Resolver interface {
	Resolve(ctx context.Context, slug Slug, storeKey string) (Store, error)
}

// Delivery is one verified webhook handed to the sink.
type Delivery struct {
	Slug        Slug
	StoreID     string
	TenantID    string
	DeliveryID  string
	DeliveryKey string
	Topic       string
	OrderTopic  bool // only order topics enter order ingestion
	RawBody     []byte
}

// Sink records a verified delivery. Contract: dedupe-insert +
// enqueue/outbox atomically; return duplicate=true (and do not
// re-enqueue) when DeliveryKey already exists; return an error for
// any failure so the handler answers 503 and the provider retries.
type Sink interface {
	Record(ctx context.Context, d Delivery) (duplicate bool, err error)
}

type Config struct {
	Enabled      bool // dark by default; coordinator flips per canary
	MaxBodyBytes int64
	Now          func() time.Time
}

type Handler struct {
	cfg      Config
	resolver Resolver
	sink     Sink
}

func NewHandler(cfg Config, r Resolver, s Sink) *Handler {
	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = DefaultMaxBodyBytes
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Handler{cfg: cfg, resolver: r, sink: s}
}

// Routes returns the three provider routes. Mount only when enabled;
// rollback = unmount / Enabled=false, Nest routes take traffic again
// (same URLs, same semantics, deliveryKey dedupe is shared).
func (h *Handler) Routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/webhooks/stores/woocommerce/{storeKey}", h.serve(WooCommerce))
	mux.HandleFunc("POST /api/webhooks/stores/shopify/{storeKey}", h.serve(Shopify))
	mux.HandleFunc("POST /api/webhooks/stores/custom/{storeKey}", h.serve(Custom))
}

func (h *Handler) serve(slug Slug) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !h.cfg.Enabled {
			http.NotFound(w, r)
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, h.cfg.MaxBodyBytes))
		if err != nil {
			var tooBig *http.MaxBytesError
			if errors.As(err, &tooBig) {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"message": "Payload too large"})
				return
			}
			unauthorized(w)
			return
		}
		// J-07 Woo-header gate: quiet 200 before resolver/DB.
		if slug == WooCommerce && !hasWooHeaders(r.Header) {
			writeJSON(w, http.StatusOK, map[string]any{"received": true, "duplicate": false})
			return
		}
		store, err := h.resolver.Resolve(r.Context(), slug, r.PathValue("storeKey"))
		if err != nil || store.ID == "" || store.Kind == "NATIVE" || store.Status == "DISCONNECTED" {
			unauthorized(w)
			return
		}
		v := Verify(slug, store.Secret, r.Header, raw, h.cfg.Now())
		if !v.Valid {
			unauthorized(w)
			return
		}
		if v.DeliveryID == "" {
			// Only Woo can reach here (Shopify/custom fail Verify).
			writeJSON(w, http.StatusBadRequest, map[string]any{"message": "Missing delivery id"})
			return
		}
		dup, err := h.sink.Record(r.Context(), Delivery{
			Slug: slug, StoreID: store.ID, TenantID: store.TenantID,
			DeliveryID: v.DeliveryID, DeliveryKey: DeliveryKey(store.ID, v.DeliveryID),
			Topic: v.Topic, OrderTopic: IsOrderTopic(v.Topic), RawBody: raw,
		})
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"message": "Webhook ingest temporarily unavailable"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"received": true, "duplicate": dup})
	}
}

type Verification struct {
	Valid      bool
	Reason     string // internal only; never echoed to the caller
	DeliveryID string
	Topic      string
}

// Verify is pure HMAC verification, byte-parity with the Nest
// providers. secret is the effective secret (see Store.Secret).
func Verify(slug Slug, secret string, hdr http.Header, raw []byte, now time.Time) Verification {
	if secret == "" {
		return Verification{Reason: "no-secret-configured"}
	}
	switch slug {
	case WooCommerce:
		sig := hdr.Get("X-WC-Webhook-Signature")
		if sig == "" {
			return Verification{Reason: "missing-signature"}
		}
		if !safeEqual(sig, hmacBase64(secret, raw)) {
			return Verification{Reason: "bad-signature"}
		}
		if !optionalTimestampsFresh(hdr, now, "X-WC-Webhook-Timestamp", "X-EcoMate-Timestamp") {
			return Verification{Reason: "stale-timestamp"}
		}
		return Verification{Valid: true, DeliveryID: hdr.Get("X-WC-Webhook-Delivery-ID"), Topic: hdr.Get("X-WC-Webhook-Topic")}
	case Shopify:
		sig := hdr.Get("X-Shopify-Hmac-Sha256")
		if sig == "" {
			return Verification{Reason: "missing-signature"}
		}
		if !safeEqual(sig, hmacBase64(secret, raw)) {
			return Verification{Reason: "bad-signature"}
		}
		deliveryID := hdr.Get("X-Shopify-Webhook-Id")
		if deliveryID == "" {
			return Verification{Reason: "missing-delivery-id"}
		}
		if !optionalTimestampsFresh(hdr, now, "X-Shopify-Timestamp", "X-EcoMate-Timestamp") {
			return Verification{Reason: "stale-timestamp"}
		}
		return Verification{Valid: true, DeliveryID: deliveryID, Topic: hdr.Get("X-Shopify-Topic")}
	case Custom:
		sig := hdr.Get("X-EcoMate-Signature")
		deliveryID := hdr.Get("X-EcoMate-Delivery-Id")
		ts := hdr.Get("X-EcoMate-Timestamp")
		if sig == "" {
			return Verification{Reason: "missing-signature"}
		}
		if deliveryID == "" {
			return Verification{Reason: "missing-delivery-id"}
		}
		if !timestampFresh(ts, now) {
			return Verification{Reason: "stale-timestamp"}
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(deliveryID + "." + ts + "."))
		mac.Write(raw)
		if !safeEqual(sig, hex.EncodeToString(mac.Sum(nil))) {
			return Verification{Reason: "bad-signature"}
		}
		return Verification{Valid: true, DeliveryID: deliveryID, Topic: hdr.Get("X-EcoMate-Topic")}
	}
	return Verification{Reason: "unknown-provider"}
}

func IsOrderTopic(topic string) bool {
	t := strings.ToLower(strings.TrimSpace(topic))
	return t == "orders" || strings.HasPrefix(t, "orders/") || strings.HasPrefix(t, "order.")
}

func DeliveryKey(storeID, deliveryID string) string {
	sum := sha256.Sum256([]byte(storeID + ":" + deliveryID))
	return hex.EncodeToString(sum[:])
}

func hasWooHeaders(h http.Header) bool {
	return h.Get("X-WC-Webhook-Topic") != "" || h.Get("X-WC-Webhook-Event") != "" || h.Get("X-WC-Webhook-Source") != ""
}

func hmacBase64(secret string, raw []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(raw)
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func safeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// timestampFresh mirrors isTimestampFresh: epoch seconds, ±5m.
func timestampFresh(ts string, now time.Time) bool {
	if ts == "" {
		return false
	}
	sec, err := strconv.ParseFloat(ts, 64)
	if err != nil {
		return false
	}
	diff := now.Sub(time.UnixMilli(int64(sec * 1000)))
	if diff < 0 {
		diff = -diff
	}
	return diff <= ReplayWindow
}

func optionalTimestampsFresh(h http.Header, now time.Time, names ...string) bool {
	for _, n := range names {
		if v := h.Get(n); v != "" && !timestampFresh(v, now) {
			return false
		}
	}
	return true
}

func unauthorized(w http.ResponseWriter) {
	writeJSON(w, http.StatusUnauthorized, map[string]any{"message": "Unauthorized"})
}

func writeJSON(w http.ResponseWriter, status int, body map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
