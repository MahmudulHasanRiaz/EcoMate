package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Integration tests against a real PostgreSQL with production-shaped
// FORCE RLS + guard trigger (see internal/pgtest). Each test gets a
// fresh cluster/database.

func openPG(t *testing.T, c *pgtest.Cluster) *PostgresStore {
	t.Helper()
	s, err := OpenPostgres(context.Background(), c.AppDSN, 16, nil)
	if err != nil {
		t.Fatalf("OpenPostgres: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func pgIngest(tenantID, connID, thread, mid string) IngestParams {
	return IngestParams{
		TenantID: tenantID, Channel: "MESSENGER", ConnectionID: connID,
		ExternalThreadID: thread, ExternalMessageID: mid,
		Body: "hello " + mid, ProviderEventID: "MESSENGER:" + mid,
	}
}

func TestPostgresTenantIsolation(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	res, err := s.IngestInbound(ctx, pgIngest(c.TenantA, pgtest.ConnMessengerA, "thread-a", "mid-a1"))
	if err != nil || res.Duplicate {
		t.Fatalf("ingest A = %+v %v", res, err)
	}
	convA := res.Conversation.ID

	// Cross-tenant reads see nothing.
	if _, err := s.GetConversation(ctx, c.TenantB, convA); !errors.Is(err, ErrNotFound) {
		t.Errorf("B GetConversation(A) = %v, want ErrNotFound", err)
	}
	if rows, _, err := s.MessagesAfter(ctx, c.TenantB, convA, "", false, 100); err != nil || len(rows) != 0 {
		t.Errorf("B MessagesAfter(A) = %d rows %v, want 0", len(rows), err)
	}
	if rows, _, err := s.MessagesAfter(ctx, c.TenantB, "", "", false, 100); err != nil || len(rows) != 0 {
		t.Errorf("B tenant-wide resume = %d rows %v, want 0", len(rows), err)
	}
	if _, applied, err := s.UpdateMessageStatus(ctx, c.TenantB, "mid-a1", "READ", nil); err != nil || applied {
		t.Errorf("B status update on A message = applied %v err %v", applied, err)
	}
	if name, err := s.StaffName(ctx, c.TenantB, pgtest.StaffA); err != nil || name != "Staff" {
		t.Errorf("B StaffName(A staff) = %q %v, want fallback", name, err)
	}
	if name, err := s.StaffName(ctx, c.TenantA, pgtest.StaffA); err != nil || name != "Ayesha Rahman" {
		t.Errorf("A StaffName = %q %v, want Ayesha Rahman", name, err)
	}

	// Cross-tenant writes fail: B cannot post into A's conversation,
	// and B cannot ingest against A's connection.
	if _, _, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: c.TenantB, ConversationID: convA, Direction: "OUTBOUND", Body: "intrusion",
	}); !errors.Is(err, ErrNotFound) {
		t.Errorf("B CreateMessage into A conversation = %v, want ErrNotFound", err)
	}
	if _, err := s.IngestInbound(ctx, pgIngest(c.TenantB, pgtest.ConnMessengerA, "thread-x", "mid-x1")); err == nil {
		t.Error("B ingest against A connection succeeded, want failure")
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantB); n != 0 {
		t.Errorf("failed cross-tenant ingest left %d ledger rows for B", n)
	}

	// Missing/invalid tenant fails closed before any query.
	if _, err := s.IngestInbound(ctx, pgIngest("", pgtest.ConnMessengerA, "t", "mid-none")); !errors.Is(err, ErrTenantRequired) {
		t.Errorf("missing tenant = %v", err)
	}
	if _, err := s.GetConversation(ctx, "not-a-uuid", convA); !errors.Is(err, ErrTenantRequired) {
		t.Errorf("invalid tenant = %v", err)
	}

	// Raw app connection with NO tenant GUC: RLS returns nothing and
	// the guard trigger rejects writes (production behaviour).
	app := c.App(t)
	var n int
	if err := app.QueryRow(ctx, `SELECT count(*) FROM "InboxMessage"`).Scan(&n); err != nil || n != 0 {
		t.Errorf("no-GUC select = %d rows err %v, want 0 rows", n, err)
	}
	if _, err := app.Exec(ctx, `
		INSERT INTO "InboxWebhookEvent" (id, provider, "eventId", payload)
		VALUES ('raw-1', 'MESSENGER', 'MESSENGER:raw-1', '{}'::jsonb)`); err == nil ||
		!strings.Contains(err.Error(), "tenant context missing") {
		t.Errorf("no-GUC insert err = %v, want tenant context missing", err)
	}
	// With tenant A's GUC, an explicit tenant_id=B is rewritten to A
	// by the guard trigger — it can never land in B.
	tx, err := app.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO "InboxWebhookEvent" (tenant_id, id, provider, "eventId", payload)
		VALUES ($1::uuid, 'raw-2', 'MESSENGER', 'MESSENGER:raw-2', '{}'::jsonb)`, c.TenantB); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE id = 'raw-2' AND tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("guard-rewritten row under A = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantB); n != 0 {
		t.Errorf("rows under B = %d, want 0", n)
	}
}

func TestPostgresDuplicateStorm(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	const storm = 32
	results := make([]IngestResult, storm)
	errs := make([]error, storm)
	var wg sync.WaitGroup
	for i := 0; i < storm; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = s.IngestInbound(ctx,
				pgIngest(c.TenantA, pgtest.ConnMessengerA, "thread-storm", "mid-storm"))
		}(i)
	}
	wg.Wait()
	stored := 0
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("storm ingest %d errored: %v (all must succeed; duplicates are not errors)", i, errs[i])
		}
		if !results[i].Duplicate {
			stored++
		}
	}
	if stored != 1 {
		t.Errorf("stored %d times, want exactly 1", stored)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE "externalMessageId" = 'mid-storm'`); n != 1 {
		t.Errorf("message rows = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE "eventId" = 'MESSENGER:mid-storm'`); n != 1 {
		t.Errorf("ledger rows = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT "unreadCount" FROM "InboxConversation" WHERE "externalThreadId" = 'thread-storm'`); n != 1 {
		t.Errorf("unreadCount = %d, want 1 (duplicates must not bump)", n)
	}
}

func TestPostgresCrashInjectionRollback(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	admin := c.Admin(t)

	// Crash injection: message insert raises mid-transaction, after
	// the ledger insert and conversation upsert have run.
	if _, err := admin.Exec(ctx, `
		CREATE OR REPLACE FUNCTION crash_inject() RETURNS trigger AS $$
		BEGIN
		  IF NEW."externalMessageId" = 'mid-crash' THEN
		    RAISE EXCEPTION 'simulated crash mid-ingest';
		  END IF;
		  RETURN NEW;
		END;
		$$ LANGUAGE plpgsql;
		CREATE TRIGGER crash_inject BEFORE INSERT ON "InboxMessage"
		  FOR EACH ROW EXECUTE FUNCTION crash_inject();`); err != nil {
		t.Fatal(err)
	}

	in := pgIngest(c.TenantA, pgtest.ConnMessengerA, "thread-crash", "mid-crash")
	if _, err := s.IngestInbound(ctx, in); err == nil {
		t.Fatal("crash-injected ingest succeeded, want error (handler answers 5xx)")
	}
	// Nothing may persist: no ledger-only row, no conversation, no
	// message. This is the exact Node message-loss window, closed.
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE "eventId" = 'MESSENGER:mid-crash'`); n != 0 {
		t.Errorf("ledger rows after crash = %d, want 0", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxConversation" WHERE "externalThreadId" = 'thread-crash'`); n != 0 {
		t.Errorf("conversations after crash = %d, want 0", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE "externalMessageId" = 'mid-crash'`); n != 0 {
		t.Errorf("messages after crash = %d, want 0", n)
	}

	// Provider retry after the crash: stored exactly once.
	if _, err := admin.Exec(ctx, `DROP TRIGGER crash_inject ON "InboxMessage"`); err != nil {
		t.Fatal(err)
	}
	res, err := s.IngestInbound(ctx, in)
	if err != nil || res.Duplicate {
		t.Fatalf("retry ingest = %+v %v, want stored", res, err)
	}
	if res, err = s.IngestInbound(ctx, in); err != nil || !res.Duplicate {
		t.Fatalf("second retry = %+v %v, want duplicate", res, err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE "externalMessageId" = 'mid-crash'`); n != 1 {
		t.Errorf("messages after retry = %d, want exactly 1", n)
	}
	if n := c.Count(t, `SELECT "unreadCount" FROM "InboxConversation" WHERE "externalThreadId" = 'thread-crash'`); n != 1 {
		t.Errorf("unreadCount after retry = %d, want 1", n)
	}
}

func TestPostgresHealLedgerWithoutMessage(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	// Pre-existing Node crash window: ledger row committed, message
	// never stored. The provider retry must heal, not dedupe away.
	admin := c.Admin(t)
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO "InboxWebhookEvent" (tenant_id, id, provider, "eventId", payload, "processedAt")
		VALUES ($1::uuid, 'ledger-heal', 'MESSENGER', 'MESSENGER:mid-heal',
			'{"externalMessageId":"mid-heal"}'::jsonb, now())`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	res, err := s.IngestInbound(ctx, pgIngest(c.TenantA, pgtest.ConnMessengerA, "thread-heal", "mid-heal"))
	if err != nil || res.Duplicate || res.Message == nil {
		t.Fatalf("heal ingest = %+v %v, want stored", res, err)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE "externalMessageId" = 'mid-heal'`); n != 1 {
		t.Errorf("healed messages = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE "eventId" = 'MESSENGER:mid-heal'`); n != 1 {
		t.Errorf("ledger rows = %d, want still 1", n)
	}
}

func TestPostgresSendStatusAndNames(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	// Inbound WhatsApp with customer name.
	in := IngestParams{
		TenantID: c.TenantA, Channel: "WHATSAPP", ConnectionID: pgtest.ConnWhatsAppA,
		ExternalThreadID: "8801711111111", ExternalMessageID: "wamid-in-1",
		Body: "hi", CustomerName: strPtr("Ana"), CustomerPhone: strPtr("+8801711111111"),
		ProviderEventID: "WHATSAPP:wamid-in-1",
	}
	res, err := s.IngestInbound(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	convID := res.Conversation.ID
	if res.Message.SenderName == nil || *res.Message.SenderName != "Ana" {
		t.Errorf("inbound senderName = %v, want Ana", res.Message.SenderName)
	}

	// Staff outbound with clientMessageId + attachment: metadata
	// jsonb packing, firstResponseAt, auto-assign, staff name.
	out := &domain.Message{
		TenantID: c.TenantA, ConversationID: convID, Direction: "OUTBOUND",
		Body: "reply", Status: "QUEUED", SenderUserID: strPtr(pgtest.StaffA),
		ExternalMessageID: strPtr("wamid-out-1"),
		ClientMessageID:   strPtr("client-abc12345"),
		Attachment:        &domain.Attachment{Kind: "image", URL: "/media/x.jpg"},
	}
	msg, created, err := s.CreateMessage(ctx, out)
	if err != nil || !created {
		t.Fatalf("create outbound = %v %v", created, err)
	}
	if msg.SenderName == nil || *msg.SenderName != "Ayesha Rahman" {
		t.Errorf("outbound senderName = %v, want Ayesha Rahman", msg.SenderName)
	}
	conv, err := s.GetConversation(ctx, c.TenantA, convID)
	if err != nil {
		t.Fatal(err)
	}
	if conv.UnreadCount != 1 {
		t.Errorf("unread after outbound = %d, want 1 (no bump)", conv.UnreadCount)
	}
	if conv.FirstResponseAt == nil || conv.AssignedToUserID == nil || *conv.AssignedToUserID != pgtest.StaffA {
		t.Errorf("firstResponse/auto-assign = %v / %v", conv.FirstResponseAt, conv.AssignedToUserID)
	}
	// Raw metadata row matches Node's packing (explicit nulls).
	admin := c.Admin(t)
	var metadata string
	if err := admin.QueryRow(ctx,
		`SELECT metadata::text FROM "InboxMessage" WHERE id = $1`, msg.ID).Scan(&metadata); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"clientMessageId": "client-abc12345"`, `"kind": "image"`, `"mimeType": null`} {
		if !strings.Contains(metadata, want) {
			t.Errorf("metadata %s missing %s", metadata, want)
		}
	}
	// Ledger payload NOT NULL shape.
	var payload string
	if err := admin.QueryRow(ctx,
		`SELECT payload::text FROM "InboxWebhookEvent" WHERE "eventId" = 'WHATSAPP:wamid-in-1'`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if payload != `{"externalMessageId": "wamid-in-1"}` {
		t.Errorf("ledger payload = %s", payload)
	}

	// Concurrent idempotent resends: one row, one created, same id.
	const sends = 16
	ids := make([]string, sends)
	createdFlags := make([]bool, sends)
	errs := make([]error, sends)
	var wg sync.WaitGroup
	for i := 0; i < sends; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			m, created, err := s.CreateMessage(ctx, &domain.Message{
				TenantID: c.TenantA, ConversationID: convID, Direction: "OUTBOUND",
				Body: "same", Status: "QUEUED", SenderUserID: strPtr(pgtest.StaffA),
				ClientMessageID: strPtr("client-storm-123"),
			})
			if m != nil {
				ids[i] = m.ID
			}
			createdFlags[i], errs[i] = created, err
		}(i)
	}
	wg.Wait()
	createdCount := 0
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("concurrent send %d: %v", i, errs[i])
		}
		if ids[i] != ids[0] {
			t.Errorf("send %d id %s != %s", i, ids[i], ids[0])
		}
		if createdFlags[i] {
			createdCount++
		}
	}
	if createdCount != 1 {
		t.Errorf("created %d times, want 1", createdCount)
	}

	// Monotonic status in SQL.
	if _, applied, err := s.UpdateMessageStatus(ctx, c.TenantA, "wamid-out-1", "DELIVERED", nil); err != nil || !applied {
		t.Fatalf("delivered = %v %v", applied, err)
	}
	if _, applied, _ := s.UpdateMessageStatus(ctx, c.TenantA, "wamid-out-1", "SENT", nil); applied {
		t.Error("stale SENT applied over DELIVERED")
	}
	updated, applied, err := s.UpdateMessageStatus(ctx, c.TenantA, "wamid-out-1", "FAILED", strPtr("provider error"))
	if err != nil || !applied || updated.Status != "FAILED" || updated.LastError == nil {
		t.Errorf("failed = %+v %v %v", updated, applied, err)
	}
	if updated.SenderName == nil || *updated.SenderName != "Ayesha Rahman" {
		t.Errorf("status senderName = %v", updated.SenderName)
	}

	// Resume: cursor + publicOnly + names.
	rows, next, err := s.MessagesAfter(ctx, c.TenantA, convID, "", true, 2)
	if err != nil || len(rows) != 2 || next == "" {
		t.Fatalf("resume page1 = %d rows next=%q err=%v", len(rows), next, err)
	}
	rows, next, err = s.MessagesAfter(ctx, c.TenantA, convID, next, true, 100)
	if err != nil || len(rows) != 1 || next != "" {
		t.Fatalf("resume page2 = %d rows next=%q err=%v", len(rows), next, err)
	}
}

func TestPostgresConcurrentDistinctIngestUnread(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	const n = 24
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = s.IngestInbound(ctx, pgIngest(c.TenantA, pgtest.ConnMessengerA,
				"thread-many", fmt.Sprintf("mid-many-%d", i)))
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("ingest %d: %v", i, err)
		}
	}
	if got := c.Count(t, `SELECT "unreadCount" FROM "InboxConversation" WHERE "externalThreadId" = 'thread-many'`); got != n {
		t.Errorf("unreadCount = %d, want %d (atomic increments)", got, n)
	}
	if got := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE "externalMessageId" LIKE 'mid-many-%'`); got != n {
		t.Errorf("messages = %d, want %d", got, n)
	}
}

func TestOpenPostgresRefusesBypassRole(t *testing.T) {
	c := pgtest.Provision(t)
	// Admin DSN is the superuser/owner — the exact misconfiguration
	// that would silently defeat FORCE RLS. Startup must refuse.
	if _, err := OpenPostgres(context.Background(), c.AdminDSN, 4, nil); err == nil ||
		!strings.Contains(err.Error(), "bypass row-level security") {
		t.Errorf("OpenPostgres(superuser) err = %v, want bypass refusal", err)
	}
}
