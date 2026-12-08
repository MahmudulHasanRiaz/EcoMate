package publish

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/vmihailenco/msgpack/v5"
)

// The subscriber decodes Node's own emitter frames (committed
// notepack fixture) — rooms, name, id and payload survive verbatim.
func TestDecodeEmitterFrameNodeFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "emitter", "frame.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Frames []struct {
			Name        string   `json:"name"`
			Rooms       []string `json:"rooms"`
			FrameBase64 string   `json:"frameBase64"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	if len(fx.Frames) == 0 {
		t.Fatal("no fixture frames")
	}
	for _, frame := range fx.Frames {
		nodeBytes, err := base64.StdEncoding.DecodeString(frame.FrameBase64)
		if err != nil {
			t.Fatal(err)
		}
		ev, err := DecodeEmitterFrame(nodeBytes)
		if err != nil || ev == nil {
			t.Fatalf("%s: decode = %v %v", frame.Name, ev, err)
		}
		if ev.Name != frame.Name {
			t.Errorf("name = %q, want %q", ev.Name, frame.Name)
		}
		if strings.Join(ev.Rooms, ",") != strings.Join(frame.Rooms, ",") {
			t.Errorf("rooms = %v, want %v", ev.Rooms, frame.Rooms)
		}
		if ev.EventID == "" {
			t.Error("event id not extracted (echo dedupe needs it)")
		}
		var payload map[string]any
		if err := json.Unmarshal(ev.PayloadJSON, &payload); err != nil {
			t.Fatalf("payload not JSON: %v", err)
		}
		if payload["type"] != frame.Name {
			t.Errorf("payload type = %v", payload["type"])
		}
	}
}

func TestDecodeEmitterFrameRejectsForeign(t *testing.T) {
	// Garbage bytes: error, never delivered.
	if _, err := DecodeEmitterFrame([]byte("not msgpack")); err == nil {
		t.Error("garbage frame decoded without error")
	}
	// Other namespace: ignored (nil, nil).
	frame, _ := msgpack.Marshal([]any{"emitter",
		map[string]any{"type": 2, "data": []any{"inbox.message", map[string]any{"id": "x"}}, "nsp": "/other"},
		map[string]any{"rooms": []string{"r"}, "flags": map[string]any{}, "except": []string{}}})
	if ev, err := DecodeEmitterFrame(frame); ev != nil || err != nil {
		t.Errorf("foreign namespace = %v %v, want ignored", ev, err)
	}
	// viewer:null and by survive decoding (Node broadcastViewer /
	// viewer-evicted payloads).
	frame, _ = msgpack.Marshal([]any{"emitter",
		map[string]any{"type": 2, "data": []any{"inbox.viewer", map[string]any{
			"id": "e1", "type": "inbox.viewer", "tenantId": "t1", "conversationId": "c1",
			"viewer": nil, "at": "2026-12-08T00:00:00.000Z",
		}}, "nsp": "/inbox"},
		map[string]any{"rooms": []string{"tenant:t1:admin"}, "flags": map[string]any{}, "except": []string{}}})
	ev, err := DecodeEmitterFrame(frame)
	if err != nil || ev == nil {
		t.Fatalf("viewer frame = %v %v", ev, err)
	}
	if !strings.Contains(string(ev.PayloadJSON), `"viewer":null`) {
		t.Errorf("viewer:null lost in decode: %s", ev.PayloadJSON)
	}
}

// Both directions over miniredis: Go publishes → frame on the
// emitter channel decodes with rooms+payload; a Node-shaped frame
// published to Redis → subscriber handler receives it.
func TestCrossDeliveryBothDirectionsMiniredis(t *testing.T) {
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr(), MaxRetries: -1})
	t.Cleanup(func() { _ = client.Close() })
	ctx := context.Background()

	received := make(chan RemoteEvent, 4)
	sub := NewSubscriber(client, func(ev RemoteEvent) { received <- ev }, nil)
	subCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { _ = sub.Run(subCtx) }()
	// Give PSUBSCRIBE a moment to go live.
	time.Sleep(150 * time.Millisecond)

	// Node → Go: publish a Node-shaped frame (viewer-evicted with by).
	nodeFrame, _ := msgpack.Marshal([]any{"emitter",
		map[string]any{"type": 2, "data": []any{"inbox.viewer-evicted", map[string]any{
			"id": "node-evt-1", "type": "inbox.viewer-evicted", "tenantId": "t1",
			"conversationId": "c1",
			"by":             map[string]any{"userId": "u9", "name": "Owner"},
			"at":             "2026-12-08T00:00:00.000Z",
		}}, "nsp": "/inbox"},
		map[string]any{"rooms": []string{"tenant:t1:conversation:c1"}, "flags": map[string]any{}, "except": []string{}}})
	if err := client.Publish(ctx, "socket.io#/inbox#tenant:t1:conversation:c1#", nodeFrame).Err(); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-received:
		if ev.Name != "inbox.viewer-evicted" || ev.EventID != "node-evt-1" {
			t.Fatalf("received = %+v", ev)
		}
		if !strings.Contains(string(ev.PayloadJSON), `"by":{"name":"Owner","userId":"u9"}`) &&
			!strings.Contains(string(ev.PayloadJSON), `"userId":"u9"`) {
			t.Errorf("by field lost: %s", ev.PayloadJSON)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Node→Go frame never reached subscriber")
	}

	// Go → Node: RedisPublisher frame lands on the room channel and
	// decodes back to the same event (what Node's adapter receives).
	pub := NewRedisPublisher(client)
	ev := events.NewEvent(events.Event{
		Type: events.TypeViewer, TenantID: "t1", ConversationID: "c1", Viewer: nil,
	})
	if err := pub.Publish(ctx, ev); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-received:
		if got.Name != "inbox.viewer" || got.EventID != ev.ID {
			t.Fatalf("go frame = %+v", got)
		}
		if !strings.Contains(string(got.PayloadJSON), `"viewer":null`) {
			t.Errorf("Go viewer:null missing on emitter: %s", got.PayloadJSON)
		}
		if len(got.Rooms) != 1 || got.Rooms[0] != "tenant:t1:admin" {
			t.Errorf("viewer rooms = %v, want admin room", got.Rooms)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Go→Node frame never published")
	}
}
