package store

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
	"github.com/google/uuid"
)

// seedCourierTenant inserts credentials/sets/dispatch for one
// tenant as admin under its GUC (guard trigger requires it).
func seedCourierTenant(t *testing.T, c *pgtest.Cluster, tenantID, legacySecret string) {
	t.Helper()
	ctx := context.Background()
	admin := c.Admin(t)
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
		t.Fatal(err)
	}
	stmts := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO "CourierCredentials" (tenant_id, id, courier, "webhookSecret", "pathaoIntegrationSecret")
		  VALUES ($1::uuid, $2, 'steadfast', $3, NULL)`,
			[]any{tenantID, "cred-sf-" + tenantID[:8], legacySecret}},
		{`INSERT INTO "CourierCredentials" (tenant_id, id, courier, "webhookSecret", "pathaoIntegrationSecret")
		  VALUES ($1::uuid, $2, 'pathao', 'pa-secret', 'pa-echo')`,
			[]any{tenantID, "cred-pa-" + tenantID[:8]}},
		{`INSERT INTO "CourierCredentialSet" (tenant_id, id, courier, label, "webhookSecretEnc", "isDefault")
		  VALUES ($1::uuid, $2, 'steadfast', 'main', 'enc-main', true)`,
			[]any{tenantID, "set-main-" + tenantID[:8]}},
		{`INSERT INTO "CourierCredentialSet" (tenant_id, id, courier, label, "webhookSecretEnc", "isDefault")
		  VALUES ($1::uuid, $2, 'steadfast', 'second', 'enc-second', false)`,
			[]any{tenantID, "set-second-" + tenantID[:8]}},
		{`INSERT INTO "Dispatch" (tenant_id, id, courier, "consignmentId", "credentialSetId")
		  VALUES ($1::uuid, $2, 'steadfast', 'SF1001', $3)`,
			[]any{tenantID, "dispatch-" + tenantID[:8], "set-second-" + tenantID[:8]}},
	}
	for _, stmt := range stmts {
		if _, err := tx.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed courier: %v", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

func courierEvent(tenantID string, dedupeKey *string) (courier.Event, courier.Attempt) {
	now := time.Now()
	attemptID := uuid.NewString()
	ev := courier.Event{
		ID: uuid.NewString(), TenantID: tenantID, Courier: courier.Steadfast,
		DedupeKey:  dedupeKey,
		RawBody:    []byte(`{"consignment_id":"SF1001","status":"delivered"}`),
		AuthResult: "MATCHED", CorrelationID: uuid.NewString(),
		SourceIP: "203.0.113.9", ConsignmentID: "SF1001",
		AttemptID: attemptID, ReceivedAt: now,
	}
	attempt := courier.Attempt{
		ID: attemptID, TenantID: tenantID, Courier: courier.Steadfast,
		Path: "/api/webhooks/courier/steadfast", CorrelationID: ev.CorrelationID,
		SourceIP: ev.SourceIP, AuthResult: "MATCHED", ConsignmentID: "SF1001",
		Outcome: courier.OutcomeUnknownError, ReceivedAt: now,
	}
	return ev, attempt
}

func TestPostgresCourierSecretsIsolation(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	seedCourierTenant(t, c, c.TenantA, "legacy-a")
	seedCourierTenant(t, c, c.TenantB, "legacy-b")

	secrets, err := s.LoadSecrets(ctx, c.TenantA, courier.Steadfast, "SF1001")
	if err != nil {
		t.Fatal(err)
	}
	if secrets.LegacyWebhookSecret == nil || *secrets.LegacyWebhookSecret != "legacy-a" {
		t.Errorf("legacy secret = %v, want tenant A's", secrets.LegacyWebhookSecret)
	}
	if len(secrets.Sets) != 2 {
		t.Fatalf("sets = %d, want 2", len(secrets.Sets))
	}
	if secrets.PreferredSetID == nil || *secrets.PreferredSetID != "set-second-"+c.TenantA[:8] {
		t.Errorf("preferred set = %v, want booking dispatch's set", secrets.PreferredSetID)
	}
	// Tenant B sees only its own rows.
	secretsB, err := s.LoadSecrets(ctx, c.TenantB, courier.Pathao, "")
	if err != nil {
		t.Fatal(err)
	}
	if secretsB.PathaoIntegrationSecret == nil || *secretsB.PathaoIntegrationSecret != "pa-echo" {
		t.Errorf("pathao echo secret = %v", secretsB.PathaoIntegrationSecret)
	}
	// Unconfigured courier: empty secrets, no error.
	none, err := s.LoadSecrets(ctx, c.TenantA, courier.RedX, "")
	if err != nil || none.LegacyWebhookSecret != nil {
		t.Errorf("redx secrets = %+v, %v", none, err)
	}
}

func TestPostgresCourierInsertDuplicateAndKeyless(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	key := "idem-1"

	ev, attempt := courierEvent(c.TenantA, &key)
	dup, err := s.InsertEvent(ctx, ev, attempt)
	if err != nil || dup {
		t.Fatalf("first insert dup=%v err=%v", dup, err)
	}
	ev2, attempt2 := courierEvent(c.TenantA, &key)
	dup, err = s.InsertEvent(ctx, ev2, attempt2)
	if err != nil || !dup {
		t.Fatalf("replay dup=%v err=%v, want duplicate", dup, err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "CourierWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("events = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "WebhookAttempt" WHERE tenant_id = $1::uuid AND "isDuplicate"`, c.TenantA); n != 1 {
		t.Errorf("duplicate attempts = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "WebhookAttempt" WHERE tenant_id = $1::uuid AND outcome = 'UNKNOWN_ERROR' AND "completedAt" IS NULL`, c.TenantA); n != 1 {
		t.Errorf("open attempts = %d, want 1 (consumer completes it)", n)
	}
	// Same key under another tenant is a different claim.
	evB, attemptB := courierEvent(c.TenantB, &key)
	if dup, err := s.InsertEvent(ctx, evB, attemptB); err != nil || dup {
		t.Fatalf("cross-tenant same key dup=%v err=%v", dup, err)
	}
	// Keyless identical deliveries never dedupe.
	for i := 0; i < 2; i++ {
		evK, attemptK := courierEvent(c.TenantA, nil)
		if dup, err := s.InsertEvent(ctx, evK, attemptK); err != nil || dup {
			t.Fatalf("keyless %d dup=%v err=%v", i, dup, err)
		}
	}
	if n := c.Count(t, `SELECT count(*) FROM "CourierWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantA); n != 3 {
		t.Errorf("tenant A events = %d, want 3", n)
	}
	// Payload jsonb + rawBody stored verbatim; status PENDING.
	admin := c.Admin(t)
	var status, raw string
	var payloadConsignment string
	err = admin.QueryRow(ctx, `
		SELECT status, "rawBody", payload->>'consignment_id'
		FROM "CourierWebhookEvent" WHERE id = $1`, ev.ID).Scan(&status, &raw, &payloadConsignment)
	if err != nil {
		t.Fatal(err)
	}
	if status != "PENDING" || payloadConsignment != "SF1001" || raw != string(ev.RawBody) {
		t.Errorf("stored event status=%q raw=%q payload consignment=%q", status, raw, payloadConsignment)
	}
}

func TestPostgresCourierDuplicateStorm(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	key := "storm-key"
	var wg sync.WaitGroup
	errs := make([]error, 24)
	dups := make([]bool, 24)
	for i := range errs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ev, attempt := courierEvent(c.TenantA, &key)
			dups[i], errs[i] = s.InsertEvent(ctx, ev, attempt)
		}(i)
	}
	wg.Wait()
	accepted := 0
	for i := range errs {
		if errs[i] != nil {
			t.Errorf("storm %d: %v", i, errs[i])
		}
		if !dups[i] {
			accepted++
		}
	}
	if accepted != 1 {
		t.Errorf("accepted = %d, want exactly 1", accepted)
	}
	if n := c.Count(t, `SELECT count(*) FROM "CourierWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("events = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "WebhookAttempt" WHERE tenant_id = $1::uuid`, c.TenantA); n != 24 {
		t.Errorf("attempts = %d, want 24 (1 open + 23 duplicate)", n)
	}
}

func TestPostgresCourierInsertAtomicityAndRLS(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	// Invalid jsonb payload fails the event insert; the attempt
	// row from the same transaction must roll back with it.
	ev, attempt := courierEvent(c.TenantA, nil)
	ev.RawBody = []byte(`not json`)
	if _, err := s.InsertEvent(ctx, ev, attempt); err == nil {
		t.Fatal("invalid payload insert succeeded")
	}
	if n := c.Count(t, `SELECT count(*) FROM "WebhookAttempt" WHERE id = $1`, attempt.ID); n != 0 {
		t.Errorf("attempt survived rolled-back insert: %d", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "CourierWebhookEvent" WHERE id = $1`, ev.ID); n != 0 {
		t.Errorf("event survived failed insert: %d", n)
	}

	// No tenant GUC: RLS hides every courier row from ecomate_app.
	ev2, attempt2 := courierEvent(c.TenantA, nil)
	if _, err := s.InsertEvent(ctx, ev2, attempt2); err != nil {
		t.Fatal(err)
	}
	app := c.App(t)
	for _, table := range []string{"CourierWebhookEvent", "WebhookAttempt", "CourierCredentials"} {
		var n int
		if err := app.QueryRow(ctx, fmt.Sprintf(`SELECT count(*) FROM %q`, table)).Scan(&n); err != nil {
			t.Fatalf("no-GUC count %s: %v", table, err)
		}
		if n != 0 {
			t.Errorf("no-GUC %s rows = %d, want 0", table, n)
		}
	}
	// RecordAttempt round-trip (auth-failure diagnostics).
	now := time.Now()
	status := 401
	rec := courier.Attempt{
		ID: uuid.NewString(), TenantID: c.TenantA, Courier: courier.Carrybee,
		Path: "/api/webhooks/courier/carrybee", CorrelationID: uuid.NewString(),
		Outcome: courier.OutcomeAuthFailed, FailureStage: courier.StageAuth,
		ResponseStatus: &status, ReceivedAt: now, CompletedAt: &now,
	}
	if err := s.RecordAttempt(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "WebhookAttempt" WHERE id = $1 AND outcome = 'AUTH_FAILED'`, rec.ID); n != 1 {
		t.Errorf("recorded attempt rows = %d", n)
	}
}
