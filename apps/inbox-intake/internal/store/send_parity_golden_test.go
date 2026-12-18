package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Packet41-D Go standalone parity golden (prep, flag OFF, Go
// still 0 live traffic): the Node claim closure
// (inbox-claim-outbox-drizzle.repository.ts, packet37-A/B/38-D)
// and this Go store share ONE metadata.send contract on the
// QUEUED row. These tests seed the exact stamp shapes Node
// writes — explicit nulls, keyed + legacy string parts,
// unknown future keys — and prove Go claim/progress/terminal
// transitions preserve/resume/fence identically on real
// Postgres (FORCE RLS, ecomate_app role). Mirrors the Node
// golden: 16 parallel claims -> 1, expired-lease reclaim +
// stale-owner fencing, cross-tenant not_found, no SENDING
// state (D5). Run: go test ./internal/store/ -run Parity

func adminSetSendStamp(t *testing.T, c *pgtest.Cluster, tenantID, msgID, stampJSON string) {
	t.Helper()
	ctx := context.Background()
	admin := c.Admin(t)
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage"
		SET metadata = COALESCE(metadata, '{}'::jsonb) ||
			jsonb_build_object('send', $3::jsonb)
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, msgID, stampJSON); err != nil {
		t.Fatal(err)
	}
}

func rawSendStamp(t *testing.T, c *pgtest.Cluster, tenantID, msgID string) (map[string]json.RawMessage, string) {
	t.Helper()
	admin := c.Admin(t)
	var raw []byte
	var status string
	if err := admin.QueryRow(context.Background(), `
		SELECT metadata -> 'send', status FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, msgID).Scan(&raw, &status); err != nil {
		t.Fatal(err)
	}
	var stamp map[string]json.RawMessage
	if err := json.Unmarshal(raw, &stamp); err != nil {
		t.Fatalf("stamp decode %s: %v", raw, err)
	}
	return stamp, status
}

func stampCleared(stamp map[string]json.RawMessage, key string) bool {
	v, ok := stamp[key]
	return !ok || string(v) == "null"
}

// Node retry-release stamp (claimOwner/claimUntil/nextAttemptAt
// explicit nulls, reason kept, keyed record + legacy string
// part) plus an unknown future key: Go claim must preserve
// actor/approval/parts/unknown, clear reason/nextAttemptAt
// (Node claim deletes them), and resume after part 0.
func TestPostgresSendParityNodeStampClaim(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	_, msgID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	adminSetSendStamp(t, c, c.TenantA, msgID, fmt.Sprintf(`{
		"v":1,"idempotencyKey":"inbox-send-%s",
		"actor":{"kind":"staff","userId":"staff-a-1"},
		"approvalState":"approved",
		"claimOwner":null,"claimUntil":null,
		"parts":[{"index":0,"externalId":"e0","key":"text:0"},"attachment"],
		"reason":"boom","nextAttemptAt":null,
		"futureField":{"x":1}}`, msgID))

	// Empty caller actor/approval: prev stamp wins (Node parity).
	sendCtx, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, ClaimStamp{
		Owner: "go:w1", LeaseUntil: time.Now().Add(2 * time.Minute).UTC(),
	})
	if err != nil || outcome != ClaimWon {
		t.Fatalf("claim = %s %v", outcome, err)
	}
	stamp := sendCtx.Message.Send
	if stamp == nil || stamp.Actor.Kind != domain.ActorStaff ||
		stamp.Actor.UserID == nil || *stamp.Actor.UserID != "staff-a-1" ||
		stamp.ApprovalState != domain.ApprovalApproved {
		t.Fatalf("actor/approval not preserved: %+v", stamp)
	}
	if got := stamp.PartsDone(); got != 1 {
		t.Fatalf("PartsDone = %d, want 1 (index 0; legacy ignored)", got)
	}
	if stamp.ClaimUntil == nil {
		t.Fatal("claimUntil missing")
	}
	if d := time.Until(*stamp.ClaimUntil); d < 100*time.Second || d > 125*time.Second {
		t.Fatalf("lease = %v from now, want ~120s DB-clock", d)
	}
	raw, status := rawSendStamp(t, c, c.TenantA, msgID)
	if status != domain.StatusQueued {
		t.Fatalf("status while claimed = %s, want QUEUED (D5, no SENDING)", status)
	}
	if !stampCleared(raw, "reason") || !stampCleared(raw, "nextAttemptAt") {
		t.Fatalf("claim must clear reason/nextAttemptAt: %s", raw)
	}
	if string(raw["futureField"]) != `{"x": 1}` {
		t.Fatalf("unknown stamp key dropped on claim: %s", raw["futureField"])
	}

	if err := s.RecordSendPart(ctx, c.TenantA, msgID, "go:w1", 1, "e1",
		time.Now().Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	raw, _ = rawSendStamp(t, c, c.TenantA, msgID)
	parts := string(raw["parts"])
	for _, want := range []string{`"key": "text:0"`, `"attachment"`, `"index": 1`, `"externalId": "e1"`} {
		if !strings.Contains(parts, want) {
			t.Fatalf("parts lost %s: %s", want, parts)
		}
	}
	if string(raw["futureField"]) != `{"x": 1}` {
		t.Fatal("unknown stamp key dropped on progress")
	}

	final, applied, err := s.CompleteSend(ctx, c.TenantA, msgID, "go:w1", "e1")
	if err != nil || !applied {
		t.Fatalf("complete = %v %v", applied, err)
	}
	if final.Status != domain.StatusSent || final.Attempts != 1 {
		t.Fatalf("final = %s attempts %d", final.Status, final.Attempts)
	}
	raw, _ = rawSendStamp(t, c, c.TenantA, msgID)
	if !stampCleared(raw, "claimOwner") || !stampCleared(raw, "claimUntil") ||
		string(raw["outcome"]) != `"sent"` || string(raw["futureField"]) != `{"x": 1}` {
		t.Fatalf("terminal stamp wrong: %v", raw)
	}
}

// 16 parallel claims -> exactly 1 (Node golden parity);
// expired lease reclaimable; the stale owner is fenced out
// of every ledger write and cannot count an attempt.
func TestPostgresSendParity16ParallelAndStaleOwner(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	_, msgID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)

	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID,
				claimStamp(fmt.Sprintf("go:w%d", i)))
			if err != nil {
				t.Errorf("claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins, winner := 0, ""
	for i, o := range outcomes {
		switch o {
		case ClaimWon:
			wins++
			winner = fmt.Sprintf("go:w%d", i)
		case ClaimAlreadyClaimed:
		default:
			t.Errorf("loser outcome = %s", o)
		}
	}
	if wins != 1 {
		t.Fatalf("claim wins = %d, want exactly 1", wins)
	}

	// Expire the winner's lease on the DB clock, reclaim.
	admin := c.Admin(t)
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage" SET metadata = jsonb_set(metadata,
			'{send,claimUntil}', to_jsonb(now() - interval '1 second'))
		WHERE tenant_id = $1::uuid AND id = $2`, c.TenantA, msgID); err != nil {
		t.Fatal(err)
	}
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp("go:new")); err != nil || outcome != ClaimWon {
		t.Fatalf("reclaim after expiry = %s %v", outcome, err)
	}

	// Stale owner fenced everywhere; attempts untouched.
	if err := s.RecordSendPart(ctx, c.TenantA, msgID, winner, 0, "stale",
		time.Now().Add(2*time.Minute)); err == nil {
		t.Error("stale owner recorded a part")
	}
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, msgID, winner, "stale"); err != nil || applied {
		t.Errorf("stale complete applied=%v err=%v", applied, err)
	}
	if _, applied, err := s.FailSend(ctx, c.TenantA, msgID, winner, "stale", true); err != nil || applied {
		t.Errorf("stale fail applied=%v err=%v", applied, err)
	}
	if err := s.ReleaseSendForRetry(ctx, c.TenantA, msgID, winner, "stale",
		time.Now().Add(time.Second)); err == nil {
		t.Error("stale owner released for retry")
	}
	final, applied, err := s.CompleteSend(ctx, c.TenantA, msgID, "go:new", "e-final")
	if err != nil || !applied {
		t.Fatalf("new owner complete = %v %v", applied, err)
	}
	if final.Attempts != 1 {
		t.Fatalf("attempts = %d, want 1 (stale writes counted none)", final.Attempts)
	}
}

// No prior stamp + empty caller actor/approval: Node defaults
// (staff sender, approved), never {"kind":""}. Cross-tenant
// claim/complete see nothing (no existence leak).
func TestPostgresSendParityDefaultsAndCrossTenant(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	_, msgID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	admin := c.Admin(t)
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage" SET "senderUserId" = $3
		WHERE tenant_id = $1::uuid AND id = $2`, c.TenantA, msgID, pgtest.StaffA); err != nil {
		t.Fatal(err)
	}

	if _, outcome, err := s.ClaimSend(ctx, c.TenantB, msgID, claimStamp("go:b")); err != nil || outcome != ClaimNotFound {
		t.Fatalf("cross-tenant claim = %s %v", outcome, err)
	}
	sendCtx, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, ClaimStamp{
		Owner: "go:w1", LeaseUntil: time.Now().Add(2 * time.Minute).UTC(),
	})
	if err != nil || outcome != ClaimWon {
		t.Fatalf("claim = %s %v", outcome, err)
	}
	stamp := sendCtx.Message.Send
	if stamp.Actor.Kind != domain.ActorStaff || stamp.Actor.UserID == nil ||
		*stamp.Actor.UserID != pgtest.StaffA || stamp.ApprovalState != domain.ApprovalApproved {
		t.Fatalf("defaults wrong: %+v", stamp)
	}
	if _, applied, err := s.CompleteSend(ctx, c.TenantB, msgID, "go:w1", "x"); err != nil || applied {
		t.Errorf("cross-tenant complete applied=%v err=%v", applied, err)
	}
}
