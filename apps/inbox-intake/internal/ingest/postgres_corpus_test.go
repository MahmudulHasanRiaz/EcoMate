package ingest

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

// Corpus replay equality against real Postgres: every manifest
// payload is ingested through the service (transactional store),
// then the whole corpus is replayed (provider retry). Stored rows
// must match the manifest expectations exactly once — messages,
// ledger, conversations, unread counts and bodies.
func TestWebhookCorpusReplayPostgres(t *testing.T) {
	c := pgtest.Provision(t)
	ctx := context.Background()
	st, err := store.OpenPostgres(ctx, c.AppDSN, 16, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	pub := publish.NewMemoryPublisher()
	svc := NewService(st, pub, nil, nil)

	dir := filepath.Join("..", "..", "testdata", "webhooks")
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest corpusManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}

	connFor := map[string]string{
		domain.ChannelMessenger: pgtest.ConnMessengerA,
		domain.ChannelInstagram: pgtest.ConnMessengerA,
		domain.ChannelWhatsApp:  pgtest.ConnWhatsAppA,
		domain.ChannelTikTok:    pgtest.ConnTikTokA,
	}
	var inputs []IngestInboundInput
	expectedBody := map[string]string{} // externalMessageId -> stored body
	type statusJob struct{ id, status string }
	var statuses []statusJob

	for _, item := range manifest.Corpus {
		body, err := os.ReadFile(filepath.Join(dir, item.File))
		if err != nil {
			t.Fatal(err)
		}
		switch item.Provider {
		case "meta":
			var want metaExpected
			mustUnmarshal(t, item.Expected, &want)
			evs, err := ParseMetaPayload(body)
			if err != nil {
				t.Fatal(err)
			}
			for i, ev := range evs {
				for _, mid := range ev.DeliveryMIDs {
					statuses = append(statuses, statusJob{mid, domain.StatusDelivered})
				}
				if ev.MID == "" || ev.IsEcho {
					continue
				}
				stored := bodyOr(want.Events[i].Text, "[attachment]")
				inputs = append(inputs, IngestInboundInput{
					Channel: ev.Channel, ConnectionID: connFor[ev.Channel],
					TenantID: c.TenantA, ExternalThreadID: ev.SenderID,
					ExternalMessageID: ev.MID, Body: stored,
					ProviderEventID: ev.Channel + ":" + ev.MID,
				})
				expectedBody[ev.MID] = stored
			}
		case "whatsapp":
			var want whatsappExpected
			mustUnmarshal(t, item.Expected, &want)
			changes, err := ParseWhatsAppPayload(body)
			if err != nil {
				t.Fatal(err)
			}
			for i, ch := range changes {
				for j, m := range ch.Messages {
					stored := bodyOr(want.Changes[i].Messages[j].Text,
						"["+bodyOr(want.Changes[i].Messages[j].Type, "message")+"]")
					inputs = append(inputs, IngestInboundInput{
						Channel: domain.ChannelWhatsApp, ConnectionID: connFor[domain.ChannelWhatsApp],
						TenantID: c.TenantA, ExternalThreadID: m.From,
						ExternalMessageID: m.ID, Body: stored,
						CustomerName:    strPtrOrNil(m.ProfileName),
						CustomerPhone:   strPtrOrNil("+" + m.From),
						ProviderEventID: domain.ChannelWhatsApp + ":" + m.ID,
					})
					expectedBody[m.ID] = stored
				}
				for _, st := range ch.Statuses {
					if mapped := MapWhatsAppStatus(st.Status); mapped != "" {
						statuses = append(statuses, statusJob{st.ID, mapped})
					}
				}
			}
		case "tiktok":
			var want tiktokExpected
			mustUnmarshal(t, item.Expected, &want)
			msg, ok, err := ParseTikTokPayload(body)
			if err != nil {
				t.Fatal(err)
			}
			if !ok {
				continue
			}
			stored := bodyOr(want.Message.Body, "[message]")
			inputs = append(inputs, IngestInboundInput{
				Channel: domain.ChannelTikTok, ConnectionID: connFor[domain.ChannelTikTok],
				TenantID: c.TenantA, ExternalThreadID: msg.ConversationID,
				ExternalMessageID: msg.MessageID, Body: stored,
				ProviderEventID: domain.ChannelTikTok + ":" + msg.MessageID,
			})
			expectedBody[msg.MessageID] = stored
		}
	}
	if len(expectedBody) == 0 {
		t.Fatal("corpus produced no expected messages")
	}

	// First pass: each unique message stored once; in-corpus
	// duplicates dedupe. Statuses for unknown outbound ids no-op.
	stored := 0
	for _, in := range inputs {
		ok, err := svc.IngestInbound(ctx, in)
		if err != nil {
			t.Fatalf("ingest %s: %v", in.ProviderEventID, err)
		}
		if ok {
			stored++
		}
	}
	for _, sj := range statuses {
		if err := svc.IngestStatus(ctx, c.TenantA, sj.id, sj.status, nil); err != nil {
			t.Fatalf("status %s: %v", sj.id, err)
		}
	}
	if stored != len(expectedBody) {
		t.Errorf("stored %d messages, want %d unique corpus messages", stored, len(expectedBody))
	}
	if evs, _, _ := pub.Snapshot(); len(evs) != 2*len(expectedBody) {
		t.Errorf("published %d events, want %d (message+updated per stored)", len(evs), 2*len(expectedBody))
	}

	// Replay the entire corpus: everything dedupes, nothing new
	// publishes, row counts stay exact.
	pub.Reset()
	for _, in := range inputs {
		ok, err := svc.IngestInbound(ctx, in)
		if err != nil {
			t.Fatalf("replay %s: %v", in.ProviderEventID, err)
		}
		if ok {
			t.Errorf("replay stored %s again", in.ProviderEventID)
		}
	}
	if evs, _, _ := pub.Snapshot(); len(evs) != 0 {
		t.Errorf("replay published %d events, want 0", len(evs))
	}

	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE tenant_id = $1::uuid`, c.TenantA); n != len(expectedBody) {
		t.Errorf("message rows = %d, want %d", n, len(expectedBody))
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantA); n != len(expectedBody) {
		t.Errorf("ledger rows = %d, want %d", n, len(expectedBody))
	}
	// Messenger thread + Instagram + WhatsApp + TikTok = 4 threads.
	if n := c.Count(t, `SELECT count(*) FROM "InboxConversation" WHERE tenant_id = $1::uuid`, c.TenantA); n != 4 {
		t.Errorf("conversations = %d, want 4", n)
	}
	if n := c.Count(t, `SELECT COALESCE(SUM("unreadCount"),0)::int FROM "InboxConversation" WHERE tenant_id = $1::uuid`, c.TenantA); n != len(expectedBody) {
		t.Errorf("total unread = %d, want %d (one per stored message, duplicates excluded)", n, len(expectedBody))
	}
	// Ledger payload shape for every row.
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent"
		WHERE tenant_id = $1::uuid AND payload->>'externalMessageId' IS NULL`, c.TenantA); n != 0 {
		t.Errorf("%d ledger rows missing payload.externalMessageId", n)
	}

	// Bodies in the DB match manifest expectations exactly.
	rows, _, err := st.MessagesAfter(ctx, c.TenantA, "", "", false, 200)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(expectedBody) {
		t.Fatalf("resume rows = %d, want %d", len(rows), len(expectedBody))
	}
	for _, row := range rows {
		if row.ExternalMessageID == nil {
			t.Fatalf("row %s has no externalMessageId", row.ID)
		}
		if want, ok := expectedBody[*row.ExternalMessageID]; !ok || row.Body != want {
			t.Errorf("message %s body = %q, want %q", *row.ExternalMessageID, row.Body, want)
		}
		if row.Status != domain.StatusReceived || row.Direction != domain.DirectionInbound {
			t.Errorf("message %s = %s/%s, want INBOUND/RECEIVED", *row.ExternalMessageID, row.Direction, row.Status)
		}
	}
}
