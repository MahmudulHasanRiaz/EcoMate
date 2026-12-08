// Package config loads inbox-intake settings from the environment.
// Names match the Node backend's variables where they exist
// (OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY,
// PLATFORM_API_URL, INTERNAL_SERVICE_SECRET, REDIS_URL / REDIS_HOST /
// REDIS_PORT / REDIS_PASSWORD) so staging can share one env file.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// Config is the service configuration.
type Config struct {
	// Port the HTTP + realtime server listens on.
	Port int
	// SigningSecret signs/verifies inbox socket tickets. Taken from
	// the first non-empty of OAUTH_STATE_SECRET, APP_ENCRYPTION_KEY,
	// LICENSE_ENCRYPTION_KEY — the same chain as Node's inbox-state.
	// Empty fails closed at startup.
	SigningSecret string
	// PlatformAPIURL is platform-api's base URL INCLUDING the /api
	// prefix (binding resolution and channel-app config live under
	// /api/internal/...). Default http://saas-api:4100/api; a bare
	// origin (no path) gets /api appended so the suffix cannot be
	// forgotten (Round 2 Slice B). Operator-facing channel config
	// itself stays in the console DB — this is only where to fetch
	// it from, never an env secret.
	PlatformAPIURL string
	// InternalServiceSecret is the x-platform-service-token value.
	InternalServiceSecret string
	// Publisher selects the event publisher: "auto" (redis when
	// REDIS_URL/REDIS_HOST is set, else memory), "memory", "redis".
	Publisher string
	// RedisURL / RedisHost / RedisPort / RedisPassword mirror Node's
	// createInboxRedis().
	RedisURL      string
	RedisHost     string
	RedisPort     int
	RedisPassword string
	// MaxWebhookBodyBytes caps webhook request bodies. Default
	// 3MiB (Boss decision: Meta's stated WhatsApp payload limit;
	// signature is verified over the raw body before parsing).
	MaxWebhookBodyBytes int64
	// TenantDatabaseURL is the TENANT_DATABASE_URL DSN for the
	// Postgres store. It must connect as ecomate_app
	// (NOSUPERUSER, NOBYPASSRLS) — the store refuses a role that
	// can bypass RLS. Empty fails closed at startup unless
	// AllowMemoryStore is explicitly set (dev/tests only), so a
	// missing DSN can never silently swallow webhooks into RAM.
	TenantDatabaseURL string
	// AllowMemoryStore permits the in-memory store (dev only).
	AllowMemoryStore bool
	// DBMaxConns caps the pgxpool (default 16).
	DBMaxConns int
	// WebhookConcurrency bounds in-flight ingest jobs per POST
	// (default 12).
	WebhookConcurrency int
	// TrustedProxyCount is how many X-Forwarded-For-appending
	// proxies front this service: 1 = Caddy only (default),
	// 2 = Cloudflare + Caddy, 0 = never trust XFF. Infra topology,
	// not operator config.
	TrustedProxyCount int
	// RateLimitCapacity / RateLimitRefillPerMinute are the
	// store_webhook token bucket, read from Node's own env names
	// (STORE_WEBHOOK_RATE_BURST / STORE_WEBHOOK_RATE_LIMIT_PER_MIN)
	// so one stack env tunes both. Defaults 200 / 600 (Node parity).
	RateLimitCapacity        int
	RateLimitRefillPerMinute int
	// RateLimitTenant namespaces bucket keys (Node RATE_LIMIT_TENANT,
	// default "default") so Go and Node share buckets in canary.
	RateLimitTenant string
	// MetricsAddr is the INTERNAL Prometheus listener
	// (INBOX_METRICS_ADDR). Default loopback only; compose may widen
	// it to the stack network. Never a public route (no Caddy rule).
	// Empty disables the metrics listener.
	MetricsAddr string
	// SenderEnabled turns on the Go outbound send worker (Step 4).
	// Default OFF (dark): Node's BullMQ inbox-send stays the live
	// path until the send canary flips tenants to the Go queue.
	SenderEnabled bool
	// SenderConcurrency bounds in-flight provider sends (default 8).
	SenderConcurrency int
	// SenderPerTenantCap is the fairness cap (default 2, Node
	// tenant-fairness parity; <=0 disables).
	SenderPerTenantCap int
	// EncryptionKey decrypts provider tokens: APP_ENCRYPTION_KEY,
	// else LICENSE_ENCRYPTION_KEY (Node EncryptionService chain —
	// deliberately NOT OAUTH_STATE_SECRET). Required only when the
	// sender is enabled; validated at startup then.
	EncryptionKey string
	// PublicBaseURL absolutizes same-origin attachment/product URLs
	// for provider fetches (PUBLIC_API_BASE_URL, Node's env name).
	PublicBaseURL string
}

// DefaultPlatformAPIURL is the in-stack platform-api base (with /api).
const DefaultPlatformAPIURL = "http://saas-api:4100/api"

// Load reads configuration from the environment.
func Load() (Config, error) {
	cfg := Config{
		Port:                     envInt("PORT", 4300),
		SigningSecret:            firstNonEmpty(os.Getenv("OAUTH_STATE_SECRET"), os.Getenv("APP_ENCRYPTION_KEY"), os.Getenv("LICENSE_ENCRYPTION_KEY")),
		PlatformAPIURL:           normalizePlatformAPIURL(os.Getenv("PLATFORM_API_URL")),
		InternalServiceSecret:    os.Getenv("INTERNAL_SERVICE_SECRET"),
		Publisher:                strings.ToLower(os.Getenv("INBOX_PUBLISHER")),
		RedisURL:                 os.Getenv("REDIS_URL"),
		RedisHost:                os.Getenv("REDIS_HOST"),
		RedisPort:                envInt("REDIS_PORT", 6379),
		RedisPassword:            os.Getenv("REDIS_PASSWORD"),
		MaxWebhookBodyBytes:      envInt64("INBOX_MAX_WEBHOOK_BODY_BYTES", 3<<20),
		TenantDatabaseURL:        os.Getenv("TENANT_DATABASE_URL"),
		AllowMemoryStore:         envBool("INBOX_ALLOW_MEMORY_STORE"),
		DBMaxConns:               envInt("INBOX_DB_MAX_CONNS", 16),
		WebhookConcurrency:       envInt("INBOX_WEBHOOK_CONCURRENCY", 12),
		TrustedProxyCount:        envInt("INBOX_TRUSTED_PROXY_COUNT", 1),
		RateLimitCapacity:        envPositiveInt("STORE_WEBHOOK_RATE_BURST", 200),
		RateLimitRefillPerMinute: envPositiveInt("STORE_WEBHOOK_RATE_LIMIT_PER_MIN", 600),
		RateLimitTenant:          firstNonEmpty(os.Getenv("RATE_LIMIT_TENANT"), "default"),
		MetricsAddr:              metricsAddr(),
		SenderEnabled:            envBool("INBOX_SENDER_ENABLED"),
		SenderConcurrency:        envInt("INBOX_SEND_CONCURRENCY", 8),
		SenderPerTenantCap:       envInt("INBOX_SEND_PER_TENANT_CONCURRENCY", 2),
		EncryptionKey:            firstNonEmpty(os.Getenv("APP_ENCRYPTION_KEY"), os.Getenv("LICENSE_ENCRYPTION_KEY")),
		PublicBaseURL:            strings.TrimRight(strings.TrimSpace(os.Getenv("PUBLIC_API_BASE_URL")), "/"),
	}
	if cfg.Publisher == "" {
		cfg.Publisher = "auto"
	}
	if cfg.SigningSecret == "" {
		return cfg, errors.New("OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; inbox tokens cannot be signed")
	}
	if cfg.TenantDatabaseURL == "" && !cfg.AllowMemoryStore {
		return cfg, errors.New("TENANT_DATABASE_URL is not configured; refusing to start on the in-memory store (set INBOX_ALLOW_MEMORY_STORE=true only for local dev)")
	}
	if cfg.MaxWebhookBodyBytes <= 0 {
		return cfg, errors.New("INBOX_MAX_WEBHOOK_BODY_BYTES must be positive")
	}
	if cfg.TrustedProxyCount < 0 {
		return cfg, errors.New("INBOX_TRUSTED_PROXY_COUNT must be >= 0")
	}
	if cfg.RedisURL != "" {
		if _, err := url.Parse(cfg.RedisURL); err != nil {
			return cfg, fmt.Errorf("REDIS_URL is not a valid URL: %w", err)
		}
	}
	if cfg.Publisher == "redis" && !cfg.RedisConfigured() {
		return cfg, errors.New("INBOX_PUBLISHER=redis but neither REDIS_URL nor REDIS_HOST is set")
	}
	if cfg.SenderEnabled {
		if strings.TrimSpace(cfg.EncryptionKey) == "" {
			return cfg, errors.New("INBOX_SENDER_ENABLED=true but APP_ENCRYPTION_KEY is not configured; provider tokens cannot be decrypted")
		}
		if !cfg.RedisConfigured() && !cfg.AllowMemoryStore {
			return cfg, errors.New("INBOX_SENDER_ENABLED=true but Redis is not configured; the send queue handoff needs Redis (memory queue is dev-only)")
		}
		if cfg.SenderConcurrency <= 0 {
			return cfg, errors.New("INBOX_SEND_CONCURRENCY must be positive")
		}
	}
	return cfg, nil
}

// normalizePlatformAPIURL applies the in-stack default and appends
// the /api prefix to a bare origin. An explicit path is respected.
func normalizePlatformAPIURL(raw string) string {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return DefaultPlatformAPIURL
	}
	if u, err := url.Parse(raw); err == nil && (u.Path == "" || u.Path == "/") {
		return raw + "/api"
	}
	return raw
}

// envPositiveInt mirrors Node's storeWebhookEnvOverlay: invalid or
// non-positive values fall back to the default.
func envPositiveInt(name string, def int) int {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

// RedisConfigured reports whether Redis settings are present.
func (c Config) RedisConfigured() bool {
	return c.RedisURL != "" || c.RedisHost != ""
}

// UseRedisPublisher resolves "auto" to the Redis/memory choice.
func (c Config) UseRedisPublisher() bool {
	switch c.Publisher {
	case "redis":
		return true
	case "memory":
		return false
	default: // auto
		return c.RedisConfigured()
	}
}

func firstNonEmpty(vs ...string) string {
	for _, v := range vs {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func envInt(name string, def int) int {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func envInt64(name string, def int64) int64 {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return def
}

func envBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes":
		return true
	}
	return false
}

// metricsAddr defaults to loopback; INBOX_METRICS_ADDR=off disables.
func metricsAddr() string {
	v := strings.TrimSpace(os.Getenv("INBOX_METRICS_ADDR"))
	switch strings.ToLower(v) {
	case "":
		return "127.0.0.1:4301"
	case "off", "none", "disabled":
		return ""
	default:
		return v
	}
}
