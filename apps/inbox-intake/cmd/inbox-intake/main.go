// Command go-api (apps/inbox-intake) is the Go realtime/webhook intake service for
// Unified Inbox. It serves provider webhooks and the
// Socket.IO-compatible realtime gateway on one port, validates the
// same signed tickets as the Node backend, enforces tenant isolation,
// and publishes the same versioned inbox.message events.
//
// Round 2 Step 4: outbound sends in Go (dark by default,
// INBOX_SENDER_ENABLED) — Redis handoff queue, atomic claim,
// bounded concurrency + per-tenant fairness, BullMQ-parity retry,
// media/catalog provider sends, 24h/48h window enforcement with
// staff-visible FAILED reasons, TikTok token single-flight. See
// SENDS.md for the handoff contract, capability matrix, rollback,
// and the inbox.events.v1 consumer spec.
//
// Round 2 Step 3: realtime completion — Redis emitter subscriber
// (Node→Go cross-delivery), Redis presence + viewer locks (Lua
// CAS), contract parity fixes, WebSocket-only (clients pin
// transports:['websocket']), coder/websocket transport, graceful
// WS close-all with going-away + jittered reconnect hint,
// readiness (/readyz: DB+Redis) split from liveness (/api/health),
// Prometheus /metrics on a separate internal listener
// (INBOX_METRICS_ADDR, default loopback), default port 4300.
//
// Round 2 Step 2: webhook rate limiting is the Redis Lua token
// bucket at Node store_webhook parity, consulted only after
// signature verification fails (verified traffic is never 429'd);
// channel-app secrets come from platform-api (60s cache, outage =
// webhook 5xx). Ticket signing key stays the infra env chain
// (OAUTH_STATE_SECRET -> APP_ENCRYPTION_KEY), exactly like Node —
// it is not operator config and has no console/platform source.
//
// Round 2 Step 1: persistence is Postgres (pgx) against the same
// Prisma-owned tables Node writes, connecting as the NOBYPASSRLS
// ecomate_app role via TENANT_DATABASE_URL, with transactional
// webhook ingest. The in-memory store exists for tests/dev only and
// requires INBOX_ALLOW_MEMORY_STORE=true. See README.md for the
// cutover plan, the contract, and what is still missing.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/config"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/httpapi"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/presence"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/provider"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ratelimit"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/realtime"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sender"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
	"github.com/redis/go-redis/v9"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(log); err != nil {
		log.Error("go-api failed", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	signer, err := token.NewSigner(cfg.SigningSecret)
	if err != nil {
		return err
	}

	var st store.Store
	var pgStore *store.PostgresStore
	if cfg.TenantDatabaseURL != "" {
		var err error
		pgStore, err = store.OpenPostgres(context.Background(), cfg.TenantDatabaseURL, cfg.DBMaxConns, log)
		if err != nil {
			return err
		}
		defer func() { _ = pgStore.Close() }()
		st = pgStore
		log.Info("go-api store: postgres (transactional ingest, RLS tenant context)")
	} else {
		st = store.NewMemoryStore()
		log.Warn("go-api store: MEMORY (INBOX_ALLOW_MEMORY_STORE) — not durable, dev only")
	}

	// One Redis client shared by the emitter publisher and the rate
	// limiter when Redis is configured.
	var redisConn *redis.Client
	if cfg.RedisConfigured() {
		redisConn = redisClient(cfg)
		defer func() { _ = redisConn.Close() }()
	}

	// Publisher: Redis emitter when configured, memory otherwise.
	// Memory mode logs loudly — it is for dev/tests, not for traffic.
	var remote publish.Publisher
	if cfg.UseRedisPublisher() && redisConn != nil {
		remote = publish.NewRedisPublisher(redisConn)
		log.Info("go-api publisher: redis emitter",
			"channel", "socket.io#/inbox#", "envelope", "inbox.events.v1")
	} else {
		remote = publish.DiscardPublisher{}
		log.Warn("go-api publisher: discard (no Redis configured) — events reach local sockets only")
	}

	platformClient := platform.NewClient(cfg.PlatformAPIURL, cfg.InternalServiceSecret)
	svc := ingest.NewService(st, remote, platformClient, platformClient)
	svc.SetLogger(log)

	// Realtime gateway. The fan-out publisher delivers each event to
	// remote (Redis/memory) AND to sockets on this gateway.
	gw := realtime.New(signer, svc, remote, log)
	fanout := publish.NewFanout(remote, gw.Local())
	gw.SetPublisher(fanout)
	// The ingest service must publish through the same fan-out so
	// webhook events also reach local sockets.
	svc.SetPublisher(fanout)

	// Presence + viewer locks and the emitter subscriber need Redis;
	// without it the gateway runs memory presence/locks (single
	// replica only) and Node-originated events cannot reach local
	// sockets — logged loudly, never silent.
	subCtx, stopSubscriber := context.WithCancel(context.Background())
	defer stopSubscriber()
	if redisConn != nil {
		gw.SetPresence(presence.NewRedisViewerLocks(redisConn), presence.NewRedisPresence(redisConn))
		subscriber := publish.NewSubscriber(redisConn, gw.DeliverRemote, log)
		go func() {
			if err := subscriber.Run(subCtx); err != nil {
				log.Error("go-api emitter subscriber stopped", "error", err)
			}
		}()
		log.Info("go-api presence/locks: redis (Lua CAS viewer locks, hash presence)")
	} else {
		log.Warn("go-api presence/locks: MEMORY (no Redis configured) — single-replica only, no Node→Go cross-delivery")
	}

	// Outbound sender (Step 4), dark by default: Node's BullMQ
	// inbox-send stays live until INBOX_SENDER_ENABLED flips the
	// canary. When enabled, Go realtime sends enqueue to the Redis
	// handoff queue and the worker delivers with window enforcement
	// + media/catalog. Node REST postMessage joins the same queue
	// via the documented handoff contract (SENDS.md).
	stopSender := func() {}
	if cfg.SenderEnabled {
		cipher, err := provider.NewTokenCipher(cfg.EncryptionKey)
		if err != nil {
			return fmt.Errorf("sender encryption key: %w", err)
		}
		sendStore, ok := st.(store.SendStore)
		if !ok {
			return errors.New("store does not implement the send path")
		}
		var queue sendqueue.Queue
		var fairness sender.Fairness
		if redisConn != nil {
			queue = sendqueue.NewRedisQueue(redisConn)
			fairness = sender.NewRedisFairness(redisConn, cfg.SenderPerTenantCap, log)
		} else {
			// Dev only (config refuses this without memory store).
			queue = sendqueue.NewMemoryQueue()
			fairness = sender.NewMemoryFairness(cfg.SenderPerTenantCap)
			log.Warn("go-api sender queue: MEMORY (dev only) — jobs are not durable")
		}
		worker := &sender.Worker{
			Store:     sendStore,
			Queue:     queue,
			Provider:  &provider.Client{PublicBase: cfg.PublicBaseURL},
			Cipher:    cipher,
			Apps:      platformClient,
			Publisher: fanout,
			Fairness:  fairness,
			Config: sender.Config{
				Concurrency:  cfg.SenderConcurrency,
				PerTenantCap: cfg.SenderPerTenantCap,
			},
			Log:     log,
			Metrics: metrics.Default,
		}
		svc.SetSendQueue(queue)
		senderCtx, cancelSender := context.WithCancel(context.Background())
		stopSender = cancelSender
		go func() {
			if err := worker.Run(senderCtx); err != nil {
				log.Error("go-api sender stopped", "error", err)
			}
		}()
		// D4 stuck-QUEUED sweep (Packet43-D, Node sweep
		// parity): only inside the sender flag, only for
		// explicit Go-send tenants (their single target is
		// this queue). "*" cannot be enumerated without a
		// tenant registry sync — loud gap, never silent.
		if sweepStore, ok := st.(store.SweepStore); ok {
			if forceQueue, ok := queue.(sendqueue.ForceQueue); ok && len(cfg.GoSendTenantIDs) > 0 {
				sweeper := &sender.Sweeper{
					Store: sweepStore, Queue: forceQueue,
					TenantIDs: cfg.GoSendTenantIDs, Log: log,
				}
				go func() { _ = sweeper.Run(senderCtx) }()
				log.Info("go-api stuck-QUEUED sweep: ENABLED (D4, 5m, force re-enqueue)",
					"tenants", len(cfg.GoSendTenantIDs))
			} else if cfg.GoSendAllTenants {
				log.Error("go-api stuck-QUEUED sweep: DISABLED — INBOX_GO_SEND_TENANT_IDS=* cannot be enumerated without tenant registry sync; stuck QUEUED rows have no Go recovery until explicit tenant list or registry sync")
			} else {
				log.Info("go-api stuck-QUEUED sweep: no explicit Go-send tenants configured (INBOX_GO_SEND_TENANT_IDS empty)")
			}
		}
		log.Info("go-api sender: ENABLED (Go provider sends; BullMQ drain/rollback per SENDS.md)",
			"concurrency", cfg.SenderConcurrency, "perTenantCap", cfg.SenderPerTenantCap)
	} else {
		log.Info("go-api sender: disabled (Node BullMQ inbox-send owns provider sends)")
	}

	api := httpapi.New(svc, signer, cfg.InternalServiceSecret, cfg.MaxWebhookBodyBytes, gw, log)
	api.SetWebhookConcurrency(cfg.WebhookConcurrency)
	api.SetGlobalWebhookConcurrency(cfg.WebhookGlobalConcurrency)
	api.SetTrustedProxyCount(cfg.TrustedProxyCount)
	if redisConn != nil {
		api.SetReadiness(httpapi.ReadinessCheck{
			Name: "redis",
			Check: func(ctx context.Context) error {
				return redisConn.Ping(ctx).Err()
			},
		})
	}

	// Metrics on a separate internal listener — never the public
	// port, never a Caddy route.
	var metricsSrv *http.Server
	if cfg.MetricsAddr != "" {
		mux := http.NewServeMux()
		mux.Handle("GET /metrics", metrics.Default.Handler())
		metricsSrv = &http.Server{
			Addr: cfg.MetricsAddr, Handler: mux,
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			log.Info("go-api metrics listening (internal)", "addr", cfg.MetricsAddr)
			if err := metricsSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("go-api metrics listen failed", "error", err)
			}
		}()
	}

	// Rate limiter: Redis Lua token bucket at Node store_webhook
	// parity when Redis is configured (degrades to the in-memory
	// bucket on Redis failure, like Node); in-memory only otherwise,
	// logged loudly — per-replica limiting is dev/single-replica.
	policy := ratelimit.Policy{
		Capacity: cfg.RateLimitCapacity, RefillPerMinute: cfg.RateLimitRefillPerMinute,
		Tenant: cfg.RateLimitTenant,
	}
	if redisConn != nil {
		api.SetLimiter(ratelimit.NewRedisLimiter(redisConn, policy, log))
		log.Info("go-api rate limiter: redis token bucket (store_webhook parity, post-signature)",
			"capacity", policy.Capacity, "refillPerMinute", policy.RefillPerMinute)
	} else {
		api.SetLimiter(ratelimit.NewMemoryLimiter(policy))
		log.Warn("go-api rate limiter: MEMORY bucket (no Redis configured) — per-replica only, not for multi-replica traffic",
			"capacity", policy.Capacity, "refillPerMinute", policy.RefillPerMinute)
	}

	// Courier webhook intake (dark by default): Go is the intake
	// front door only — resolve tenant from Host, verify, durable
	// CourierWebhookEvent ledger insert, ack; the Node consumer
	// processes asynchronously. Non-allowlisted tenants forward
	// verbatim to tenant-api. Config already failed closed on a
	// missing key/Redis/secret/DSN when enabled. See COURIER.md.
	if cfg.CourierWebhookGoEnabled {
		if pgStore == nil {
			return errors.New("COURIER_WEBHOOK_GO_ENABLED=true but the Postgres store is not open")
		}
		cipher, err := provider.NewTokenCipher(cfg.EncryptionKey)
		if err != nil {
			return fmt.Errorf("courier encryption key: %w", err)
		}
		courierPolicy := ratelimit.CourierPolicy()
		courierPolicy.Capacity = cfg.CourierRateLimitCapacity
		courierPolicy.RefillPerMinute = cfg.CourierRateLimitRefillPerMinute
		courierPolicy.Tenant = cfg.RateLimitTenant
		var courierLimiter ratelimit.Limiter
		if redisConn != nil {
			courierLimiter = ratelimit.NewRedisLimiter(redisConn, courierPolicy, log)
		} else {
			// Config requires Redis when enabled; this is belt-and-
			// braces so unverified traffic is never unlimited.
			courierLimiter = ratelimit.NewMemoryLimiter(courierPolicy)
			log.Warn("go-api courier rate limiter: MEMORY bucket (no Redis) — per-replica only")
		}
		allowlist := courier.Allowlist{All: cfg.CourierWebhookGoAllTenants, IDs: map[string]bool{}}
		for _, id := range cfg.CourierWebhookGoTenantIDs {
			allowlist.IDs[id] = true
		}
		api.SetCourierIntake(&httpapi.CourierIntake{
			Resolver:      platformClient,
			Store:         pgStore,
			Cipher:        cipher,
			Limiter:       courierLimiter,
			Allowlist:     allowlist,
			FallbackURL:   cfg.CourierWebhookFallbackURL,
			MaxBodyBytes:  cfg.CourierWebhookMaxBodyBytes,
			RedxEnvSecret: cfg.RedxWebhookSecret,
			Metrics:       metrics.Default,
		})
		log.Info("go-api courier webhook intake: ENABLED (ledger + async Node consumer; non-allowlisted tenants forward to tenant-api)",
			"allowlistAll", allowlist.All, "allowlistTenants", len(allowlist.IDs),
			"fallbackUrl", cfg.CourierWebhookFallbackURL)
	} else {
		log.Info("go-api courier webhook intake: disabled (tenant-api owns courier webhooks; COURIER_WEBHOOK_GO_ENABLED=false)")
	}

	addr := fmt.Sprintf(":%d", cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() {
		log.Info("go-api listening", "addr", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("go-api listen failed", "error", err)
			os.Exit(1)
		}
	}()

	// Graceful shutdown on SIGINT/SIGTERM: stop the subscriber,
	// close every WebSocket with going-away + jittered reconnect
	// hint (srv.Shutdown does not drain hijacked WS conns), then
	// drain HTTP.
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	log.Info("go-api shutting down")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	stopSubscriber()
	stopSender()
	gw.CloseAll(ctx)
	if metricsSrv != nil {
		_ = metricsSrv.Shutdown(ctx)
	}
	return srv.Shutdown(ctx)
}

// redisClient builds the shared client with explicit timeouts
// (go-redis defaults shifted across versions — Slice C) and a
// single retry, mirroring Node's ioredis limiter settings
// (maxRetriesPerRequest 1, connectTimeout 2s). Config validation
// already rejected an unparsable REDIS_URL.
func redisClient(cfg config.Config) *redis.Client {
	opt := &redis.Options{
		Addr:         fmt.Sprintf("%s:%d", firstNonEmpty(cfg.RedisHost, "127.0.0.1"), cfg.RedisPort),
		Password:     cfg.RedisPassword,
		DialTimeout:  2 * time.Second,
		ReadTimeout:  2 * time.Second,
		WriteTimeout: 2 * time.Second,
		MaxRetries:   1,
		PoolSize:     10,
	}
	if cfg.RedisURL != "" {
		if parsed, err := redis.ParseURL(cfg.RedisURL); err == nil {
			parsed.DialTimeout = opt.DialTimeout
			parsed.ReadTimeout = opt.ReadTimeout
			parsed.WriteTimeout = opt.WriteTimeout
			parsed.MaxRetries = opt.MaxRetries
			parsed.PoolSize = opt.PoolSize
			opt = parsed
		}
	}
	return redis.NewClient(opt)
}

func firstNonEmpty(vs ...string) string {
	for _, v := range vs {
		if v != "" {
			return v
		}
	}
	return ""
}
