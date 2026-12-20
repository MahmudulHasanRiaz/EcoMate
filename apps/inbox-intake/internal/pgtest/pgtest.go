// Package pgtest provisions a throwaway PostgreSQL cluster for
// integration tests (imported only by _test.go files; never linked
// into the service binary). The schema mirrors the Prisma-owned
// inbox tables + production RLS: FORCE ROW LEVEL SECURITY,
// tenant_isolation policy and the enforce_tenant_id guard trigger
// from migration 0002, with the app connecting as a NOBYPASSRLS
// ecomate_app role exactly like production.
//
// Provisioning order:
//  1. INBOX_TEST_PG_ADMIN_DSN set: create a scratch database on
//     that cluster (CI service container), drop it after.
//  2. Otherwise: initdb a throwaway cluster from local PostgreSQL
//     binaries (PATH or /usr/lib/postgresql/*/bin). When tests run
//     as root, server processes run as the postgres user via
//     runuser (Postgres refuses to run as root).
//  3. No binaries and no DSN: the test skips with the reason —
//     integration coverage is never faked.
package pgtest

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Cluster is one provisioned test database.
type Cluster struct {
	AdminDSN string // superuser/owner — seeding + assertions only
	AppDSN   string // ecomate_app (NOBYPASSRLS) — the store's DSN
	TenantA  string
	TenantB  string
}

// ConnA / ConnB are seeded InboxChannelConnection ids per tenant.
const (
	ConnMessengerA = "conn-messenger-a"
	ConnWhatsAppA  = "conn-whatsapp-a"
	ConnTikTokA    = "conn-tiktok-a"
	ConnWebsiteA   = "conn-website-a"
	ConnMessengerB = "conn-messenger-b"
	StaffA         = "staff-a-1"
	StaffB         = "staff-b-1"
)

// Provision creates the cluster + schema + seed rows and registers
// cleanup. It skips the test when no PostgreSQL is available.
func Provision(t *testing.T) *Cluster {
	t.Helper()
	ctx := context.Background()
	adminDSN, appDSN := provisionDatabase(t)

	c := &Cluster{
		AdminDSN: adminDSN,
		AppDSN:   appDSN,
		TenantA:  uuid.NewString(),
		TenantB:  uuid.NewString(),
	}
	admin, err := pgx.Connect(ctx, adminDSN)
	if err != nil {
		t.Fatalf("connect admin: %v", err)
	}
	defer func() { _ = admin.Close(ctx) }()
	if _, err := admin.Exec(ctx, schemaSQL); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	c.seed(t, admin)
	return c
}

// Admin opens a superuser connection for seeding/assertions.
func (c *Cluster) Admin(t *testing.T) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), c.AdminDSN)
	if err != nil {
		t.Fatalf("connect admin: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	return conn
}

// App opens a raw ecomate_app connection (RLS-bound, no tenant
// context unless the caller sets it).
func (c *Cluster) App(t *testing.T) *pgx.Conn {
	t.Helper()
	conn, err := pgx.Connect(context.Background(), c.AppDSN)
	if err != nil {
		t.Fatalf("connect app: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	return conn
}

// Count runs a scalar count query as admin.
func (c *Cluster) Count(t *testing.T, query string, args ...any) int {
	t.Helper()
	conn := c.Admin(t)
	var n int
	if err := conn.QueryRow(context.Background(), query, args...).Scan(&n); err != nil {
		t.Fatalf("count query %q: %v", query, err)
	}
	return n
}

func (c *Cluster) seed(t *testing.T, admin *pgx.Conn) {
	t.Helper()
	ctx := context.Background()
	seedTenant := func(tenantID string, conns [][2]string, staffID, first, last string) {
		tx, err := admin.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			t.Fatal(err)
		}
		for _, conn := range conns {
			if _, err := tx.Exec(ctx, `
				INSERT INTO "InboxChannelConnection" (tenant_id, id, channel, status, "externalAccountId", "createdAt", "updatedAt")
				VALUES ($1::uuid, $2, $3, 'CONNECTED', $2, now(), now())`,
				tenantID, conn[0], conn[1]); err != nil {
				t.Fatalf("seed connection: %v", err)
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO "User" (tenant_id, id, "firstName", "lastName", "betterAuthUserId", "createdAt", "updatedAt")
			VALUES ($1::uuid, $2, $3, $4, $5, now(), now())`,
			tenantID, staffID, first, last, "central-"+staffID); err != nil {
			t.Fatalf("seed user: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	seedTenant(c.TenantA, [][2]string{
		{ConnMessengerA, "MESSENGER"}, {ConnWhatsAppA, "WHATSAPP"},
		{ConnTikTokA, "TIKTOK"}, {ConnWebsiteA, "WEBSITE"},
	}, StaffA, "Ayesha", "Rahman")
	seedTenant(c.TenantB, [][2]string{
		{ConnMessengerB, "MESSENGER"},
	}, StaffB, "Bilal", "Hossain")
}

// schemaSQL mirrors the production DDL for the tables the Go store
// touches (subset of columns for "User" — only what name resolution
// reads — full inbox columns otherwise), including RLS + guard.
const schemaSQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE "User" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL,
  "lastName" TEXT NOT NULL,
  "betterAuthUserId" TEXT UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "InboxChannelConnection" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
  "externalAccountId" TEXT,
  "displayName" TEXT,
  "salesChannelEntityId" TEXT,
  "credentialRef" TEXT,
  "accessTokenEnc" TEXT,
  "refreshTokenEnc" TEXT,
  "tokenExpiresAt" TIMESTAMP(3),
  scopes TEXT[] NOT NULL DEFAULT '{}',
  metadata JSONB,
  "lastError" TEXT,
  "connectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, channel, "externalAccountId")
);
CREATE TABLE "InboxConversation" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL REFERENCES "InboxChannelConnection"(id),
  channel TEXT NOT NULL,
  "externalThreadId" TEXT NOT NULL,
  "customerId" TEXT,
  "customerName" TEXT,
  "customerPhone" TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN',
  "assignedToUserId" TEXT,
  "unreadCount" INTEGER NOT NULL DEFAULT 0,
  "lastMessageAt" TIMESTAMP(3),
  "lastMessagePreview" TEXT,
  "firstResponseAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "customerReadThroughAt" TIMESTAMP(3),
  "staffReadThroughAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "connectionId", "externalThreadId")
);
CREATE TABLE "InboxMessage" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "conversationId" TEXT NOT NULL REFERENCES "InboxConversation"(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  body TEXT NOT NULL,
  "senderUserId" TEXT,
  "replyToMessageId" TEXT REFERENCES "InboxMessage"(id) ON DELETE SET NULL,
  "quotedBody" TEXT,
  "quotedDirection" TEXT,
  "quotedSenderLabel" TEXT,
  "externalMessageId" TEXT,
  status TEXT NOT NULL DEFAULT 'RECORDED',
  attempts INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  metadata JSONB,
  "mediaStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
  "mediaExpiredAt" TIMESTAMP(3),
  "editedAt" TIMESTAMP(3),
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "externalMessageId")
);
CREATE TABLE "InboxMessageReaction" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "messageId" TEXT NOT NULL REFERENCES "InboxMessage"(id) ON DELETE CASCADE,
  "actorType" TEXT NOT NULL,
  "actorKey" TEXT NOT NULL,
  "actorUserId" TEXT,
  emoji TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "messageId", "actorKey")
);
CREATE TABLE "InboxWebhookEvent" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  payload JSONB NOT NULL,
  "processedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, provider, "eventId")
);

CREATE TABLE "Product" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  "basePrice" DECIMAL(10,2) NOT NULL,
  "salePrice" DECIMAL(10,2),
  "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0,
  images JSONB DEFAULT '[]',
  "isActive" BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE "ProductVariant" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  price DECIMAL(10,2),
  "salePrice" DECIMAL(10,2),
  image TEXT,
  images JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE "AttributeValue" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL,
  "attributeId" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE "ProductVariantAttributeValue" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "variantId" TEXT NOT NULL REFERENCES "ProductVariant"(id) ON DELETE CASCADE,
  "attributeValueId" TEXT NOT NULL REFERENCES "AttributeValue"(id) ON DELETE CASCADE,
  UNIQUE ("variantId", "attributeValueId")
);
CREATE TABLE "Media" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  filename TEXT NOT NULL,
  url TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  size INTEGER NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Courier webhook intake tables (subset/full per Go usage; column
-- names/types mirror prisma/schema.prisma, CourierWebhookEvent per
-- the courier-go-webhook design §3.4).
CREATE TABLE "CourierCredentials" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  courier TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  mode TEXT NOT NULL DEFAULT 'sandbox',
  "webhookSecret" TEXT,
  "pathaoIntegrationSecret" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, courier)
);
CREATE TABLE "CourierCredentialSet" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  courier TEXT NOT NULL DEFAULT 'steadfast',
  label TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  mode TEXT NOT NULL DEFAULT 'production',
  "credentialsEnc" TEXT,
  "apiKeyEnc" TEXT,
  "secretKeyEnc" TEXT,
  "webhookSecretEnc" TEXT,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, courier, label)
);
CREATE TABLE "Dispatch" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT,
  courier TEXT NOT NULL,
  "consignmentId" TEXT,
  "credentialSetId" TEXT,
  status TEXT NOT NULL DEFAULT 'DISPATCHED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TYPE "WebhookAttemptOutcome" AS ENUM ('SUCCESS','AUTH_FAILED','AUTH_HEADER_MISSING','AUTH_FORMAT_INVALID','RATE_LIMITED','PAYLOAD_INVALID','ORDER_NOT_FOUND','PROCESSING_ERROR','SKIPPED','UNKNOWN_ERROR');
CREATE TYPE "WebhookAttemptStage" AS ENUM ('RATE_LIMIT','AUTH','PAYLOAD','ORDER_RESOLUTION','PROCESSING','RESPONSE');
CREATE TABLE "WebhookAttempt" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  courier TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "durationMs" INTEGER,
  method TEXT NOT NULL DEFAULT 'POST',
  path TEXT NOT NULL,
  "responseStatus" INTEGER,
  outcome "WebhookAttemptOutcome" NOT NULL DEFAULT 'UNKNOWN_ERROR',
  "failureStage" "WebhookAttemptStage",
  "correlationId" TEXT,
  "sourceIp" TEXT,
  "authResult" TEXT,
  "notificationType" TEXT,
  "consignmentId" TEXT,
  invoice TEXT,
  "courierEvent" TEXT,
  message TEXT,
  "isDuplicate" BOOLEAN NOT NULL DEFAULT false,
  "idempotencyKey" TEXT,
  UNIQUE (tenant_id, courier, "idempotencyKey")
);
CREATE TABLE "CourierWebhookEvent" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  id TEXT NOT NULL PRIMARY KEY,
  courier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  "dedupeKey" TEXT,
  "rawBody" TEXT NOT NULL,
  payload JSONB NOT NULL,
  "authResult" TEXT NOT NULL,
  "credentialSetId" TEXT,
  "correlationId" TEXT NOT NULL,
  "sourceIp" TEXT,
  "consignmentId" TEXT,
  invoice TEXT,
  "notificationType" TEXT,
  "attemptId" TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedAt" TIMESTAMP(3),
  "lockedBy" TEXT,
  "lastError" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  UNIQUE (tenant_id, courier, "dedupeKey")
);
CREATE INDEX "CourierWebhookEvent_claim_idx" ON "CourierWebhookEvent" (tenant_id, status, "nextAttemptAt");
CREATE INDEX "CourierWebhookEvent_consignment_idx" ON "CourierWebhookEvent" (tenant_id, courier, "consignmentId", "receivedAt");
CREATE INDEX "CourierWebhookEvent_received_idx" ON "CourierWebhookEvent" (tenant_id, "receivedAt");

GRANT USAGE ON SCHEMA public TO ecomate_app;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['User','InboxChannelConnection','InboxConversation','InboxMessage','InboxMessageReaction','InboxWebhookEvent','Product','ProductVariant','AttributeValue','ProductVariantAttributeValue','Media','CourierCredentials','CourierCredentialSet','Dispatch','WebhookAttempt','CourierWebhookEvent'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
`

// ---------------------------------------------------------------------------
// Provisioning
// ---------------------------------------------------------------------------

func provisionDatabase(t *testing.T) (adminDSN, appDSN string) {
	t.Helper()
	if dsn := os.Getenv("INBOX_TEST_PG_ADMIN_DSN"); dsn != "" {
		return provisionOnCluster(t, dsn)
	}
	binDir := findPGBin()
	if binDir == "" {
		t.Skip("no PostgreSQL available: set INBOX_TEST_PG_ADMIN_DSN or install PostgreSQL binaries (initdb not found in PATH or /usr/lib/postgresql/*/bin)")
	}
	return provisionThrowaway(t, binDir)
}

func provisionOnCluster(t *testing.T, baseDSN string) (string, string) {
	t.Helper()
	ctx := context.Background()
	cfg, err := pgx.ParseConfig(baseDSN)
	if err != nil {
		t.Fatalf("parse INBOX_TEST_PG_ADMIN_DSN: %v", err)
	}
	admin, err := pgx.Connect(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect INBOX_TEST_PG_ADMIN_DSN: %v", err)
	}
	defer func() { _ = admin.Close(ctx) }()
	if _, err := admin.Exec(ctx, `
		DO $$ BEGIN
		  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
		    CREATE ROLE ecomate_app LOGIN NOSUPERUSER NOBYPASSRLS;
		  END IF;
		END $$`); err != nil {
		t.Fatalf("create ecomate_app role: %v", err)
	}
	dbName := "inbox_test_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	if _, err := admin.Exec(ctx, `CREATE DATABASE `+dbName); err != nil {
		t.Fatalf("create scratch database: %v", err)
	}
	t.Cleanup(func() {
		conn, err := pgx.Connect(context.Background(), baseDSN)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close(context.Background()) }()
		_, _ = conn.Exec(context.Background(), `DROP DATABASE IF EXISTS `+dbName+` WITH (FORCE)`)
	})
	// Build the DSNs as strings — do NOT mutate a parsed ConnConfig
	// and call ConnString(): pgx returns the ORIGINAL connection
	// string from ConnString(), silently ignoring User/Database
	// mutations. That bug made AppDSN connect as the postgres
	// superuser to the shared postgres database (OpenPostgres
	// correctly refused the BYPASSRLS role, and parallel tests
	// collided on one schema) — Build #215.
	adminDSN := dsnFor(baseDSN, cfg, cfg.User, cfg.Password, dbName)
	appDSN := dsnFor(baseDSN, cfg, "ecomate_app", "", dbName)
	return adminDSN, appDSN
}

// dsnFor derives a DSN for user/database from the admin base DSN,
// preserving host, port and query parameters (sslmode etc.).
func dsnFor(baseDSN string, cfg *pgx.ConnConfig, user, password, database string) string {
	if u, err := url.Parse(baseDSN); err == nil &&
		(u.Scheme == "postgres" || u.Scheme == "postgresql") && u.Host != "" {
		if password != "" {
			u.User = url.UserPassword(user, password)
		} else {
			u.User = url.User(user)
		}
		u.Path = "/" + database
		return u.String()
	}
	// Keyword/value base DSN: rebuild a URL from the parsed fields.
	u := &url.URL{
		Scheme: "postgres",
		Host:   net.JoinHostPort(cfg.Host, strconv.Itoa(int(cfg.Port))),
		Path:   "/" + database,
	}
	if password != "" {
		u.User = url.UserPassword(user, password)
	} else {
		u.User = url.User(user)
	}
	if cfg.TLSConfig == nil {
		q := u.Query()
		q.Set("sslmode", "disable")
		u.RawQuery = q.Encode()
	}
	return u.String()
}

func findPGBin() string {
	if dir := os.Getenv("INBOX_TEST_PG_BIN"); dir != "" {
		if _, err := os.Stat(filepath.Join(dir, "initdb")); err == nil {
			return dir
		}
	}
	if path, err := exec.LookPath("initdb"); err == nil {
		return filepath.Dir(path)
	}
	// Same embedded dist the Node golden harness uses
	// (apps/backend/test/golden/embedded-pg.ts).
	if home, err := os.UserHomeDir(); err == nil {
		dir := filepath.Join(home, "workspace/ecomate-review/pg/dist/bin")
		if _, err := os.Stat(filepath.Join(dir, "initdb")); err == nil {
			return dir
		}
	}
	matches, _ := filepath.Glob("/usr/lib/postgresql/*/bin/initdb")
	if len(matches) == 0 {
		return ""
	}
	sort.Strings(matches)
	return filepath.Dir(matches[len(matches)-1])
}

// pgRunUser is the unprivileged user server processes drop to
// when tests run as root: postgres where it exists (CI/system
// installs), else nobody (this VM — same fallback as the Node
// golden harness). Empty when not root.
func pgRunUser() string {
	if os.Geteuid() != 0 {
		return ""
	}
	for _, user := range []string{"postgres", "nobody"} {
		if exec.Command("id", "-u", user).Run() == nil {
			return user
		}
	}
	return ""
}

// runPG runs a postgres binary, dropping privileges when the
// test process is root (the server refuses to run as root).
func runPG(binDir, name string, args ...string) *exec.Cmd {
	bin := filepath.Join(binDir, name)
	if user := pgRunUser(); user != "" {
		if _, err := exec.LookPath("runuser"); err == nil {
			return exec.Command("runuser", append([]string{"-u", user, "--", bin}, args...)...)
		}
	}
	return exec.Command(bin, args...)
}

func provisionThrowaway(t *testing.T, binDir string) (string, string) {
	t.Helper()
	// Cluster base under TempDir: the postgres user must traverse
	// into it, and $HOME is not traversable by postgres on this VM
	// (mkdir as postgres failed with permission denied).
	base := filepath.Join(os.TempDir(), "inbox-pgtest")
	if err := os.MkdirAll(base, 0o777); err != nil {
		t.Fatal(err)
	}
	// The postgres user must own its cluster directory, and this VM
	// denies chown even to root — so when running as root, let the
	// postgres user create the directory itself under the 0777 base.
	dir := filepath.Join(base, "cluster-"+strings.ReplaceAll(uuid.NewString()[:8], "-", ""))
	if user := pgRunUser(); user != "" {
		_ = os.Chmod(base, 0o777)
		if out, err := exec.Command("runuser", "-u", user, "--", "mkdir", "-p", dir).CombinedOutput(); err != nil {
			t.Fatalf("mkdir cluster dir as %s: %v: %s", user, err, out)
		}
		t.Cleanup(func() {
			_ = exec.Command("runuser", "-u", user, "--", "rm", "-rf", dir).Run()
		})
	} else {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
	}
	dataDir := filepath.Join(dir, "data")
	if out, err := runPG(binDir, "initdb", "-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8", "--no-sync").CombinedOutput(); err != nil {
		t.Fatalf("initdb: %v: %s", err, out)
	}
	port := freePort(t)
	logFile := filepath.Join(dir, "postgres.log")
	start := runPG(binDir, "pg_ctl", "-D", dataDir, "-l", logFile, "-w", "-t", "30",
		"-o", fmt.Sprintf("-p %d -k %s -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off", port, dir),
		"start")
	if out, err := start.CombinedOutput(); err != nil {
		logTail, _ := os.ReadFile(logFile)
		t.Fatalf("pg_ctl start: %v: %s\n%s", err, out, logTail)
	}
	t.Cleanup(func() {
		_ = runPG(binDir, "pg_ctl", "-D", dataDir, "-m", "immediate", "-w", "stop").Run()
	})

	adminDSN := fmt.Sprintf("postgres://postgres@127.0.0.1:%d/postgres?sslmode=disable", port)
	ctx := context.Background()
	var admin *pgx.Conn
	var err error
	deadline := time.Now().Add(30 * time.Second)
	for {
		admin, err = pgx.Connect(ctx, adminDSN)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("throwaway postgres never became ready: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	defer func() { _ = admin.Close(ctx) }()
	if _, err := admin.Exec(ctx, `CREATE ROLE ecomate_app LOGIN NOSUPERUSER NOBYPASSRLS`); err != nil {
		t.Fatalf("create ecomate_app role: %v", err)
	}
	if _, err := admin.Exec(ctx, `CREATE DATABASE inbox_test`); err != nil {
		t.Fatalf("create database: %v", err)
	}
	return fmt.Sprintf("postgres://postgres@127.0.0.1:%d/inbox_test?sslmode=disable", port),
		fmt.Sprintf("postgres://ecomate_app@127.0.0.1:%d/inbox_test?sslmode=disable", port)
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	return ln.Addr().(*net.TCPAddr).Port
}
