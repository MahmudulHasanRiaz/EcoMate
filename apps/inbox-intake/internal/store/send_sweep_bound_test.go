package store

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Packet56-D sweep-parameter bound fence (Node parity,
// flag OFF, Go 0 live): stuckDefaults mapped <=0 to the
// D4 300s/100 defaults here while Node took the params
// verbatim — explicit 0 relayed every fresh QUEUED row
// on Node (duplicate jobs for in-flight sends) yet
// relayed none at limit 0, and a negative limit threw a
// PG error that failed the leg every tick. Both engines
// also honored a tiny positive threshold (premature
// relay), a huge threshold (recovery wedged, counts
// silently 0), and a huge limit (bounded batch
// defeated). D4 fixed the stuck age at 300s and both
// callers pass exactly 300/100, so the threshold is now
// exactly D4 whatever the caller hands in and the batch
// is capped at StuckQueuedLimit; a smaller positive
// limit is honored.

func TestMemorySweepBound(t *testing.T) {
	s := NewMemoryStore()
	// Packet61-D: canonical-channel conversation fixtures.
	for _, tenant := range []string{"tenant-a", "tenant-b"} {
		s.conversations["conv-"+tenant] = &domain.Conversation{
			ID: "conv-" + tenant, TenantID: tenant,
			Channel: domain.ChannelWhatsApp, ExternalThreadID: "thread-1", ConnectionID: "conn-1", // Packet65-D canonical fixture
		}
	}
	ctx := context.Background()
	now := nowMS()
	seed := func(tenant, id string, ageSecs, attempts int, send *domain.SendStamp) {
		s.messages[id] = &domain.Message{
			ID: id, TenantID: tenant, ConversationID: "conv-" + tenant,
			Direction: domain.DirectionOutbound, Body: "hello", Status: domain.StatusQueued,
			Attempts:  attempts,
			CreatedAt: now.Add(-time.Duration(ageSecs) * time.Second),
			Send:      send,
		}
		s.order = append(s.order, id)
	}
	seed("tenant-a", "fresh", 10, 0, nil)
	seed("tenant-a", "stuck", 600, 1, nil)
	seed("tenant-a", "held", 600, 0, &domain.SendStamp{
		Actor:         domain.SendActor{Kind: domain.ActorAI},
		ApprovalState: domain.ApprovalPending})
	seed("tenant-a", "exhausted", 600, SendMaxAttempts, nil)
	seed("tenant-a", "fresh-held", 10, 0, &domain.SendStamp{
		ApprovalState: domain.ApprovalPending})
	seed("tenant-a", "fresh-exhausted", 10, SendMaxAttempts, nil)
	for i := 0; i < 105; i++ {
		seed("tenant-b", fmt.Sprintf("batch-%03d", i), 600+i, 0, nil)
	}
	// Every out-of-bound parameter pair resolves to the
	// D4 threshold + bounded batch: only the stuck row,
	// never the fresh in-flight row, never none, no error.
	for _, params := range [][2]int{
		{0, 0}, {-5, -1}, {1, 100000}, {1 << 40, 100000},
		{StuckQueuedSeconds, StuckQueuedLimit},
	} {
		rows, err := s.StuckQueued(ctx, "tenant-a", params[0], params[1])
		if err != nil || len(rows) != 1 || rows[0].ID != "stuck" {
			t.Fatalf("StuckQueued%v = %+v %v, want [stuck]", params, rows, err)
		}
	}
	for _, olderThan := range []int{0, -5, 1, 1 << 40} {
		if n, err := s.StuckExhaustedCount(ctx, "tenant-a", olderThan); err != nil || n != 1 {
			t.Fatalf("exhausted(%d) = %d %v, want 1", olderThan, n, err)
		}
		if n, err := s.StuckHeldApprovalCount(ctx, "tenant-a", olderThan); err != nil || n != 1 {
			t.Fatalf("held(%d) = %d %v, want 1", olderThan, n, err)
		}
	}
	// Batch cap: huge/zero limit returns exactly 100 of
	// 105 oldest-first; a smaller positive limit is honored.
	for _, limit := range []int{0, -1, 100000} {
		rows, err := s.StuckQueued(ctx, "tenant-b", 1, limit)
		if err != nil || len(rows) != StuckQueuedLimit ||
			rows[0].ID != "batch-104" {
			t.Fatalf("batch limit %d = %d rows %v, want 100 oldest-first",
				limit, len(rows), err)
		}
	}
	rows, err := s.StuckQueued(ctx, "tenant-b", StuckQueuedSeconds, 2)
	if err != nil || len(rows) != 2 {
		t.Fatalf("limit 2 = %d rows %v, want 2", len(rows), err)
	}
}

func TestPostgresSweepBound(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, stuckID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	freshID := seedQueuedExtra(t, s, c.TenantA, convID, "client-fresh")
	heldID := seedQueuedExtra(t, s, c.TenantA, convID, "client-held")
	exhaustedID := seedQueuedExtra(t, s, c.TenantA, convID, "client-exhausted")
	adminAge(t, c, c.TenantA, stuckID, 600, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, freshID, 10, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, heldID, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, exhaustedID, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminSetSendStamp(t, c, c.TenantA, heldID,
		`{"actor":{"kind":"ai"},"approvalState":"pending"}`)

	for _, params := range [][2]int{
		{0, 0}, {-5, -1}, {1, 100000}, {1 << 40, 100000},
		{StuckQueuedSeconds, StuckQueuedLimit},
	} {
		rows, err := s.StuckQueued(ctx, c.TenantA, params[0], params[1])
		if err != nil || len(rows) != 1 || rows[0].ID != stuckID {
			t.Fatalf("StuckQueued%v = %+v %v, want [stuck]", params, rows, err)
		}
	}
	for _, olderThan := range []int{0, -5, 1, 1 << 40} {
		if n, err := s.StuckExhaustedCount(ctx, c.TenantA, olderThan); err != nil || n != 1 {
			t.Fatalf("exhausted(%d) = %d %v, want 1", olderThan, n, err)
		}
		if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, olderThan); err != nil || n != 1 {
			t.Fatalf("held(%d) = %d %v, want 1", olderThan, n, err)
		}
	}

	// Batch cap on real PG: 105 stuck rows, huge limit
	// returns exactly the bounded 100 oldest-first.
	convB, firstB := seedQueuedSend(t, s, c.TenantB, pgtest.ConnMessengerB)
	adminAge(t, c, c.TenantB, firstB, 600, 0, "QUEUED", "OUTBOUND")
	// One admin INSERT for the rest (adminAge per row
	// would hold 104 admin connections to test end).
	admin := c.Admin(t)
	if _, err := admin.Exec(ctx,
		`SELECT set_config('app.tenant_id', $1, false)`, c.TenantB); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		INSERT INTO "InboxMessage"
			(tenant_id, id, "conversationId", direction, body, status,
			 attempts, "createdAt", "updatedAt")
		SELECT $1::uuid, 'batch-' || g, $2, 'OUTBOUND', 'reply',
			'QUEUED', 0,
			(now() AT TIME ZONE 'UTC') - make_interval(secs => 600 + g),
			(now() AT TIME ZONE 'UTC') - make_interval(secs => 600 + g)
		FROM generate_series(1, 104) AS g`, c.TenantB, convB); err != nil {
		t.Fatal(err)
	}
	rows, err := s.StuckQueued(ctx, c.TenantB, 1, 100000)
	if err != nil || len(rows) != StuckQueuedLimit {
		t.Fatalf("batch = %d rows %v, want 100", len(rows), err)
	}
	rows, err = s.StuckQueued(ctx, c.TenantB, StuckQueuedSeconds, 2)
	if err != nil || len(rows) != 2 {
		t.Fatalf("limit 2 = %d rows %v, want 2", len(rows), err)
	}

	// Sweep-selected row: 16 parallel claims -> exactly
	// 1 winner, attempts unburned; live lease then
	// excludes it from every sweep leg.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, stuckID,
				claimStamp(fmt.Sprintf("go:p56-w%d", i)))
			if err != nil {
				t.Errorf("race claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins, already := 0, 0
	for _, o := range outcomes {
		switch o {
		case ClaimWon:
			wins++
		case ClaimAlreadyClaimed:
			already++
		}
	}
	if wins != 1 || already != 15 {
		t.Fatalf("race wins=%d already=%d outcomes=%v", wins, already, outcomes)
	}
	rows, err = s.StuckQueued(ctx, c.TenantA, 0, 0)
	if err != nil || len(rows) != 0 {
		t.Fatalf("stuck after claim = %+v %v, want [] (live lease)", rows, err)
	}
}
