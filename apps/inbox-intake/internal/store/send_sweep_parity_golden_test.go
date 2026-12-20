package store

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// Packet42-D Go sweep parity golden (prep, flag OFF, Go 0
// live): D4 stuck-QUEUED legs + exhausted markFailed mirror
// the Node claim closure SQL on real Postgres (FORCE RLS).
// Exactly-once: 16 parallel claims on a sweep-selected row
// -> 1 winner; 16 parallel markFailed -> 1 applied. Live
// claim excludes from sweep and fences markFailed; expired
// DB-clock lease re-enters the sweep. Run:
// go test ./internal/store/ -run SweepParity

// nearStampTime is an in-horizon future stamp time
// (Packet57-D: 2999 is beyond the stamp-time horizon and
// no longer reads as a live lease / deferral).
func nearStampTime() string {
	return time.Now().UTC().Add(time.Minute).Format(time.RFC3339)
}

func seedQueuedExtra(t *testing.T, s *PostgresStore, tenantID, convID, clientID string) string {
	t.Helper()
	msg, created, err := s.CreateMessage(context.Background(), &domain.Message{
		TenantID: tenantID, ConversationID: convID,
		Direction: domain.DirectionOutbound, Body: "reply",
		Status: domain.StatusQueued, ClientMessageID: &clientID,
	})
	if err != nil || !created {
		t.Fatalf("seed extra = %v created=%v", err, created)
	}
	return msg.ID
}

// adminAge backdates createdAt on the DB clock and sets
// attempts/status/direction for one row.
func adminAge(t *testing.T, c *pgtest.Cluster, tenantID, msgID string, ageSecs, attempts int, status, direction string) {
	t.Helper()
	admin := c.Admin(t)
	ctx := context.Background()
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage" SET
			"createdAt" = (now() AT TIME ZONE 'UTC') - make_interval(secs => $3),
			attempts = $4, status = $5, direction = $6
		WHERE tenant_id = $1::uuid AND id = $2`,
		tenantID, msgID, ageSecs, attempts, status, direction); err != nil {
		t.Fatal(err)
	}
}

func TestPostgresSendSweepParity(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, stuckA := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	expiredB := seedQueuedExtra(t, s, c.TenantA, convID, "client-b")
	liveC := seedQueuedExtra(t, s, c.TenantA, convID, "client-c")
	exhaustedD := seedQueuedExtra(t, s, c.TenantA, convID, "client-d")
	freshE := seedQueuedExtra(t, s, c.TenantA, convID, "client-e")
	sentF := seedQueuedExtra(t, s, c.TenantA, convID, "client-f")
	inboundG := seedQueuedExtra(t, s, c.TenantA, convID, "client-g")
	_, stuckTenantB := seedQueuedSend(t, s, c.TenantB, pgtest.ConnMessengerB)

	adminAge(t, c, c.TenantA, stuckA, 600, 2, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, expiredB, 900, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, liveC, 600, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, exhaustedD, 600, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, freshE, 60, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, sentF, 600, 1, "SENT", "OUTBOUND")
	adminAge(t, c, c.TenantA, inboundG, 600, 0, "QUEUED", "INBOUND")
	adminAge(t, c, c.TenantB, stuckTenantB, 600, 0, "QUEUED", "OUTBOUND")
	// Expired DB-clock lease + parts/unknown keys (Node stamp).
	adminSetSendStamp(t, c, c.TenantA, expiredB, fmt.Sprintf(`{
		"v":1,"idempotencyKey":"inbox-send-%s",
		"actor":{"kind":"staff","userId":"staff-a-1"},
		"approvalState":"approved","claimOwner":"go:dead",
		"claimUntil":"2000-01-01T00:00:00.000Z",
		"parts":[{"index":0,"externalId":"e0"}],
		"futureField":{"x":1}}`, expiredB))
	adminSetSendStamp(t, c, c.TenantA, liveC, fmt.Sprintf(`{
		"v":1,"claimOwner":"node:live",
		"claimUntil":%q,"parts":[]}`, nearStampTime()))

	rows, err := s.StuckQueued(ctx, c.TenantA, 0, 0) // defaults 300s/100
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].ID != expiredB || rows[1].ID != stuckA {
		t.Fatalf("stuck = %+v, want [expiredB stuckA] oldest first", rows)
	}
	// Packet44-D: stamp actor/approval surfaced verbatim;
	// never-claimed row carries empty stamp fields.
	if rows[0].ActorKind != "staff" || rows[0].ActorUserID == nil ||
		*rows[0].ActorUserID != "staff-a-1" || rows[0].ApprovalState != "approved" {
		t.Fatalf("expiredB stamp fields = %+v", rows[0])
	}
	if rows[1].ActorKind != "" || rows[1].ApprovalState != "" {
		t.Fatalf("stuckA stamp fields = %+v, want empty", rows[1])
	}
	if rows[1].Attempts != 2 || rows[1].AgeSeconds < 590 || rows[1].AgeSeconds > 660 {
		t.Fatalf("stuckA row = %+v", rows[1])
	}
	limited, err := s.StuckQueued(ctx, c.TenantA, StuckQueuedSeconds, 1)
	if err != nil || len(limited) != 1 || limited[0].ID != expiredB {
		t.Fatalf("limited = %+v %v", limited, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, 0); err != nil || n != 1 {
		t.Fatalf("exhausted = %d %v, want 1", n, err)
	}
	// Tenant isolation: B sees only its own row.
	rowsB, err := s.StuckQueued(ctx, c.TenantB, 0, 0)
	if err != nil || len(rowsB) != 1 || rowsB[0].ID != stuckTenantB {
		t.Fatalf("tenant B stuck = %+v %v", rowsB, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantB, stuckA, "x", false); err != nil || applied {
		t.Fatalf("cross-tenant markFailed applied=%v err=%v", applied, err)
	}

	// Sweep-selected row: 16 parallel claims -> exactly 1.
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, stuckA,
				claimStamp(fmt.Sprintf("go:s%d", i)))
			if err != nil {
				t.Errorf("claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins := 0
	for _, o := range outcomes {
		if o == ClaimWon {
			wins++
		} else if o != ClaimAlreadyClaimed {
			t.Errorf("loser outcome = %s", o)
		}
	}
	if wins != 1 {
		t.Fatalf("claim wins = %d, want exactly 1", wins)
	}
	// Live claim: out of sweep, markFailed fenced.
	rows, err = s.StuckQueued(ctx, c.TenantA, 0, 0)
	if err != nil || len(rows) != 1 || rows[0].ID != expiredB {
		t.Fatalf("stuck under live claim = %+v %v", rows, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, stuckA, "stale job", false); err != nil || applied {
		t.Fatalf("markFailed under live claim applied=%v err=%v", applied, err)
	}

	// Lease expires on DB clock -> back in sweep; then 16
	// parallel markFailed -> exactly 1 applied.
	admin := c.Admin(t)
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxMessage" SET metadata = jsonb_set(metadata,
			'{send,claimUntil}', to_jsonb(now() - interval '1 second'))
		WHERE tenant_id = $1::uuid AND id = $2`, c.TenantA, stuckA); err != nil {
		t.Fatal(err)
	}
	rows, err = s.StuckQueued(ctx, c.TenantA, 0, 0)
	if err != nil || len(rows) != 2 {
		t.Fatalf("stuck after lease expiry = %+v %v", rows, err)
	}
	appliedCount := make([]bool, 16)
	for i := range appliedCount {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			applied, err := s.MarkSendFailed(ctx, c.TenantA, stuckA, "exhausted", false)
			if err != nil {
				t.Errorf("markFailed %d: %v", i, err)
			}
			appliedCount[i] = applied
		}(i)
	}
	wg.Wait()
	appliedN := 0
	for _, a := range appliedCount {
		if a {
			appliedN++
		}
	}
	if appliedN != 1 {
		t.Fatalf("markFailed applied = %d, want exactly 1", appliedN)
	}
	raw, status := rawSendStamp(t, c, c.TenantA, stuckA)
	if status != domain.StatusFailed || string(raw["outcome"]) != `"failed"` ||
		string(raw["reason"]) != `"exhausted"` ||
		!stampCleared(raw, "claimOwner") || !stampCleared(raw, "claimUntil") {
		t.Fatalf("terminal stamp = %s %v", status, raw)
	}

	// Exhausted leg counts the attempt once; repeat is a no-op.
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, exhaustedD, "budget", true); err != nil || !applied {
		t.Fatalf("exhausted markFailed applied=%v err=%v", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, exhaustedD, "budget", true); err != nil || applied {
		t.Fatalf("repeat markFailed applied=%v err=%v", applied, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantA, 0); err != nil || n != 0 {
		t.Fatalf("exhausted after markFailed = %d %v", n, err)
	}
	// Stamp merge preserves parts/unknown keys (Node parity).
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, expiredB, "dead lease", false); err != nil || !applied {
		t.Fatalf("expiredB markFailed applied=%v err=%v", applied, err)
	}
	raw, _ = rawSendStamp(t, c, c.TenantA, expiredB)
	if !strings.Contains(string(raw["parts"]), `"externalId": "e0"`) ||
		string(raw["futureField"]) != `{"x": 1}` {
		t.Fatalf("stamp merge lost parts/unknown: %v", raw)
	}

	// Packet46-D eligibility on tenant B (stuckTenantB, 600s,
	// recoverable): held rows are OLDEST and must not starve
	// the bounded batch; future nextAttemptAt defers; past
	// and malformed nextAttemptAt stay sweepable (malformed
	// must not cast-poison the tenant query).
	convB := ""
	if err := c.Admin(t).QueryRow(ctx, `
		SELECT "conversationId" FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND id = $2`,
		c.TenantB, stuckTenantB).Scan(&convB); err != nil {
		t.Fatal(err)
	}
	heldOld := seedQueuedExtra(t, s, c.TenantB, convB, "client-held-1")
	heldOld2 := seedQueuedExtra(t, s, c.TenantB, convB, "client-held-2")
	deferred := seedQueuedExtra(t, s, c.TenantB, convB, "client-deferred")
	deferralPast := seedQueuedExtra(t, s, c.TenantB, convB, "client-deferral-past")
	deferralBad := seedQueuedExtra(t, s, c.TenantB, convB, "client-deferral-bad")
	adminAge(t, c, c.TenantB, heldOld, 7200, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, heldOld2, 7100, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, deferred, 7000, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, deferralPast, 800, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, deferralBad, 700, 1, "QUEUED", "OUTBOUND")
	adminSetSendStamp(t, c, c.TenantB, heldOld,
		`{"actor":{"kind":"ai"},"approvalState":"pending"}`)
	adminSetSendStamp(t, c, c.TenantB, heldOld2,
		`{"actor":{"kind":"ai"},"approvalState":"rejected"}`)
	adminSetSendStamp(t, c, c.TenantB, deferred,
		fmt.Sprintf(`{"approvalState":"approved","nextAttemptAt":%q}`, nearStampTime()))
	adminSetSendStamp(t, c, c.TenantB, deferralPast,
		`{"approvalState":"approved","nextAttemptAt":"2000-01-01T00:00:00.000Z"}`)
	adminSetSendStamp(t, c, c.TenantB, deferralBad,
		`{"approvalState":"approved","nextAttemptAt":"not-a-date"}`)

	batch, err := s.StuckQueued(ctx, c.TenantB, StuckQueuedSeconds, 2)
	if err != nil || len(batch) != 2 ||
		batch[0].ID != deferralPast || batch[1].ID != deferralBad {
		t.Fatalf("eligibility batch = %+v %v, want [past bad] (held/deferred excluded)", batch, err)
	}
	all, err := s.StuckQueued(ctx, c.TenantB, 0, 0)
	if err != nil || len(all) != 3 || all[2].ID != stuckTenantB {
		t.Fatalf("eligibility all = %+v %v, want 3 recoverable", all, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantB, 0); err != nil || n != 2 {
		t.Fatalf("held B = %d %v, want 2", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, 0); err != nil || n != 0 {
		t.Fatalf("held A = %d %v, want 0 (tenant isolation)", n, err)
	}

	// Packet47-D malformed stamp times (tenant B): a
	// garbage/non-string claimUntil is not a live lease —
	// sweepable, claimable, markFailed-able — and must not
	// cast-poison the tenant legs; a valid future lease
	// still fences. Tenant B stuck before: deferralPast
	// (800s), deferralBad (700s), stuckTenantB (600s).
	badClaim := seedQueuedExtra(t, s, c.TenantB, convB, "client-bad-claim")
	badClaimNum := seedQueuedExtra(t, s, c.TenantB, convB, "client-bad-claim-num")
	liveValid := seedQueuedExtra(t, s, c.TenantB, convB, "client-live-valid")
	exhaustedBad := seedQueuedExtra(t, s, c.TenantB, convB, "client-exhausted-bad")
	adminAge(t, c, c.TenantB, badClaim, 900, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, badClaimNum, 850, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, liveValid, 3600, 1, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantB, exhaustedBad, 500, SendMaxAttempts, "QUEUED", "OUTBOUND")
	adminSetSendStamp(t, c, c.TenantB, badClaim,
		`{"approvalState":"approved","claimOwner":"node:dead","claimUntil":"not-a-date","nextAttemptAt":"garbage","updatedAt":""}`)
	adminSetSendStamp(t, c, c.TenantB, badClaimNum,
		`{"approvalState":"approved","claimOwner":"node:dead","claimUntil":12345}`)
	adminSetSendStamp(t, c, c.TenantB, liveValid,
		fmt.Sprintf(`{"approvalState":"approved","claimOwner":"node:live","claimUntil":%q}`, nearStampTime()))
	adminSetSendStamp(t, c, c.TenantB, exhaustedBad,
		`{"approvalState":"approved","claimOwner":"node:dead","claimUntil":""}`)

	rowsB, err = s.StuckQueued(ctx, c.TenantB, 0, 0)
	if err != nil || len(rowsB) != 5 ||
		rowsB[0].ID != badClaim || rowsB[1].ID != badClaimNum ||
		rowsB[2].ID != deferralPast || rowsB[3].ID != deferralBad ||
		rowsB[4].ID != stuckTenantB {
		t.Fatalf("malformed-time stuck = %+v %v, want [badClaim badClaimNum past bad stuck] (live/exhausted excluded)", rowsB, err)
	}
	if n, err := s.StuckExhaustedCount(ctx, c.TenantB, 0); err != nil || n != 1 {
		t.Fatalf("exhausted B = %d %v, want 1 (malformed claimUntil counts, no cast poison)", n, err)
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantB, 0); err != nil || n != 2 {
		t.Fatalf("held B after = %d %v, want 2", n, err)
	}

	// 16 parallel claims on the malformed-stamp row -> 1
	// winner (decode + SQL fence both tolerate), stamp healed.
	outcomes = make([]ClaimOutcome, 16)
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantB, badClaim,
				claimStamp(fmt.Sprintf("go:p47-%d", i)))
			if err != nil {
				t.Errorf("p47 claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins = 0
	for _, o := range outcomes {
		if o == ClaimWon {
			wins++
		} else if o != ClaimAlreadyClaimed {
			t.Errorf("p47 loser outcome = %s", o)
		}
	}
	if wins != 1 {
		t.Fatalf("p47 claim wins = %d, want exactly 1", wins)
	}
	// Malformed nextAttemptAt row (Packet46 sweepable) is
	// claimable in Go too — no decode wedge.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantB, deferralBad,
		claimStamp("go:p47-bad-deferral")); err != nil || outcome != ClaimWon {
		t.Fatalf("claim deferralBad = %s %v, want claimed", outcome, err)
	}
	// markFailed (owner=null leg) flips a malformed-lease
	// row, still fences the valid live lease.
	if applied, err := s.MarkSendFailed(ctx, c.TenantB, badClaimNum, "dead stamp", false); err != nil || !applied {
		t.Fatalf("markFailed badClaimNum applied=%v err=%v", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantB, liveValid, "stale", false); err != nil || applied {
		t.Fatalf("markFailed liveValid applied=%v err=%v, want fenced", applied, err)
	}
}

// Packet48-D malformed-stamp-SHAPE parity (Node
// packet48d golden identical semantics): non-object send,
// numeric claimOwner, object/number approvalState,
// numeric nextAttemptAt, junk actor. Malformed = absent,
// except present-but-malformed approval = held. Claim
// heals instead of decode-wedging; 16 claims -> 1 winner.
func TestPostgresSendStampShapeParity(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, sendGarbage := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)
	ownerNum := seedQueuedExtra(t, s, c.TenantA, convID, "client-owner-num")
	approvalObj := seedQueuedExtra(t, s, c.TenantA, convID, "client-approval-obj")
	approvalNum := seedQueuedExtra(t, s, c.TenantA, convID, "client-approval-num")
	approvalNull := seedQueuedExtra(t, s, c.TenantA, convID, "client-approval-null")
	deferNum := seedQueuedExtra(t, s, c.TenantA, convID, "client-defer-num")
	actorJunk := seedQueuedExtra(t, s, c.TenantA, convID, "client-actor-junk")
	liveValid := seedQueuedExtra(t, s, c.TenantA, convID, "client-live-valid")

	adminAge(t, c, c.TenantA, sendGarbage, 900, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, ownerNum, 850, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, approvalObj, 800, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, approvalNum, 750, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, approvalNull, 700, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, deferNum, 650, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, actorJunk, 600, 0, "QUEUED", "OUTBOUND")
	adminAge(t, c, c.TenantA, liveValid, 3600, 0, "QUEUED", "OUTBOUND")
	adminSetSendStamp(t, c, c.TenantA, sendGarbage, `"garbage"`)
	adminSetSendStamp(t, c, c.TenantA, ownerNum,
		`{"approvalState":"approved","claimOwner":123,"claimUntil":"2999-01-01T00:00:00.000Z"}`)
	adminSetSendStamp(t, c, c.TenantA, approvalObj, `{"approvalState":{}}`)
	adminSetSendStamp(t, c, c.TenantA, approvalNum, `{"approvalState":123}`)
	adminSetSendStamp(t, c, c.TenantA, approvalNull, `{"approvalState":null}`)
	adminSetSendStamp(t, c, c.TenantA, deferNum,
		`{"approvalState":"approved","nextAttemptAt":12345}`)
	adminSetSendStamp(t, c, c.TenantA, actorJunk,
		`{"approvalState":"approved","actor":{"kind":7,"userId":9}}`)
	adminSetSendStamp(t, c, c.TenantA, liveValid,
		fmt.Sprintf(`{"approvalState":"approved","claimOwner":"node:live","claimUntil":%q}`, nearStampTime()))

	rows, err := s.StuckQueued(ctx, c.TenantA, 0, 0)
	if err != nil || len(rows) != 5 ||
		rows[0].ID != sendGarbage || rows[1].ID != ownerNum ||
		rows[2].ID != approvalNull || rows[3].ID != deferNum ||
		rows[4].ID != actorJunk {
		t.Fatalf("shape stuck = %+v %v, want [garbage ownerNum approvalNull deferNum actorJunk]", rows, err)
	}
	if rows[4].ActorKind != "" || rows[4].ActorUserID != nil {
		t.Fatalf("actor junk projected verbatim: %+v", rows[4])
	}
	if n, err := s.StuckHeldApprovalCount(ctx, c.TenantA, 0); err != nil || n != 2 {
		t.Fatalf("held = %d %v, want 2 (object+number approval)", n, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, ownerNum, "dead stamp", false); err != nil || !applied {
		t.Fatalf("markFailed ownerNum applied=%v err=%v", applied, err)
	}
	if applied, err := s.MarkSendFailed(ctx, c.TenantA, liveValid, "stale", false); err != nil || applied {
		t.Fatalf("markFailed liveValid applied=%v err=%v, want fenced", applied, err)
	}

	// 16 parallel claims on the non-object-send row -> 1
	// winner, stamp healed (pre-fix: decode error wedge).
	outcomes := make([]ClaimOutcome, 16)
	var wg sync.WaitGroup
	for i := range outcomes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, outcome, err := s.ClaimSend(ctx, c.TenantA, sendGarbage,
				claimStamp(fmt.Sprintf("go:p48-%d", i)))
			if err != nil {
				t.Errorf("p48 claim %d: %v", i, err)
			}
			outcomes[i] = outcome
		}(i)
	}
	wg.Wait()
	wins := 0
	for _, o := range outcomes {
		if o == ClaimWon {
			wins++
		} else if o != ClaimAlreadyClaimed {
			t.Errorf("p48 loser outcome = %s", o)
		}
	}
	if wins != 1 {
		t.Fatalf("p48 claim wins = %d, want exactly 1", wins)
	}
}
