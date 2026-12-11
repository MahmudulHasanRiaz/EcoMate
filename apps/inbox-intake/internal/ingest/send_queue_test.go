package ingest

import (
	"context"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
)

// Step 4 handoff: with the sender queue wired, a staff QUEUED
// outbound enqueues exactly one staff-approved job; notes and
// website sends never enqueue.
func TestSendEnqueuesToSenderQueue(t *testing.T) {
	svc, st, _ := testService()
	queue := sendqueue.NewMemoryQueue()
	svc.SetSendQueue(queue)
	ctx := context.Background()

	conv := st.SeedConversation(tenant, "conn-msg", "MESSENGER", "user-1", nil)
	msg, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "staff-1",
		Permissions: []string{"create_inbox"}, Body: "hello",
	})
	if err != nil {
		t.Fatal(err)
	}
	if msg.Status != domain.StatusQueued {
		t.Fatalf("status = %s, want QUEUED", msg.Status)
	}
	job, raw, ok, err := queue.Dequeue(ctx, time.Second)
	if err != nil || !ok {
		t.Fatalf("dequeue = ok %v err %v", ok, err)
	}
	if job.TenantID != tenant || job.MessageID != msg.ID ||
		job.Actor.Kind != domain.ActorStaff || job.Actor.UserID == nil || *job.Actor.UserID != "staff-1" ||
		job.ApprovalState != domain.ApprovalApproved ||
		job.IdempotencyKey != "inbox-send-"+msg.ID {
		t.Errorf("job = %+v", job)
	}
	_ = queue.Ack(ctx, raw)

	// Internal note: no enqueue.
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "staff-1",
		Permissions: []string{"create_inbox"}, Body: "note", Kind: "note",
	}); err != nil {
		t.Fatal(err)
	}
	if queue.ReadyLen() != 0 {
		t.Errorf("note enqueued a send job")
	}

	// Website outbound is SENT via DB, never queued to a provider.
	web := st.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-1", nil)
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: web.ID, Actor: "admin", UserID: "staff-1",
		Permissions: []string{"create_inbox"}, Body: "web reply",
	}); err != nil {
		t.Fatal(err)
	}
	if queue.ReadyLen() != 0 {
		t.Errorf("website send enqueued a provider job")
	}
}
