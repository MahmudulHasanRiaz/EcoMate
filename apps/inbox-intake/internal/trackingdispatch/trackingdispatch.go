// Package trackingdispatch is the dark Go send-executor for server
// tracking events (Meta CAPI / TikTok / GA4 MP / Google Ads).
//
// Verdict behind it (audit slice A): payload building, identity
// resolution, destination eligibility, consent, dedupe and the
// outbox/dispatch-row state machine stay Nest/Postgres — they are
// business logic with exactly-once semantics, not CPU work. The
// genuinely Go-better slice is the network fan-out: thousands of
// tenants produce many small HTTPS sends; Go gives cheap goroutine
// concurrency, one pooled transport with per-host connection caps,
// per-destination batching where the provider API allows it, and
// per-destination rate limiting so one tenant/destination cannot
// head-of-line block the rest.
//
// Batching rules (correctness first):
//   - Meta CAPI: events batch in one `data: []` array per pixel /
//     access token. GroupKey must identify exactly one destination
//     (pixel+token); never batch across destinations.
//   - GA4 MP: up to 25 events per request AND one client_id per
//     request. GroupKey must include measurementId+clientId
//     (GA4GroupKey); batching across users would corrupt identity.
//   - TikTok / Google Ads: current Nest adapters send one event per
//     request; this package keeps that (MaxBatch=1) and only adds
//     bounded concurrency + pooling. No batch API is assumed.
//
// Payloads arrive already built (json.RawMessage) by the Nest
// adapters; this package never hashes PII and never sees raw
// customer data beyond the built provider payload. GroupKey is an
// opaque caller-supplied string and must not contain a raw token
// (hash it) because it may appear in metrics/logs.
//
// Retry classification mirrors the Nest adapters: 429/5xx/network/
// timeout retryable; other 4xx permanent; TikTok HTTP-200 business
// codes permanent except known transient codes (caller passes the
// transient set; empty set = all business codes permanent, matching
// a conservative reading of TRANSIENT_ERROR_CODES).
package trackingdispatch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"sync"
	"time"
)

// Event is one already-built provider payload awaiting send.
type Event struct {
	ID       string          // canonical eventId (dedup/bookkeeping)
	GroupKey string          // one destination (see package doc)
	Payload  json.RawMessage // built provider event object
}

// Result is the per-event outcome, index-aligned with the batch.
type Result struct {
	EventID    string
	OK         bool
	Retryable  bool
	HTTPStatus int
	Raw        string // truncated provider response, sanitized by caller
}

// SendFunc sends one batch for one group and returns one Result per
// event, in order. Implementations own URL/token handling.
type SendFunc func(ctx context.Context, groupKey string, batch []Event) []Result

type BatcherConfig struct {
	MaxBatch int           // flush at this size (Meta default 100, GA4 max 25, TikTok/Google 1)
	MaxWait  time.Duration // flush a partial batch after this long
	// MaxGroups bounds memory: new groups beyond the cap flush
	// immediately as singletons instead of buffering unboundedly.
	MaxGroups int
}

func (c *BatcherConfig) applyDefaults() {
	if c.MaxBatch <= 0 {
		c.MaxBatch = 100
	}
	if c.MaxWait <= 0 {
		c.MaxWait = 2 * time.Second
	}
	if c.MaxGroups <= 0 {
		c.MaxGroups = 4096
	}
}

type group struct {
	events []Event
	timer  *time.Timer
}

// Batcher coalesces events per GroupKey and flushes by size or age.
// Safe for concurrent use. Flush callbacks run on their own
// goroutines; use a Semaphore inside SendFunc to bound parallelism.
type Batcher struct {
	cfg  BatcherConfig
	send SendFunc

	mu     sync.Mutex
	groups map[string]*group
	closed bool
	wg     sync.WaitGroup
}

func NewBatcher(cfg BatcherConfig, send SendFunc) *Batcher {
	cfg.applyDefaults()
	return &Batcher{cfg: cfg, send: send, groups: map[string]*group{}}
}

// Add buffers one event; it flushes synchronously-sized batches and
// arms the age timer for partial ones. Purchase-class events should
// use AddUrgent (immediate flush) when latency beats batching.
func (b *Batcher) Add(ctx context.Context, ev Event) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		b.dispatch(ctx, ev.GroupKey, []Event{ev})
		return
	}
	g, ok := b.groups[ev.GroupKey]
	if !ok {
		if len(b.groups) >= b.cfg.MaxGroups {
			b.mu.Unlock()
			b.dispatch(ctx, ev.GroupKey, []Event{ev})
			return
		}
		g = &group{}
		b.groups[ev.GroupKey] = g
		key := ev.GroupKey
		g.timer = time.AfterFunc(b.cfg.MaxWait, func() { b.flushKey(context.Background(), key) })
	}
	g.events = append(g.events, ev)
	if len(g.events) >= b.cfg.MaxBatch {
		batch := b.takeLocked(ev.GroupKey)
		b.mu.Unlock()
		b.dispatch(ctx, ev.GroupKey, batch)
		return
	}
	b.mu.Unlock()
}

// AddUrgent flushes the event's whole group immediately (including
// any buffered siblings) — the Purchase path.
func (b *Batcher) AddUrgent(ctx context.Context, ev Event) {
	b.mu.Lock()
	g, ok := b.groups[ev.GroupKey]
	if !ok {
		g = &group{}
		b.groups[ev.GroupKey] = g
	}
	g.events = append(g.events, ev)
	batch := b.takeLocked(ev.GroupKey)
	b.mu.Unlock()
	b.dispatch(ctx, ev.GroupKey, batch)
}

// Close flushes every buffered group and rejects further buffering
// (late Adds dispatch immediately). Waits for in-flight sends.
func (b *Batcher) Close(ctx context.Context) {
	b.mu.Lock()
	b.closed = true
	keys := make([]string, 0, len(b.groups))
	for k := range b.groups {
		keys = append(keys, k)
	}
	b.mu.Unlock()
	for _, k := range keys {
		b.flushKey(ctx, k)
	}
	b.wg.Wait()
}

func (b *Batcher) flushKey(ctx context.Context, key string) {
	b.mu.Lock()
	batch := b.takeLocked(key)
	b.mu.Unlock()
	if len(batch) > 0 {
		b.dispatch(ctx, key, batch)
	}
}

// takeLocked removes and returns the group; caller holds b.mu.
func (b *Batcher) takeLocked(key string) []Event {
	g, ok := b.groups[key]
	if !ok {
		return nil
	}
	if g.timer != nil {
		g.timer.Stop()
	}
	delete(b.groups, key)
	return g.events
}

func (b *Batcher) dispatch(ctx context.Context, key string, batch []Event) {
	if len(batch) == 0 {
		return
	}
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		_ = b.send(ctx, key, batch)
	}()
}

// GA4GroupKey enforces the GA4 MP identity rule: one client_id per
// request. Measurement id is not secret; client id is hashed so the
// key is safe for metrics.
func GA4GroupKey(measurementID, clientID string) string {
	sum := sha256.Sum256([]byte(clientID))
	return "ga4:" + measurementID + ":" + hex.EncodeToString(sum[:8])
}

// DestinationGroupKey hashes a destination identity (pixel id +
// token fingerprint supplied by caller) into a log-safe group key.
func DestinationGroupKey(provider, destinationID, tokenFingerprint string) string {
	sum := sha256.Sum256([]byte(destinationID + "|" + tokenFingerprint))
	return provider + ":" + hex.EncodeToString(sum[:12])
}

// Classify mirrors Nest adapter retry policy.
func Classify(httpStatus int) (ok, retryable bool) {
	if httpStatus >= 200 && httpStatus < 300 {
		return true, false
	}
	if httpStatus == 429 || httpStatus >= 500 || httpStatus == 0 {
		return false, true // 0 = network/timeout
	}
	return false, false
}

// ClassifyTikTok adds the HTTP-200 business-code rule.
func ClassifyTikTok(httpStatus, businessCode int, transient map[int]bool) (ok, retryable bool) {
	if httpStatus >= 200 && httpStatus < 300 {
		if businessCode == 0 {
			return true, false
		}
		return false, transient[businessCode]
	}
	return Classify(httpStatus)
}

// Semaphore bounds concurrent sends (per provider or global).
type Semaphore struct{ ch chan struct{} }

func NewSemaphore(n int) *Semaphore {
	if n <= 0 {
		n = 32
	}
	return &Semaphore{ch: make(chan struct{}, n)}
}

func (s *Semaphore) Acquire(ctx context.Context) error {
	select {
	case s.ch <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Semaphore) Release() { <-s.ch }

// PooledTransport is the shared transport for provider sends: many
// destinations, few hosts (graph.facebook.com, business-api.tiktok.com,
// www.google-analytics.com, www.googleadservices.com), so per-host
// idle pooling is the win over Node fetch defaults under fan-out.
func PooledTransport() *http.Transport {
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   3 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          512,
		MaxIdleConnsPerHost:   128,
		MaxConnsPerHost:       256,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   3 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

// Client builds the send client with the Nest adapters' 1500ms
// per-request timeout parity (caller may override per provider).
func Client() *http.Client {
	return &http.Client{Transport: PooledTransport(), Timeout: 1500 * time.Millisecond}
}
