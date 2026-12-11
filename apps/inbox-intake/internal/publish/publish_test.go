package publish

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/vmihailenco/msgpack/v5"
)

const tenant = "tenant-1"

func TestMemoryPublisherRecordsRoomsAndEnvelopes(t *testing.T) {
	p := NewMemoryPublisher()
	ctx := context.Background()
	msg := &domain.Message{
		ID: "m1", TenantID: tenant, ConversationID: "c1",
		Direction: domain.DirectionInbound, Body: "hi", Status: domain.StatusReceived,
		CreatedAt: time.Now().UTC(),
	}
	if err := PublishAll(ctx, p, events.PublishMessage(tenant, domain.ChannelMessenger, msg)); err != nil {
		t.Fatal(err)
	}
	evs, envs, deliveries := p.Snapshot()
	if len(evs) != 2 || len(envs) != 2 {
		t.Fatalf("events=%d envelopes=%d, want 2/2", len(evs), len(envs))
	}
	for _, e := range envs {
		if e.Version != 1 {
			t.Errorf("envelope version = %d, want 1", e.Version)
		}
	}
	// inbox.message → conversation room; inbox.updated → admin room.
	want := map[string]bool{
		events.ConversationRoom(tenant, "c1"): false,
		events.AdminRoom(tenant):              false,
	}
	for _, d := range deliveries {
		want[d.Room] = true
	}
	for room, seen := range want {
		if !seen {
			t.Errorf("no delivery to %s in %v", room, deliveries)
		}
	}
}

func TestRedisPublisherEmitterProtocol(t *testing.T) {
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer func() { _ = client.Close() }()

	// Subscribe to the emitter channels before publishing.
	sub := client.Subscribe(context.Background(), "socket.io#/inbox#", "socket.io#/inbox#"+events.ConversationRoom(tenant, "c1")+"#", events.EnvelopeChannel)
	defer func() { _ = sub.Close() }()
	if _, err := sub.Receive(context.Background()); err != nil {
		t.Fatal(err)
	}

	pub := NewRedisPublisher(client)
	msg := &domain.Message{
		ID: "m1", TenantID: tenant, ConversationID: "c1",
		Direction: domain.DirectionInbound, Body: "hi", Status: domain.StatusReceived,
		CreatedAt: time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC),
	}
	ev := events.PublishMessage(tenant, domain.ChannelMessenger, msg)[0]
	if err := pub.Publish(context.Background(), ev); err != nil {
		t.Fatal(err)
	}

	// Expect two Redis messages: the msgpack emitter packet on the
	// single-room channel, and the JSON envelope on inbox.events.v1.
	got := map[string][]byte{}
	timeout := time.After(2 * time.Second)
	for len(got) < 2 {
		select {
		case m := <-sub.Channel():
			got[m.Channel] = []byte(m.Payload)
		case <-timeout:
			t.Fatalf("timed out waiting for publishes, got channels %v", keys(got))
		}
	}

	// 1. The emitter packet must decode as msgpack
	// ["emitter", {type:2, data:["inbox.message", {...}], nsp:"/inbox"},
	//  {rooms:[...], flags:{}, except:[]}].
	roomChannel := "socket.io#/inbox#" + events.ConversationRoom(tenant, "c1") + "#"
	raw, ok := got[roomChannel]
	if !ok {
		t.Fatalf("no publish on %s; channels: %v", roomChannel, keys(got))
	}
	var decoded []any
	if err := msgpack.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("emitter payload is not msgpack: %v", err)
	}
	if len(decoded) != 3 || decoded[0] != "emitter" {
		t.Fatalf("emitter frame = %#v, want [emitter packet opts]", decoded)
	}
	packet, ok := decoded[1].(map[string]any)
	if !ok {
		t.Fatalf("packet = %#v, want map", decoded[1])
	}
	if asInt(packet["type"]) != 2 {
		t.Errorf("packet type = %v (%T), want 2 (EVENT)", packet["type"], packet["type"])
	}
	if packet["nsp"] != "/inbox" {
		t.Errorf("packet nsp = %v, want /inbox", packet["nsp"])
	}
	data, ok := packet["data"].([]any)
	if !ok || len(data) != 2 || data[0] != "inbox.message" {
		t.Fatalf("packet data = %#v", packet["data"])
	}
	payload, ok := data[1].(map[string]any)
	if !ok {
		t.Fatalf("event payload = %#v, want map", data[1])
	}
	if payload["type"] != "inbox.message" || payload["tenantId"] != tenant {
		t.Errorf("event payload = %v", payload)
	}
	message, ok := payload["message"].(map[string]any)
	if !ok || message["body"] != "hi" || message["direction"] != "INBOUND" {
		t.Errorf("message payload = %v", message)
	}
	// Wire names must be the JSON names, not Go field names.
	for _, bad := range []string{"Body", "Direction", "ConversationID", "ClientMessageID"} {
		if _, ok := message[bad]; ok {
			t.Errorf("message payload uses Go field name %q: %v", bad, message)
		}
	}
	opts, ok := decoded[2].(map[string]any)
	if !ok {
		t.Fatalf("opts = %#v, want map", decoded[2])
	}
	rooms, _ := opts["rooms"].([]any)
	if len(rooms) != 1 || rooms[0] != events.ConversationRoom(tenant, "c1") {
		t.Errorf("opts rooms = %v", rooms)
	}

	// 2. The durable envelope is JSON with version 1.
	var env events.Envelope
	if err := json.Unmarshal(got[events.EnvelopeChannel], &env); err != nil {
		t.Fatalf("envelope is not JSON: %v", err)
	}
	if env.Version != 1 || env.Event.Type != "inbox.message" {
		t.Errorf("envelope = %+v", env)
	}
}

// asInt normalises msgpack integer widths for assertions.
func asInt(v any) int64 {
	switch n := v.(type) {
	case int8:
		return int64(n)
	case int16:
		return int64(n)
	case int32:
		return int64(n)
	case int64:
		return n
	case uint8:
		return int64(n)
	case uint16:
		return int64(n)
	case uint32:
		return int64(n)
	case uint64:
		return int64(n)
	case int:
		return int64(n)
	}
	return -1
}

func keys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
