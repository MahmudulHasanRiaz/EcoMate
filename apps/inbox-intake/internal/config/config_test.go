package config

import "testing"

func TestLoadDefaultsAndFailClosed(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("TENANT_DATABASE_URL", "")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "")
	// No DSN and no explicit memory opt-in: refuse to start rather
	// than swallow webhooks into RAM.
	if _, err := Load(); err == nil {
		t.Fatal("Load without TENANT_DATABASE_URL succeeded, want fail-closed error")
	}

	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "true")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MaxWebhookBodyBytes != 3<<20 {
		t.Errorf("body cap default = %d, want 3MiB", cfg.MaxWebhookBodyBytes)
	}
	if cfg.WebhookConcurrency != 12 || cfg.WebhookGlobalConcurrency != 32 || cfg.DBMaxConns != 16 {
		t.Errorf("concurrency/pool defaults = %d/%d/%d, want 12/32/16", cfg.WebhookConcurrency, cfg.WebhookGlobalConcurrency, cfg.DBMaxConns)
	}

	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "")
	t.Setenv("TENANT_DATABASE_URL", "postgres://ecomate_app@db:5432/ecomate")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TenantDatabaseURL == "" {
		t.Error("TENANT_DATABASE_URL not loaded")
	}
}

func TestPlatformAPIURLDefaultAndSuffix(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "true")
	t.Setenv("TENANT_DATABASE_URL", "")
	t.Setenv("REDIS_URL", "")
	t.Setenv("INBOX_PUBLISHER", "")

	t.Setenv("PLATFORM_API_URL", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PlatformAPIURL != "http://saas-api:4100/api" {
		t.Errorf("default PLATFORM_API_URL = %q, want http://saas-api:4100/api", cfg.PlatformAPIURL)
	}
	// Bare origin: /api appended (the Slice B missing-suffix trap).
	t.Setenv("PLATFORM_API_URL", "http://saas-api:4100/")
	cfg, _ = Load()
	if cfg.PlatformAPIURL != "http://saas-api:4100/api" {
		t.Errorf("bare origin = %q, want /api appended", cfg.PlatformAPIURL)
	}
	// Explicit path respected.
	t.Setenv("PLATFORM_API_URL", "https://api.example.com/api/")
	cfg, _ = Load()
	if cfg.PlatformAPIURL != "https://api.example.com/api" {
		t.Errorf("explicit = %q", cfg.PlatformAPIURL)
	}
}

func TestRateLimitAndProxyEnvParity(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "true")
	t.Setenv("TENANT_DATABASE_URL", "")
	t.Setenv("REDIS_URL", "")
	t.Setenv("INBOX_PUBLISHER", "")
	t.Setenv("STORE_WEBHOOK_RATE_BURST", "")
	t.Setenv("STORE_WEBHOOK_RATE_LIMIT_PER_MIN", "")
	t.Setenv("RATE_LIMIT_TENANT", "")
	t.Setenv("INBOX_TRUSTED_PROXY_COUNT", "")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.RateLimitCapacity != 200 || cfg.RateLimitRefillPerMinute != 600 || cfg.RateLimitTenant != "default" {
		t.Errorf("bucket defaults = %d/%d tenant %q, want Node parity 200/600/default",
			cfg.RateLimitCapacity, cfg.RateLimitRefillPerMinute, cfg.RateLimitTenant)
	}
	if cfg.TrustedProxyCount != 1 {
		t.Errorf("trusted proxies default = %d, want 1 (Caddy)", cfg.TrustedProxyCount)
	}

	// Node's own env names tune the bucket; invalid values fall
	// back to defaults exactly like Node's overlay.
	t.Setenv("STORE_WEBHOOK_RATE_BURST", "50")
	t.Setenv("STORE_WEBHOOK_RATE_LIMIT_PER_MIN", "nope")
	t.Setenv("INBOX_TRUSTED_PROXY_COUNT", "2")
	cfg, _ = Load()
	if cfg.RateLimitCapacity != 50 || cfg.RateLimitRefillPerMinute != 600 || cfg.TrustedProxyCount != 2 {
		t.Errorf("env overlay = %d/%d proxies %d, want 50/600/2",
			cfg.RateLimitCapacity, cfg.RateLimitRefillPerMinute, cfg.TrustedProxyCount)
	}

	t.Setenv("INBOX_TRUSTED_PROXY_COUNT", "-1")
	if _, err := Load(); err == nil {
		t.Error("negative trusted proxy count accepted, want error")
	}
	t.Setenv("INBOX_TRUSTED_PROXY_COUNT", "1")

	// Explicit redis publisher without Redis config fails closed;
	// an unparsable REDIS_URL is a startup error, not a silent
	// fallthrough to localhost.
	t.Setenv("INBOX_PUBLISHER", "redis")
	t.Setenv("REDIS_HOST", "")
	if _, err := Load(); err == nil {
		t.Error("INBOX_PUBLISHER=redis without Redis config accepted, want error")
	}
	t.Setenv("INBOX_PUBLISHER", "")
	t.Setenv("REDIS_URL", "://not a url")
	if _, err := Load(); err == nil {
		t.Error("invalid REDIS_URL accepted, want error")
	}
}

// Step 3: default port 4300 (Boss), metrics internal listener
// default loopback, off disables.
func TestPortAndMetricsDefaults(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "true")
	t.Setenv("TENANT_DATABASE_URL", "")
	t.Setenv("PORT", "")
	t.Setenv("INBOX_METRICS_ADDR", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 4300 {
		t.Errorf("default port = %d, want 4300", cfg.Port)
	}
	if cfg.MetricsAddr != "127.0.0.1:4301" {
		t.Errorf("metrics addr = %q, want loopback default", cfg.MetricsAddr)
	}
	t.Setenv("INBOX_METRICS_ADDR", "off")
	cfg, _ = Load()
	if cfg.MetricsAddr != "" {
		t.Errorf("metrics off = %q, want empty", cfg.MetricsAddr)
	}
}

func TestSenderConfigFailClosed(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("TENANT_DATABASE_URL", "postgres://ecomate_app@postgres:5432/ecomate")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "")
	t.Setenv("INBOX_SENDER_ENABLED", "")
	t.Setenv("APP_ENCRYPTION_KEY", "")
	t.Setenv("LICENSE_ENCRYPTION_KEY", "")
	t.Setenv("REDIS_URL", "")
	t.Setenv("REDIS_HOST", "")

	// Dark by default: sender off, no key required.
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.SenderEnabled {
		t.Error("sender enabled by default, want dark")
	}
	if cfg.SenderConcurrency != 8 || cfg.SenderPerTenantCap != 2 {
		t.Errorf("sender defaults = %d/%d, want 8/2", cfg.SenderConcurrency, cfg.SenderPerTenantCap)
	}

	// Enabled without encryption key: fail closed.
	t.Setenv("INBOX_SENDER_ENABLED", "true")
	if _, err := Load(); err == nil {
		t.Error("sender enabled without APP_ENCRYPTION_KEY loaded ok")
	}
	// Enabled with key but no Redis (and no dev memory opt-in): fail.
	t.Setenv("APP_ENCRYPTION_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	if _, err := Load(); err == nil {
		t.Error("sender enabled without Redis loaded ok")
	}
	t.Setenv("REDIS_HOST", "redis")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.SenderEnabled || cfg.EncryptionKey == "" {
		t.Error("sender config not loaded")
	}
}

func TestCourierConfigDarkDefaultsAndFailClosed(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("TENANT_DATABASE_URL", "postgres://example")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "")
	t.Setenv("COURIER_WEBHOOK_GO_ENABLED", "")
	t.Setenv("COURIER_WEBHOOK_GO_TENANT_IDS", "")
	t.Setenv("COURIER_WEBHOOK_FALLBACK_URL", "")
	t.Setenv("COURIER_WEBHOOK_MAX_BODY_BYTES", "")
	t.Setenv("COURIER_WEBHOOK_RATE_BURST", "")
	t.Setenv("COURIER_WEBHOOK_RATE_LIMIT_PER_MIN", "")
	t.Setenv("REDX_WEBHOOK_SECRET", "")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CourierWebhookGoEnabled || cfg.CourierWebhookGoAllTenants || len(cfg.CourierWebhookGoTenantIDs) != 0 {
		t.Errorf("courier not dark by default: %+v", cfg)
	}
	if cfg.CourierWebhookFallbackURL != "http://tenant-api:4000" ||
		cfg.CourierWebhookMaxBodyBytes != 1<<20 ||
		cfg.CourierRateLimitCapacity != 20 || cfg.CourierRateLimitRefillPerMinute != 60 {
		t.Errorf("courier defaults = %q %d %d/%d", cfg.CourierWebhookFallbackURL,
			cfg.CourierWebhookMaxBodyBytes, cfg.CourierRateLimitCapacity, cfg.CourierRateLimitRefillPerMinute)
	}

	// Allowlist parsing: UUIDs normalised, "*" = all, junk = error.
	t.Setenv("COURIER_WEBHOOK_GO_TENANT_IDS", "11111111-1111-1111-1111-111111111111, 22222222-2222-2222-2222-222222222222")
	cfg, err = Load()
	if err != nil || len(cfg.CourierWebhookGoTenantIDs) != 2 {
		t.Fatalf("allowlist = %v, %v", cfg.CourierWebhookGoTenantIDs, err)
	}
	t.Setenv("COURIER_WEBHOOK_GO_TENANT_IDS", "*")
	cfg, _ = Load()
	if !cfg.CourierWebhookGoAllTenants {
		t.Error("* allowlist not parsed")
	}
	// Invalid allowlist while dark: loads (inbox must not break),
	// but enabling with it fails closed below.
	t.Setenv("COURIER_WEBHOOK_GO_TENANT_IDS", "not-a-uuid")
	if _, err := Load(); err != nil {
		t.Errorf("invalid allowlist while dark broke Load: %v", err)
	}
	t.Setenv("COURIER_WEBHOOK_GO_ENABLED", "true")
	if _, err := Load(); err == nil {
		t.Error("enabled with invalid allowlist accepted")
	}
	t.Setenv("COURIER_WEBHOOK_GO_ENABLED", "")
	t.Setenv("COURIER_WEBHOOK_GO_TENANT_IDS", "")

	// Enabled fail-closed matrix.
	t.Setenv("COURIER_WEBHOOK_GO_ENABLED", "true")
	t.Setenv("APP_ENCRYPTION_KEY", "")
	t.Setenv("LICENSE_ENCRYPTION_KEY", "")
	t.Setenv("REDIS_URL", "")
	t.Setenv("REDIS_HOST", "")
	t.Setenv("INTERNAL_SERVICE_SECRET", "")
	if _, err := Load(); err == nil {
		t.Error("enabled without encryption key loaded ok")
	}
	t.Setenv("APP_ENCRYPTION_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	if _, err := Load(); err == nil {
		t.Error("enabled without Redis loaded ok")
	}
	t.Setenv("REDIS_HOST", "redis")
	if _, err := Load(); err == nil {
		t.Error("enabled without internal secret loaded ok")
	}
	t.Setenv("INTERNAL_SERVICE_SECRET", "internal")
	cfg, err = Load()
	if err != nil || !cfg.CourierWebhookGoEnabled {
		t.Fatalf("enabled fully configured = %+v, %v", cfg.CourierWebhookGoEnabled, err)
	}
	// Memory-store mode (no DSN) is refused even with dev opt-in.
	t.Setenv("TENANT_DATABASE_URL", "")
	t.Setenv("INBOX_ALLOW_MEMORY_STORE", "true")
	if _, err := Load(); err == nil {
		t.Error("enabled on memory store loaded ok")
	}
	t.Setenv("TENANT_DATABASE_URL", "postgres://example")
	t.Setenv("COURIER_WEBHOOK_FALLBACK_URL", "://bad")
	if _, err := Load(); err == nil {
		t.Error("enabled with invalid fallback URL loaded ok")
	}
}

// Packet43-D: Go reads Node's INBOX_GO_SEND_TENANT_IDS for
// the D4 sweep tenant list. Invalid entry is fatal only
// when the sender is enabled (dark typo must not down
// inbox); "*" parses as all-tenants (sweep gap logged in
// main, sends unaffected).
func TestGoSendTenantIDsConfig(t *testing.T) {
	t.Setenv("OAUTH_STATE_SECRET", "secret")
	t.Setenv("TENANT_DATABASE_URL", "postgres://u:p@h:5432/db")
	t.Setenv("INBOX_SENDER_ENABLED", "")
	t.Setenv("INBOX_GO_SEND_TENANT_IDS", "11111111-1111-4111-8111-111111111111, 22222222-2222-4222-8222-222222222222")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.GoSendTenantIDs) != 2 || cfg.GoSendAllTenants {
		t.Fatalf("go send tenants = %v all=%v", cfg.GoSendTenantIDs, cfg.GoSendAllTenants)
	}
	t.Setenv("INBOX_GO_SEND_TENANT_IDS", "*")
	cfg, err = Load()
	if err != nil || !cfg.GoSendAllTenants || len(cfg.GoSendTenantIDs) != 0 {
		t.Fatalf("star = %v all=%v err=%v", cfg.GoSendTenantIDs, cfg.GoSendAllTenants, err)
	}
	// Invalid while dark: loads (sweep list empty).
	t.Setenv("INBOX_GO_SEND_TENANT_IDS", "not-a-uuid")
	if cfg, err = Load(); err != nil || len(cfg.GoSendTenantIDs) != 0 {
		t.Fatalf("dark invalid = %v err=%v", cfg.GoSendTenantIDs, err)
	}
	// Invalid with sender enabled: fail closed.
	t.Setenv("INBOX_SENDER_ENABLED", "true")
	t.Setenv("APP_ENCRYPTION_KEY", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
	t.Setenv("REDIS_HOST", "redis")
	if _, err := Load(); err == nil {
		t.Error("sender enabled with invalid INBOX_GO_SEND_TENANT_IDS loaded ok")
	}
}
