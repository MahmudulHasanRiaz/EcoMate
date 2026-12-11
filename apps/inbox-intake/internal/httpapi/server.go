// Package httpapi is the HTTP surface of inbox-intake.
//
// Routes (paths match the Node backend so a future traffic cutover
// needs no client change):
//
//	GET  /health, /api/health          — liveness (process up)
//	GET  /readyz, /api/readyz          — readiness (DB + Redis checks)
//	GET  /api/webhooks/inbox/meta, /api/webhooks/inbox/whatsapp
//	     — Meta verification handshake (hub.mode/subscribe echo)
//	POST /api/webhooks/inbox/meta      — Messenger + Instagram events
//	POST /api/webhooks/inbox/whatsapp  — WhatsApp events
//	POST /api/webhooks/inbox/tiktok    — TikTok events
//	POST /api/webhooks/courier/{steadfast,pathao,redx,carrybee}
//	     — courier intake, ONLY when COURIER_WEBHOOK_GO_ENABLED
//	       (dark by default; see courier.go / COURIER.md)
//	POST /internal/inbox/socket-ticket/verify
//	     — ticket verification for the Node gateway during
//	       migration (returns ticket claims); service token AND
//	       direct private peer with no forwarded headers (Node
//	       internal-guard parity)
//	GET/POST /api/socket.io/           — realtime gateway (see realtime
//	     package); polling transport is NOT served here in scope 1.
//
// Webhook semantics: signature is verified over the raw body BEFORE
// any JSON parsing (body cap 3MiB — Boss decision, Meta's WhatsApp
// payload limit); bad signature → 401 generic; unknown binding →
// 200 {received:true} with the event dropped (no oracle); a verified
// event is ingested transactionally and answered 200
// {received:true} (duplicates included). ANY ingest/binding failure
// → 5xx so the provider retries — a verified webhook is never acked
// after a failed ingest (no silent message loss; Node acks 200).
// Bindings resolve once per (channel, accountId) per POST (and are
// cached cross-request in the platform client, 60s/2s TTL), and
// events process with bounded concurrency — per POST AND globally
// across all in-flight POSTs (global ingest semaphore) — serial
// within one conversation. Rate limiting is the Redis Lua token bucket at
// Node store_webhook parity (200 burst / 600-per-min refill; see
// internal/ratelimit), consulted ONLY after signature verification
// fails: verified webhooks never consume a token and are never
// 429'd (Boss-approved fix), unverified/probe traffic is bucketed
// per client IP. A platform-api outage while fetching channel
// secrets answers 5xx (provider retries), never a silent drop.
package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/correlation"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ratelimit"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"

	"github.com/google/uuid"
)

// DefaultMaxWebhookBodyBytes is the Boss-decided 3MiB webhook cap.
const DefaultMaxWebhookBodyBytes = 3 << 20

// DefaultWebhookConcurrency bounds in-flight ingest jobs per POST.
const DefaultWebhookConcurrency = 12

// DefaultGlobalWebhookConcurrency bounds in-flight ingest jobs
// across ALL concurrent webhook POSTs (launch gaps slice B): the
// per-POST bound alone let N simultaneous provider deliveries run
// N*12 ingest jobs against a 16-conn pgxpool. 32 keeps DB work
// bounded while leaving headroom over one full batch.
const DefaultGlobalWebhookConcurrency = 32

// Server is the HTTP API server.
type Server struct {
	ingest        *ingest.Service
	signer        *token.Signer
	serviceSecret string
	maxBody       int64
	concurrency   int
	// ingestSem is the global ingest semaphore: one slot per
	// in-flight ingest job across every POST (runJobs + TikTok).
	ingestSem chan struct{}
	realtime  http.Handler // nil when the realtime gateway is disabled
	log       *slog.Logger
	limiter   ratelimit.Limiter
	// trustedProxies is how many appending proxies sit in front of
	// this service (1 = Caddy only; 2 = Cloudflare + Caddy). See
	// clientIP for the X-Forwarded-For trust model.
	trustedProxies int
	// readiness checks beyond the store ping (main wires Redis).
	readiness []ReadinessCheck
	// courier is the Go courier webhook intake; nil = dark (no
	// courier routes registered, Caddy keeps tenant-api).
	courier *CourierIntake
}

// ReadinessCheck is one named dependency probe for /readyz.
type ReadinessCheck struct {
	Name  string
	Check func(ctx context.Context) error
}

// New builds a Server. serviceSecret guards /internal/* routes; empty
// means those routes are disabled (fail closed).
func New(svc *ingest.Service, signer *token.Signer, serviceSecret string, maxBody int64, realtime http.Handler, log *slog.Logger) *Server {
	if log == nil {
		log = slog.Default()
	}
	if maxBody <= 0 {
		maxBody = DefaultMaxWebhookBodyBytes
	}
	return &Server{
		ingest: svc, signer: signer, serviceSecret: serviceSecret,
		maxBody: maxBody, concurrency: DefaultWebhookConcurrency,
		ingestSem: make(chan struct{}, DefaultGlobalWebhookConcurrency),
		realtime:  realtime, log: log,
		// Default: in-memory bucket at Node policy numbers. Main
		// replaces it with the Redis bucket when Redis is configured.
		limiter:        ratelimit.NewMemoryLimiter(ratelimit.DefaultPolicy()),
		trustedProxies: 1,
	}
}

// SetWebhookConcurrency bounds in-flight ingest jobs per POST
// (clamped to 1..64; main wires INBOX_WEBHOOK_CONCURRENCY).
func (s *Server) SetWebhookConcurrency(n int) {
	if n < 1 {
		n = 1
	}
	if n > 64 {
		n = 64
	}
	s.concurrency = n
}

// SetGlobalWebhookConcurrency bounds in-flight ingest jobs across
// all POSTs (clamped to 1..256; main wires
// INBOX_WEBHOOK_GLOBAL_CONCURRENCY). Call before serving.
func (s *Server) SetGlobalWebhookConcurrency(n int) {
	if n < 1 {
		n = 1
	}
	if n > 256 {
		n = 256
	}
	s.ingestSem = make(chan struct{}, n)
}

// acquireIngest takes one global ingest slot, or fails when ctx
// dies while waiting (the handler then answers 5xx and the
// provider retries — a verified webhook is never acked unstored).
func (s *Server) acquireIngest(ctx context.Context) (func(), error) {
	if s.ingestSem == nil {
		return func() {}, nil
	}
	select {
	case s.ingestSem <- struct{}{}:
		return func() { <-s.ingestSem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// SetLimiter installs the webhook rate limiter (main wires the Redis
// token bucket; the default is the in-memory bucket).
func (s *Server) SetLimiter(l ratelimit.Limiter) {
	if l != nil {
		s.limiter = l
	}
}

// SetTrustedProxyCount sets how many X-Forwarded-For-appending
// proxies front this service (main wires INBOX_TRUSTED_PROXY_COUNT;
// default 1 = Caddy only, 0 = never trust XFF).
func (s *Server) SetTrustedProxyCount(n int) {
	if n < 0 {
		n = 0
	}
	s.trustedProxies = n
}

// SetReadiness installs extra readiness checks (Redis ping). The
// store ping is always checked.
func (s *Server) SetReadiness(checks ...ReadinessCheck) {
	s.readiness = checks
}

// appsOr5xx fetches channel-app secrets. A platform-api outage is a
// 5xx (provider retries the delivery), never a bad-signature drop.
func (s *Server) appsOr5xx(w http.ResponseWriter, r *http.Request, provider string) (platform.ChannelApps, bool) {
	apps, err := s.ingest.Apps(r.Context())
	if err != nil {
		s.log.Error("channel-app config unavailable; answering 5xx for provider retry",
			"provider", provider, "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"received": false})
		return platform.ChannelApps{}, false
	}
	return apps, true
}

// consumeUnverified takes one token from limiter for this client
// IP and stamps the Node-parity rate-limit headers. It returns the
// decision; allowed=false means the caller answers 429 (see
// writeRateLimited). A limiter error fails closed (503) for this
// unverified traffic only — never unlimited, never a verified loss.
func (s *Server) consumeUnverified(w http.ResponseWriter, r *http.Request, limiter ratelimit.Limiter) (ratelimit.Decision, bool) {
	decision, err := limiter.Consume(r.Context(), s.clientIP(r))
	if err != nil {
		s.log.Error("rate limiter failed for unverified webhook; failing closed", "error", err)
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return ratelimit.Decision{}, false
	}
	policy := limiter.Policy()
	w.Header().Set("X-RateLimit-Limit", strconv.Itoa(policy.RefillPerMinute))
	w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(decision.Remaining))
	w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(time.Now().UnixMilli()+decision.ResetMs, 10))
	w.Header().Set("X-RateLimit-Policy", policy.PolicyName())
	w.Header().Set("X-RateLimit-Tier", policy.PolicyTier())
	return decision, true
}

// writeRateLimited answers Node's 429 shape for a drained bucket.
func (s *Server) writeRateLimited(w http.ResponseWriter, limiter ratelimit.Limiter, decision ratelimit.Decision) {
	w.Header().Set("Retry-After", strconv.FormatInt(int64(math.Ceil(float64(decision.ResetMs)/1000)), 10))
	writeJSON(w, http.StatusTooManyRequests, map[string]any{
		"statusCode":   http.StatusTooManyRequests,
		"message":      "Too many requests. Please try again later.",
		"retryAfterMs": decision.ResetMs,
		"policy":       limiter.Policy().PolicyName(),
	})
}

// rejectUnverified answers a signature-verification failure: the
// request first consumes one token from the store_webhook bucket
// (per client IP); an empty bucket gets Node's 429 shape, otherwise
// the generic 401. Verified traffic never reaches here, so it is
// never volume-limited.
func (s *Server) rejectUnverified(w http.ResponseWriter, r *http.Request, message string) {
	decision, ok := s.consumeUnverified(w, r, s.limiter)
	if !ok {
		return
	}
	if !decision.Allowed {
		s.writeRateLimited(w, s.limiter, decision)
		return
	}
	http.Error(w, message, http.StatusUnauthorized)
}

// SetCourierIntake installs the Go courier webhook intake (main
// wires it only when COURIER_WEBHOOK_GO_ENABLED=true; nil keeps the
// courier routes absent — dark by default).
func (s *Server) SetCourierIntake(c *CourierIntake) {
	s.courier = c
}

// Handler returns the mux with all routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.health)
	mux.HandleFunc("GET /api/health", s.health)
	mux.HandleFunc("GET /readyz", s.ready)
	mux.HandleFunc("GET /api/readyz", s.ready)
	mux.HandleFunc("GET /api/webhooks/inbox/meta", s.verifyHub)
	mux.HandleFunc("GET /api/webhooks/inbox/whatsapp", s.verifyHub)
	mux.HandleFunc("POST /api/webhooks/inbox/meta", s.metaEvents)
	mux.HandleFunc("POST /api/webhooks/inbox/whatsapp", s.whatsappEvents)
	mux.HandleFunc("POST /api/webhooks/inbox/tiktok", s.tiktokEvents)
	mux.HandleFunc("POST /internal/inbox/socket-ticket/verify", s.verifyTicket)
	if s.courier != nil {
		for _, name := range courier.All {
			mux.HandleFunc("POST /api/webhooks/courier/"+string(name), s.courierWebhook(name))
		}
	}
	if s.realtime != nil {
		mux.Handle("/api/socket.io/", s.realtime)
	}
	return correlationMiddleware(mux)
}

// correlationMiddleware adopts a valid inbound x-correlation-id (then
// x-request-id), else mints a UUID; echoes it on the response and
// carries it in the request context for outbound platform fetches and
// the courier forward (launch-gap audit 2026-12-10).
func correlationMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get(correlation.Header)
		if !correlation.Valid(id) {
			id = r.Header.Get("X-Request-Id")
		}
		if !correlation.Valid(id) {
			id = uuid.NewString()
		}
		w.Header().Set(correlation.Header, id)
		next.ServeHTTP(w, r.WithContext(correlation.WithID(r.Context(), id)))
	})
}

// health is liveness only: the process is up and serving. It must
// not flap on dependency outages (Docker/Portainer restart loops).
func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok", "service": "go-api", "version": "1",
	})
}

// ready is readiness: DB + Redis (when configured) must answer, or
// the replica should not receive traffic. Per-check status, no
// connection details or secrets.
func (s *Server) ready(w http.ResponseWriter, r *http.Request) {
	checks := map[string]string{}
	ok := true
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if err := s.ingest.PingStore(ctx); err != nil {
		checks["database"] = "error"
		ok = false
	} else {
		checks["database"] = "ok"
	}
	for _, c := range s.readiness {
		if err := c.Check(ctx); err != nil {
			checks[c.Name] = "error"
			ok = false
		} else {
			checks[c.Name] = "ok"
		}
	}
	status := http.StatusOK
	state := "ready"
	if !ok {
		status = http.StatusServiceUnavailable
		state = "not_ready"
	}
	writeJSON(w, status, map[string]any{
		"status": state, "service": "go-api", "checks": checks,
	})
}

// verifyHub handles the Meta verification handshake for both Meta and
// WhatsApp verification URLs.
func (s *Server) verifyHub(w http.ResponseWriter, r *http.Request) {
	apps, ok := s.appsOr5xx(w, r, "hub")
	if !ok {
		return
	}
	verifyToken := ""
	if apps.Meta.VerifyToken != nil {
		verifyToken = *apps.Meta.VerifyToken
	}
	q := map[string]string{}
	for k, vs := range r.URL.Query() {
		if len(vs) > 0 {
			q[k] = vs[0]
		}
	}
	challenge, ok := ingest.VerifyHubChallenge(q, verifyToken)
	if !ok {
		// Failed handshakes are unverified traffic: bucketed like
		// failed signatures. A valid handshake bypasses the bucket.
		s.rejectUnverified(w, r, "Webhook verification failed")
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(challenge))
}

// bindingCache dedupes binding resolution within one POST: each
// (channel, accountId) resolves at most once, however many events
// the batch carries. Cross-request caching lives in the platform
// client (60s positive / 2s negative TTL), so a binding change
// takes effect within one TTL.
type bindingCache struct {
	svc   *ingest.Service
	cache map[string]bindingEntry
}

type bindingEntry struct {
	tenantID     string
	connectionID string
	found        bool
}

func newBindingCache(svc *ingest.Service) *bindingCache {
	return &bindingCache{svc: svc, cache: map[string]bindingEntry{}}
}

// resolve returns (entry, nil); entry.found=false means unbound
// (drop silently). A non-nil error means resolution itself failed —
// the handler must answer 5xx, never drop.
func (b *bindingCache) resolve(ctx context.Context, channel, accountID string) (bindingEntry, error) {
	key := channel + "|" + accountID
	if entry, ok := b.cache[key]; ok {
		return entry, nil
	}
	binding, err := b.svc.ResolveBinding(ctx, channel, accountID)
	if err != nil {
		return bindingEntry{}, err
	}
	entry := bindingEntry{}
	if binding != nil {
		entry = bindingEntry{tenantID: binding.TenantID, connectionID: binding.ConnectionID, found: true}
	}
	b.cache[key] = entry
	return entry, nil
}

// webhookJob is one unit of ingest work. Jobs sharing a key run
// serially in batch order (one conversation's messages keep their
// order, so unread/preview end state matches Node's serial loop);
// different keys run concurrently up to the server bound.
type webhookJob struct {
	key string
	run func(ctx context.Context) error
}

func (s *Server) runJobs(ctx context.Context, jobs []webhookJob) error {
	if len(jobs) == 0 {
		return nil
	}
	var groupKeys []string
	groups := map[string][]webhookJob{}
	for _, job := range jobs {
		if _, ok := groups[job.key]; !ok {
			groupKeys = append(groupKeys, job.key)
		}
		groups[job.key] = append(groups[job.key], job)
	}
	// Bounded worker pool over groups: a goroutine per group would
	// let one 3MiB batch spawn unbounded goroutines parked on a
	// semaphore (and parked forever if ctx dies while they wait).
	workers := min(s.concurrency, len(groupKeys))
	groupCh := make(chan []webhookJob)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var errs []error
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for group := range groupCh {
				for _, job := range group {
					release, err := s.acquireIngest(ctx)
					if err == nil {
						err = job.run(ctx)
						release()
					}
					if err != nil {
						mu.Lock()
						errs = append(errs, err)
						mu.Unlock()
						// Keep going: other events in the batch can
						// still land; the 5xx retry dedupes them.
					}
				}
			}
		}()
	}
	for _, key := range groupKeys {
		groupCh <- groups[key]
	}
	close(groupCh)
	wg.Wait()
	return errors.Join(errs...)
}

// finishWebhook answers a webhook POST: 200 only when every verified
// event was stored or deduped; 5xx on any failure so the provider
// retries the batch (already-stored events dedupe on retry).
func (s *Server) finishWebhook(w http.ResponseWriter, provider string, err error) {
	if err != nil {
		s.log.Error("webhook ingest failed; answering 5xx for provider retry",
			"provider", provider, "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]any{"received": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"received": true})
}

// metaEvents handles Messenger + Instagram webhooks.
func (s *Server) metaEvents(w http.ResponseWriter, r *http.Request) {
	raw, ok := s.readBody(w, r)
	if !ok {
		return
	}
	apps, ok := s.appsOr5xx(w, r, "meta")
	if !ok {
		return
	}
	secret := ""
	if apps.Meta.AppSecret != nil {
		secret = *apps.Meta.AppSecret
	}
	// Signature over the raw body BEFORE parsing (Boss decision).
	if !ingest.VerifyMetaSignature(raw, secret, r.Header.Get("X-Hub-Signature-256")) {
		s.rejectUnverified(w, r, "Invalid webhook signature")
		return
	}
	events, err := ingest.ParseMetaPayload(raw)
	if err != nil {
		s.log.Warn("meta webhook payload parse failed after signature verify", "error", err)
		http.Error(w, "invalid payload", http.StatusBadRequest)
		return
	}
	ctx := r.Context()
	bindings := newBindingCache(s.ingest)
	var jobs []webhookJob
	for _, ev := range events {
		binding, err := bindings.resolve(ctx, ev.Channel, ev.AccountID)
		if err != nil {
			s.finishWebhook(w, "meta", err)
			return
		}
		if !binding.found {
			continue // unknown account: silent drop, no oracle
		}
		key := binding.tenantID + "|" + binding.connectionID + "|" + ev.SenderID
		tenantID, connectionID := binding.tenantID, binding.connectionID

		// Edit / delete first (Node order): they target an earlier
		// message and are not new thread messages.
		if ev.EditMID != "" || ev.IsDeleted {
			target := ev.EditMID
			if target == "" {
				target = ev.MID
			}
			editText, deleted, channel := ev.EditText, ev.IsDeleted, ev.Channel
			jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
				return s.ingest.IngestMessageEdit(ctx, tenantID, channel, target, editText, deleted)
			}})
		} else if ev.MID != "" && ev.SenderID != "" {
			// Echoes (sent from the page/IG app) ingest as OUTBOUND
			// addressed to the customer — thread is the recipient.
			threadID, direction := ev.SenderID, domain.DirectionInbound
			if ev.IsEcho {
				threadID, direction = ev.RecipientID, domain.DirectionOutbound
			}
			if threadID != "" {
				body := ev.Text
				if body == "" {
					if ev.Attachment != nil {
						body = "[" + ev.Attachment.Kind + "]"
					} else {
						body = "[message]"
					}
				}
				in := ingest.IngestInboundInput{
					Channel:           ev.Channel,
					ConnectionID:      connectionID,
					TenantID:          tenantID,
					ExternalThreadID:  threadID,
					ExternalMessageID: ev.MID,
					Body:              body,
					ProviderEventID:   ev.Channel + ":" + ev.MID,
					Attachment:        ev.Attachment,
					ReplyToExternalID: ev.ReplyToMID,
					Direction:         direction,
					ExtraMetadata:     ev.ExtraMetadata,
				}
				jobs = append(jobs, webhookJob{
					key: binding.tenantID + "|" + binding.connectionID + "|" + threadID,
					run: func(ctx context.Context) error {
						_, err := s.ingest.IngestInbound(ctx, in)
						return err
					},
				})
			}
		}
		if (ev.PostbackPayload != "" || ev.PostbackTitle != "") && ev.SenderID != "" {
			mid := ev.PostbackMID
			if mid == "" {
				mid = fmt.Sprintf("postback:%s:%d:%s", ev.SenderID, ev.TimestampMS, ev.PostbackPayload)
			}
			body := ev.PostbackTitle
			if body == "" {
				body = ev.PostbackPayload
			}
			in := ingest.IngestInboundInput{
				Channel:           ev.Channel,
				ConnectionID:      connectionID,
				TenantID:          tenantID,
				ExternalThreadID:  ev.SenderID,
				ExternalMessageID: mid,
				Body:              body,
				ProviderEventID:   ev.Channel + ":" + mid,
				ExtraMetadata: map[string]any{
					"postback": map[string]any{"title": ev.PostbackTitle, "payload": ev.PostbackPayload},
				},
			}
			jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
				_, err := s.ingest.IngestInbound(ctx, in)
				return err
			}})
		}
		if ev.ReactionMID != "" {
			in := store.ReactionParams{
				TenantID: tenantID, Channel: ev.Channel, ConnectionID: connectionID,
				ExternalThreadID: ev.SenderID, TargetExternalID: ev.ReactionMID,
				Emoji: ev.ReactionEmoji, ActorKey: ev.SenderID,
			}
			jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
				return s.ingest.IngestReaction(ctx, in)
			}})
		}
		if ev.ReadWatermark != nil || ev.ReadMID != "" {
			in := store.ReadWatermarkParams{
				TenantID: tenantID, Channel: ev.Channel, ConnectionID: connectionID,
				ExternalThreadID: ev.SenderID, Watermark: ev.ReadWatermark,
				SeenExternalID: ev.ReadMID,
			}
			jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
				return s.ingest.IngestReadWatermark(ctx, in)
			}})
		}
		for _, mid := range ev.DeliveryMIDs {
			if mid == "" {
				continue
			}
			mid := mid
			jobs = append(jobs, webhookJob{
				key: tenantID + "|status|" + mid,
				run: func(ctx context.Context) error {
					return s.ingest.IngestStatus(ctx, tenantID, mid, domain.StatusDelivered, nil)
				},
			})
		}
		if len(ev.DeliveryMIDs) == 0 && ev.DeliveryWatermark != nil {
			in := store.ReadWatermarkParams{
				TenantID: tenantID, Channel: ev.Channel, ConnectionID: connectionID,
				ExternalThreadID: ev.SenderID, Watermark: ev.DeliveryWatermark,
				DeliveryOnly: true,
			}
			jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
				return s.ingest.IngestReadWatermark(ctx, in)
			}})
		}
	}
	s.finishWebhook(w, "meta", s.runJobs(ctx, jobs))
}

// whatsappEvents handles WhatsApp webhooks.
func (s *Server) whatsappEvents(w http.ResponseWriter, r *http.Request) {
	raw, ok := s.readBody(w, r)
	if !ok {
		return
	}
	apps, ok := s.appsOr5xx(w, r, "meta")
	if !ok {
		return
	}
	secret := ""
	if apps.Meta.AppSecret != nil {
		secret = *apps.Meta.AppSecret
	}
	if !ingest.VerifyMetaSignature(raw, secret, r.Header.Get("X-Hub-Signature-256")) {
		s.rejectUnverified(w, r, "Invalid webhook signature")
		return
	}
	changes, err := ingest.ParseWhatsAppPayload(raw)
	if err != nil {
		s.log.Warn("whatsapp webhook payload parse failed after signature verify", "error", err)
		http.Error(w, "invalid payload", http.StatusBadRequest)
		return
	}
	ctx := r.Context()
	bindings := newBindingCache(s.ingest)
	var jobs []webhookJob
	for _, ch := range changes {
		binding, err := bindings.resolve(ctx, domain.ChannelWhatsApp, ch.PhoneNumberID)
		if err != nil {
			s.finishWebhook(w, "whatsapp", err)
			return
		}
		if !binding.found {
			continue // unknown account: silent drop, no oracle
		}
		for _, m := range ch.Messages {
			if m.From == "" {
				continue
			}
			key := binding.tenantID + "|" + binding.connectionID + "|" + m.From
			tenantID, connectionID := binding.tenantID, binding.connectionID
			// Reaction / edit / revoke target an earlier message;
			// they are not new thread messages.
			if m.Type == "reaction" {
				in := store.ReactionParams{
					TenantID: tenantID, Channel: domain.ChannelWhatsApp,
					ConnectionID: connectionID, ExternalThreadID: m.From,
					TargetExternalID: m.ReactionTarget, Emoji: m.ReactionEmoji,
					ActorKey: m.From,
				}
				jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
					return s.ingest.IngestReaction(ctx, in)
				}})
				continue
			}
			if m.Type == "edit" || m.Type == "revoke" {
				target, editBody, revoke := m.EditTarget, m.EditBody, m.IsRevoke
				jobs = append(jobs, webhookJob{key: key, run: func(ctx context.Context) error {
					return s.ingest.IngestMessageEdit(ctx, tenantID, domain.ChannelWhatsApp, target, editBody, revoke)
				}})
				continue
			}
			if m.ID == "" {
				continue // id-less event: cannot dedupe or thread it
			}
			body := m.Text
			if body == "" {
				body = "[" + stringOr(m.Type, "message") + "]"
			}
			in := ingest.IngestInboundInput{
				Channel:           domain.ChannelWhatsApp,
				ConnectionID:      connectionID,
				TenantID:          tenantID,
				ExternalThreadID:  m.From,
				ExternalMessageID: m.ID,
				Body:              body,
				CustomerName:      strPtrOrNil(m.ProfileName),
				CustomerPhone:     phonePtr(m.From),
				ProviderEventID:   domain.ChannelWhatsApp + ":" + m.ID,
				Attachment:        m.Attachment,
				ReplyToExternalID: m.ContextID,
				ExtraMetadata:     m.ExtraMetadata,
			}
			jobs = append(jobs, webhookJob{
				key: key,
				run: func(ctx context.Context) error {
					_, err := s.ingest.IngestInbound(ctx, in)
					return err
				},
			})
		}
		for _, st := range ch.Statuses {
			if st.ID == "" {
				continue
			}
			mapped := ingest.MapWhatsAppStatus(st.Status)
			if mapped == "" {
				continue
			}
			var lastErr *string
			if st.Error != "" {
				errText := st.Error
				lastErr = &errText
			}
			tenantID, id := binding.tenantID, st.ID
			jobs = append(jobs, webhookJob{
				key: tenantID + "|status|" + id,
				run: func(ctx context.Context) error {
					return s.ingest.IngestStatus(ctx, tenantID, id, mapped, lastErr)
				},
			})
		}
	}
	s.finishWebhook(w, "whatsapp", s.runJobs(ctx, jobs))
}

// tiktokEvents handles TikTok webhooks.
func (s *Server) tiktokEvents(w http.ResponseWriter, r *http.Request) {
	raw, ok := s.readBody(w, r)
	if !ok {
		return
	}
	apps, ok := s.appsOr5xx(w, r, "meta")
	if !ok {
		return
	}
	secret := ""
	if apps.TikTok.ClientSecret != nil {
		secret = *apps.TikTok.ClientSecret
	}
	if !ingest.VerifyTikTokSignature(raw, secret, r.Header.Get("TikTok-Signature"), time.Now()) {
		s.rejectUnverified(w, r, "Invalid webhook signature")
		return
	}
	msg, isMsg, err := ingest.ParseTikTokPayload(raw)
	if err != nil {
		s.log.Warn("tiktok webhook payload parse failed after signature verify", "error", err)
		http.Error(w, "invalid payload", http.StatusBadRequest)
		return
	}
	if !isMsg || msg.ConversationID == "" || (msg.Kind == "message" && msg.MessageID == "") {
		// Non-message event, or an id-less message that cannot be
		// deduped/threaded (empty ids poison the unique key).
		writeJSON(w, http.StatusOK, map[string]any{"received": true})
		return
	}
	ctx := r.Context()
	binding, err := s.ingest.ResolveBinding(ctx, domain.ChannelTikTok, msg.BusinessID)
	if err != nil {
		s.finishWebhook(w, "tiktok", err)
		return
	}
	if binding == nil {
		// Unknown account: silent drop, no oracle.
		writeJSON(w, http.StatusOK, map[string]any{"received": true})
		return
	}
	release, err := s.acquireIngest(ctx)
	if err != nil {
		s.finishWebhook(w, "tiktok", err)
		return
	}
	defer release()
	switch msg.Kind {
	case "reaction":
		err = s.ingest.IngestReaction(ctx, store.ReactionParams{
			TenantID: binding.TenantID, Channel: domain.ChannelTikTok,
			ConnectionID: binding.ConnectionID, ExternalThreadID: msg.ConversationID,
			TargetExternalID: msg.ReactionTarget, Emoji: msg.ReactionEmoji,
			ActorKey: msg.ActorKey,
		})
	case "read":
		err = s.ingest.IngestReadWatermark(ctx, store.ReadWatermarkParams{
			TenantID: binding.TenantID, Channel: domain.ChannelTikTok,
			ConnectionID: binding.ConnectionID, ExternalThreadID: msg.ConversationID,
			Watermark: msg.ReadWatermark, SeenExternalID: msg.ReadMessageID,
		})
	default:
		body := msg.Body
		if body == "" {
			body = "[message]"
		}
		_, err = s.ingest.IngestInbound(ctx, ingest.IngestInboundInput{
			Channel:           domain.ChannelTikTok,
			ConnectionID:      binding.ConnectionID,
			TenantID:          binding.TenantID,
			ExternalThreadID:  msg.ConversationID,
			ExternalMessageID: msg.MessageID,
			Body:              body,
			ProviderEventID:   domain.ChannelTikTok + ":" + msg.MessageID,
			Attachment:        msg.Attachment,
			ReplyToExternalID: msg.ReplyToID,
			ExtraMetadata:     msg.ExtraMetadata,
		})
	}
	s.finishWebhook(w, "tiktok", err)
}

// verifyTicket verifies a socket ticket for the Node gateway during
// migration. Guarded by the internal service token AND the direct
// internal-peer check (parity with the Node guards: tenant-api
// isDirectPlatformServiceRequest, platform-api / auth
// isDirectInternalPeer); empty secret disables the route entirely.
// Token-only was F3: a leaked token was usable from anywhere the
// port was reachable, including via a proxy relay.
func (s *Server) verifyTicket(w http.ResponseWriter, r *http.Request) {
	if !isDirectInternalPeer(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	provided := r.Header.Get("x-platform-service-token")
	if s.serviceSecret == "" || len(provided) != len(s.serviceSecret) ||
		subtle.ConstantTimeCompare([]byte(provided), []byte(s.serviceSecret)) != 1 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		http.Error(w, "invalid payload", http.StatusBadRequest)
		return
	}
	t := s.signer.VerifySocketTicket(body.Ticket)
	if t == nil {
		writeJSON(w, http.StatusOK, map[string]any{"valid": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"valid":          true,
		"tenantId":       t.TenantID,
		"actor":          t.Actor,
		"userId":         t.UserID,
		"permissions":    t.Permissions,
		"conversationId": t.ConversationID,
		"expiresAtMs":    t.Exp,
	})
}

// readBody reads the raw request body (needed for HMAC verification),
// enforcing the size cap.
func (s *Server) readBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	return s.readBodyCap(w, r, s.maxBody)
}

func (s *Server) readBodyCap(w http.ResponseWriter, r *http.Request, capBytes int64) ([]byte, bool) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, capBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			s.log.Warn("webhook body exceeds cap", "capBytes", capBytes)
			http.Error(w, "body too large", http.StatusRequestEntityTooLarge)
		} else {
			s.log.Warn("webhook body read failed", "error", err)
			http.Error(w, "body read failed", http.StatusBadRequest)
		}
		return nil, false
	}
	return raw, true
}

// clientIP resolves the rate-limit identity IP under the Caddy
// trust model. Caddy's reverse_proxy APPENDS its peer IP to
// X-Forwarded-For (portainer/Caddyfile); an upstream proxy
// (Cloudflare) appends before Caddy. Client-supplied entries sit to
// the LEFT of every appended entry and are spoofable — Node's
// extractIp trusts the first entry, which a client can forge to
// rotate buckets; Go deliberately does not.
//
// With trustedProxies = N (default 1: Caddy only; 2: Cloudflare +
// Caddy), the last N XFF entries were appended by trusted hops, so
// the client IP is the Nth entry from the right. XFF is honoured
// only when the direct peer is loopback/private/link-local (Caddy
// on the docker network): if this port is ever exposed directly, a
// public peer's XFF is ignored entirely. Short, malformed, or
// non-IP chains fall back to the peer address.
func (s *Server) clientIP(r *http.Request) string {
	peer := peerIP(r.RemoteAddr)
	if s.trustedProxies <= 0 || !isTrustedPeer(peer) {
		return peer
	}
	var chain []string
	for _, part := range strings.Split(r.Header.Get("X-Forwarded-For"), ",") {
		if part = strings.TrimSpace(part); part != "" {
			chain = append(chain, part)
		}
	}
	if len(chain) < s.trustedProxies {
		return peer
	}
	candidate := chain[len(chain)-s.trustedProxies]
	if net.ParseIP(candidate) == nil {
		return peer
	}
	return candidate
}

// peerIP strips the port (and IPv6 brackets) from RemoteAddr.
func peerIP(remoteAddr string) string {
	if host, _, err := net.SplitHostPort(remoteAddr); err == nil {
		return host
	}
	return strings.Trim(remoteAddr, "[]")
}

// forwardedHeaders mark a request as proxy-relayed. Mirrors the
// Node guards' list exactly (auth internal-peer.ts FORWARDED_HEADERS).
var forwardedHeaders = []string{
	"X-Forwarded-For",
	"X-Forwarded-Host",
	"X-Forwarded-Proto",
	"Forwarded",
}

// isDirectInternalPeer is true only for a direct private-network
// caller: the TCP peer (RemoteAddr — never X-Forwarded-For) is a
// private/loopback/link-local address AND no proxy-forwarded header
// is present. A public request relayed by Caddy also arrives from a
// private peer (Caddy itself) but stamped with x-forwarded-*, so it
// fails even with a valid service token. Legitimate callers (the
// Node gateway) address go-api directly on the overlay.
func isDirectInternalPeer(r *http.Request) bool {
	for _, name := range forwardedHeaders {
		if r.Header.Get(name) != "" {
			return false
		}
	}
	return isPrivateIP(peerIP(r.RemoteAddr))
}

// isPrivateIP mirrors Node isPrivateIp: loopback, RFC1918,
// 169.254/16, ::1, fe80::/10 link-local, fc00::/7 unique-local.
// Deliberately NOT net.IP.IsPrivate (which also admits CGNAT
// 100.64/10 — Node rejects it, and parity is the point).
func isPrivateIP(ip string) bool {
	parsed := net.ParseIP(strings.TrimSpace(ip))
	if parsed == nil {
		return false
	}
	if v4 := parsed.To4(); v4 != nil {
		switch {
		case v4[0] == 10, v4[0] == 127:
			return true
		case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
			return true
		case v4[0] == 192 && v4[1] == 168:
			return true
		case v4[0] == 169 && v4[1] == 254:
			return true
		}
		return false
	}
	if parsed.IsLoopback() { // ::1
		return true
	}
	// fe80::/10 link-local, fc00::/7 unique-local.
	return (parsed[0] == 0xfe && parsed[1]&0xc0 == 0x80) ||
		parsed[0]&0xfe == 0xfc
}

// isTrustedPeer reports whether the direct peer can be our own
// reverse proxy (docker network / localhost), never a public client.
func isTrustedPeer(ip string) bool {
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return false
	}
	return parsed.IsLoopback() || parsed.IsPrivate() || parsed.IsLinkLocalUnicast()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func stringOr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

// phonePtr mirrors Node's `from ? `+${from}` : null`.
func phonePtr(from string) *string {
	if from == "" {
		return nil
	}
	phone := "+" + from
	return &phone
}

func strPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
