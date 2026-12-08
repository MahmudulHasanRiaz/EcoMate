package ingest

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Webhook corpus fixture test: every payload in
// ../../testdata/webhooks (synthetic; see generate-fixtures.js and
// manifest.json) must parse to exactly the manifest's expected
// shape. The corpus pins current behaviour including known drops
// (postbacks, read watermarks, media captions) so later rounds
// change them deliberately with a manifest update, not silently.

type corpusManifest struct {
	Corpus []struct {
		File     string          `json:"file"`
		Provider string          `json:"provider"`
		Expected json.RawMessage `json:"expected"`
	} `json:"corpus"`
}

type metaExpected struct {
	Events []struct {
		Channel      string   `json:"channel"`
		AccountID    string   `json:"accountId"`
		SenderID     string   `json:"senderId"`
		MID          string   `json:"mid"`
		Text         string   `json:"text"`
		IsEcho       bool     `json:"isEcho"`
		DeliveryMIDs []string `json:"deliveryMids"`
	} `json:"events"`
	IngestOnce bool `json:"ingestOnce"`
}

type whatsappExpected struct {
	Changes []struct {
		PhoneNumberID string `json:"phoneNumberId"`
		Messages      []struct {
			From        string `json:"from"`
			ID          string `json:"id"`
			Type        string `json:"type"`
			Text        string `json:"text"`
			ProfileName string `json:"profileName"`
		} `json:"messages"`
		Statuses []struct {
			ID     string `json:"id"`
			Status string `json:"status"`
			Mapped string `json:"mapped"`
			Error  string `json:"error"`
		} `json:"statuses"`
	} `json:"changes"`
	IngestOnce bool `json:"ingestOnce"`
}

type tiktokExpected struct {
	OK      bool `json:"ok"`
	Message *struct {
		BusinessID     string `json:"businessId"`
		ConversationID string `json:"conversationId"`
		MessageID      string `json:"messageId"`
		Body           string `json:"body"`
	} `json:"message"`
	IngestOnce bool `json:"ingestOnce"`
}

func TestWebhookCorpusFixtures(t *testing.T) {
	dir := filepath.Join("..", "..", "testdata", "webhooks")
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var manifest corpusManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	if len(manifest.Corpus) == 0 {
		t.Fatal("manifest corpus is empty")
	}

	// Every payload file on disk must be in the manifest and vice
	// versa, so the corpus cannot silently drift from its index.
	onDisk, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(onDisk) != len(manifest.Corpus)+1 { // + manifest.json itself
		t.Errorf("%d payload files on disk, manifest lists %d", len(onDisk)-1, len(manifest.Corpus))
	}

	for _, item := range manifest.Corpus {
		t.Run(item.File, func(t *testing.T) {
			body, err := os.ReadFile(filepath.Join(dir, item.File))
			if err != nil {
				t.Fatalf("read payload: %v", err)
			}
			switch item.Provider {
			case "meta":
				var want metaExpected
				mustUnmarshal(t, item.Expected, &want)
				evs, err := ParseMetaPayload(body)
				if err != nil {
					t.Fatalf("ParseMetaPayload: %v", err)
				}
				if len(evs) != len(want.Events) {
					t.Fatalf("got %d events, want %d: %+v", len(evs), len(want.Events), evs)
				}
				var inputs []IngestInboundInput
				for i, ev := range evs {
					w := want.Events[i]
					gotMIDs := ev.DeliveryMIDs
					if gotMIDs == nil {
						gotMIDs = []string{}
					}
					if ev.Channel != w.Channel || ev.AccountID != w.AccountID ||
						ev.SenderID != w.SenderID || ev.MID != w.MID ||
						ev.Text != w.Text || ev.IsEcho != w.IsEcho ||
						!reflect.DeepEqual(gotMIDs, w.DeliveryMIDs) {
						t.Errorf("event %d = %+v, want %+v", i, ev, w)
					}
					if ev.MID != "" && !ev.IsEcho {
						inputs = append(inputs, IngestInboundInput{
							Channel: ev.Channel, ConnectionID: "conn-fixture",
							TenantID: tenant, ExternalThreadID: ev.SenderID,
							ExternalMessageID: ev.MID, Body: bodyOr(ev.Text, "[attachment]"),
							ProviderEventID: ev.Channel + ":" + ev.MID,
						})
					}
				}
				if want.IngestOnce {
					assertIngestOnce(t, inputs)
				}
			case "whatsapp":
				var want whatsappExpected
				mustUnmarshal(t, item.Expected, &want)
				changes, err := ParseWhatsAppPayload(body)
				if err != nil {
					t.Fatalf("ParseWhatsAppPayload: %v", err)
				}
				if len(changes) != len(want.Changes) {
					t.Fatalf("got %d changes, want %d", len(changes), len(want.Changes))
				}
				var inputs []IngestInboundInput
				for i, ch := range changes {
					w := want.Changes[i]
					if ch.PhoneNumberID != w.PhoneNumberID {
						t.Errorf("change %d phoneNumberId = %q, want %q", i, ch.PhoneNumberID, w.PhoneNumberID)
					}
					if len(ch.Messages) != len(w.Messages) || len(ch.Statuses) != len(w.Statuses) {
						t.Fatalf("change %d: %d messages/%d statuses, want %d/%d",
							i, len(ch.Messages), len(ch.Statuses), len(w.Messages), len(w.Statuses))
					}
					for j, m := range ch.Messages {
						wm := w.Messages[j]
						if m.From != wm.From || m.ID != wm.ID || m.Type != wm.Type ||
							m.Text != wm.Text || m.ProfileName != wm.ProfileName {
							t.Errorf("message %d.%d = %+v, want %+v", i, j, m, wm)
						}
						inputs = append(inputs, IngestInboundInput{
							Channel: domain.ChannelWhatsApp, ConnectionID: "conn-fixture",
							TenantID: tenant, ExternalThreadID: m.From,
							ExternalMessageID: m.ID,
							Body:              bodyOr(m.Text, "["+bodyOr(m.Type, "message")+"]"),
							ProviderEventID:   domain.ChannelWhatsApp + ":" + m.ID,
						})
					}
					for j, st := range ch.Statuses {
						ws := w.Statuses[j]
						if st.ID != ws.ID || st.Status != ws.Status || st.Error != ws.Error {
							t.Errorf("status %d.%d = %+v, want %+v", i, j, st, ws)
						}
						if mapped := MapWhatsAppStatus(st.Status); mapped != ws.Mapped {
							t.Errorf("status %q maps to %q, want %q", st.Status, mapped, ws.Mapped)
						}
					}
				}
				if want.IngestOnce {
					assertIngestOnce(t, inputs)
				}
			case "tiktok":
				var want tiktokExpected
				mustUnmarshal(t, item.Expected, &want)
				msg, ok, err := ParseTikTokPayload(body)
				if err != nil {
					t.Fatalf("ParseTikTokPayload: %v", err)
				}
				if ok != want.OK {
					t.Fatalf("ok = %v, want %v (msg %+v)", ok, want.OK, msg)
				}
				if !ok {
					return
				}
				w := want.Message
				if w == nil {
					t.Fatal("manifest ok=true without expected message")
				}
				if msg.BusinessID != w.BusinessID || msg.ConversationID != w.ConversationID ||
					msg.MessageID != w.MessageID || msg.Body != w.Body {
					t.Errorf("message = %+v, want %+v", msg, *w)
				}
				if want.IngestOnce {
					assertIngestOnce(t, []IngestInboundInput{{
						Channel: domain.ChannelTikTok, ConnectionID: "conn-fixture",
						TenantID: tenant, ExternalThreadID: msg.ConversationID,
						ExternalMessageID: msg.MessageID, Body: bodyOr(msg.Body, "[message]"),
						ProviderEventID: domain.ChannelTikTok + ":" + msg.MessageID,
					}})
				}
			default:
				t.Fatalf("unknown provider %q in manifest", item.Provider)
			}
		})
	}
}

// assertIngestOnce replays the parsed inputs twice (provider retry
// of the same delivery) and requires exactly one stored message.
func assertIngestOnce(t *testing.T, inputs []IngestInboundInput) {
	t.Helper()
	if len(inputs) == 0 {
		t.Fatal("ingestOnce with no ingestible inputs")
	}
	svc, _, pub := testService()
	stored := 0
	for round := 0; round < 2; round++ {
		for _, in := range inputs {
			ok, err := svc.IngestInbound(context.Background(), in)
			if err != nil {
				t.Fatalf("IngestInbound round %d: %v", round, err)
			}
			if ok {
				stored++
			}
		}
	}
	if stored != 1 {
		t.Errorf("stored %d messages across duplicate delivery, want 1", stored)
	}
	if evs, _, _ := pub.Snapshot(); len(evs) != 2 {
		t.Errorf("published %d events, want 2 (message + updated, once)", len(evs))
	}
}

func bodyOr(body, fallback string) string {
	if body == "" {
		return fallback
	}
	return body
}

func mustUnmarshal(t *testing.T, raw json.RawMessage, out any) {
	t.Helper()
	if err := json.Unmarshal(raw, out); err != nil {
		t.Fatalf("parse expected: %v", err)
	}
}
