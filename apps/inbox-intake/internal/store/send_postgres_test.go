package store

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
)

// seedQueuedSend ingests one inbound (window anchor) then stores a
// QUEUED outbound with rich metadata, returning ids.
func seedQueuedSend(t *testing.T, s *PostgresStore, tenantID, connID string) (convID, msgID string) {
	t.Helper()
	ctx := context.Background()
	res, err := s.IngestInbound(ctx, IngestParams{
		TenantID: tenantID, Channel: "MESSENGER", ConnectionID: connID,
		ExternalThreadID: "thread-send", ExternalMessageID: "mid-in-1",
		Body: "hi", ProviderEventID: "MESSENGER:mid-in-1",
	})
	if err != nil || res.Duplicate {
		t.Fatalf("ingest = %+v %v", res, err)
	}
	convID = res.Conversation.ID
	clientID := "client-msg-1"
	msg, created, err := s.CreateMessage(ctx, &domain.Message{
		TenantID: tenantID, ConversationID: convID, Direction: domain.DirectionOutbound,
		Body: "reply", Status: domain.StatusQueued, ClientMessageID: &clientID,
		Attachment: &domain.Attachment{Kind: "image", URL: "https://cdn.example.com/a.jpg"},
	})
	if err != nil || !created {
		t.Fatalf("create outbound = %v created=%v", err, created)
	}
	return convID, msg.ID
}

func claimStamp(owner string) ClaimStamp {
	return ClaimStamp{
		Owner:         owner,
		LeaseUntil:    time.Now().Add(2 * time.Minute).UTC(),
		Actor:         domain.SendActor{Kind: domain.ActorStaff},
		ApprovalState: domain.ApprovalApproved,
	}
}

func TestPostgresSendClaimRaceAndFinalize(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	convID, msgID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)

	// Cross-tenant claim sees nothing.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantB, msgID, claimStamp("b")); err != nil || outcome != ClaimNotFound {
		t.Errorf("cross-tenant claim = %s %v", outcome, err)
	}

	// Two workers race: exactly one wins.
	outcomes := make([]ClaimOutcome, 2)
	contexts := make([]SendContext, 2)
	var wg sync.WaitGroup
	for i, owner := range []string{"worker-1", "worker-2"} {
		wg.Add(1)
		go func(i int, owner string) {
			defer wg.Done()
			sendCtx, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp(owner))
			if err != nil {
				t.Errorf("claim %s: %v", owner, err)
			}
			outcomes[i] = outcome
			contexts[i] = sendCtx
		}(i, owner)
	}
	wg.Wait()
	wins := 0
	winner := ""
	var sendCtx SendContext
	for i, o := range outcomes {
		if o == ClaimWon {
			wins++
			winner = []string{"worker-1", "worker-2"}[i]
			sendCtx = contexts[i]
		} else if o != ClaimAlreadyClaimed {
			t.Errorf("loser outcome = %s", o)
		}
	}
	if wins != 1 {
		t.Fatalf("claim wins = %d, want exactly 1", wins)
	}

	// Packet53-D: the winner cannot re-claim its own live
	// lease (process-wide worker owner — a duplicate job
	// copy must not double-send). Window anchor +
	// connection were loaded under the winning claim.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp(winner)); err != nil ||
		outcome != ClaimAlreadyClaimed {
		t.Fatalf("winner re-claim = %s %v, want already_claimed", outcome, err)
	}
	if sendCtx.LastInboundAt == nil {
		t.Error("last inbound anchor missing")
	}
	if sendCtx.Connection == nil || sendCtx.Connection.ID != pgtest.ConnMessengerA {
		t.Errorf("connection = %+v", sendCtx.Connection)
	}
	// metadata.send merge preserved Node's keys.
	if sendCtx.Message.ClientMessageID == nil || *sendCtx.Message.ClientMessageID != "client-msg-1" ||
		sendCtx.Message.Attachment == nil {
		t.Errorf("metadata clobbered: %+v", sendCtx.Message)
	}
	if sendCtx.Message.Send == nil || sendCtx.Message.Send.ClaimOwner != winner {
		t.Errorf("send stamp = %+v", sendCtx.Message.Send)
	}

	// Non-owner cannot finalize; owner completes atomically.
	if _, applied, err := s.CompleteSend(ctx, c.TenantA, msgID, "worker-loser", "mid-x"); err != nil || applied {
		t.Errorf("non-owner complete applied=%v err=%v", applied, err)
	}
	if err := s.RecordSendPart(ctx, c.TenantA, msgID, winner, 0, "mid-part-0", time.Now().Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	final, applied, err := s.CompleteSend(ctx, c.TenantA, msgID, winner, "mid-final")
	if err != nil || !applied {
		t.Fatalf("complete = applied %v err %v", applied, err)
	}
	if final.Status != domain.StatusSent || final.ExternalMessageID == nil ||
		*final.ExternalMessageID != "mid-final" || final.Attempts != 1 {
		t.Errorf("final = %s ext %v attempts %d", final.Status, final.ExternalMessageID, final.Attempts)
	}
	if final.Send == nil || final.Send.Outcome != "sent" || len(final.Send.Parts) != 1 {
		t.Errorf("final stamp = %+v", final.Send)
	}
	// Re-claim after SENT: not queued (idempotent no-op).
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp("worker-3")); err != nil || outcome != ClaimNotQueued {
		t.Errorf("claim after sent = %s %v", outcome, err)
	}
	_ = convID
}

func TestPostgresSendRetryAndFail(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()
	_, msgID := seedQueuedSend(t, s, c.TenantA, pgtest.ConnMessengerA)

	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp("w1")); err != nil || outcome != ClaimWon {
		t.Fatalf("claim = %s %v", outcome, err)
	}
	next := time.Now().Add(5 * time.Second).UTC()
	if err := s.ReleaseSendForRetry(ctx, c.TenantA, msgID, "w1", "boom", next); err != nil {
		t.Fatal(err)
	}
	// Packet51-D: claim released but backoff not expired —
	// an early re-claim is deferred, not a provider attempt.
	if _, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp("w-early")); err != nil ||
		outcome != ClaimDeferred {
		t.Fatalf("early re-claim = %s %v, want deferred", outcome, err)
	}
	// Backoff expires: another worker can claim;
	// attempts/lastError kept.
	adminSetSendStamp(t, c, c.TenantA, msgID,
		`{"actor":{"kind":"staff"},"approvalState":"approved","reason":"boom","nextAttemptAt":"`+
			time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)+`"}`)
	sendCtx, outcome, err := s.ClaimSend(ctx, c.TenantA, msgID, claimStamp("w2"))
	if err != nil || outcome != ClaimWon {
		t.Fatalf("re-claim = %s %v", outcome, err)
	}
	if sendCtx.Message.Attempts != 1 || sendCtx.Message.LastError == nil || *sendCtx.Message.LastError != "boom" {
		t.Errorf("after retry release attempts=%d err=%v", sendCtx.Message.Attempts, sendCtx.Message.LastError)
	}
	final, applied, err := s.FailSend(ctx, c.TenantA, msgID, "w2", "window closed", false)
	if err != nil || !applied {
		t.Fatalf("fail = %v %v", applied, err)
	}
	if final.Status != domain.StatusFailed || final.Attempts != 1 ||
		final.LastError == nil || *final.LastError != "window closed" {
		t.Errorf("failed row = %s attempts %d err %v", final.Status, final.Attempts, final.LastError)
	}
}

func TestPostgresTikTokRefreshSingleFlight(t *testing.T) {
	c := pgtest.Provision(t)
	s := openPG(t, c)
	ctx := context.Background()

	// Seed near-expiry tokens on the TikTok connection.
	admin := c.Admin(t)
	expires := time.Now().Add(time.Minute).UTC()
	if _, err := admin.Exec(ctx, `SELECT set_config('app.tenant_id', $1, false)`, c.TenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `
		UPDATE "InboxChannelConnection"
		SET "accessTokenEnc" = 'enc-old', "refreshTokenEnc" = 'enc-ref-old', "tokenExpiresAt" = $2
		WHERE tenant_id = $1::uuid AND id = $3`, c.TenantA, expires, pgtest.ConnTikTokA); err != nil {
		t.Fatal(err)
	}

	var refreshCalls atomic.Int32
	refresh := func(_ context.Context, current *Connection) (string, *string, *time.Time, error) {
		refreshCalls.Add(1)
		time.Sleep(80 * time.Millisecond) // hold the row lock; waiters must re-check
		newRefresh := "enc-ref-new"
		newExpiry := time.Now().Add(24 * time.Hour).UTC()
		return "enc-new", &newRefresh, &newExpiry, nil
	}
	refreshBefore := time.Now().Add(5 * time.Minute).UTC()
	var wg sync.WaitGroup
	results := make([]*Connection, 4)
	errs := make([]error, 4)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = s.RefreshConnectionToken(ctx, c.TenantA, pgtest.ConnTikTokA, refreshBefore, refresh)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("refresh %d: %v", i, err)
		}
		if results[i].AccessTokenEnc == nil || *results[i].AccessTokenEnc != "enc-new" {
			t.Errorf("result %d token = %v, want enc-new for all", i, results[i].AccessTokenEnc)
		}
	}
	if got := refreshCalls.Load(); got != 1 {
		t.Errorf("refresh calls = %d, want exactly 1 (SELECT FOR UPDATE single-flight)", got)
	}
}
