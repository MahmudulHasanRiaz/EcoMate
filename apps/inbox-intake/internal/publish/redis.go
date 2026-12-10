package publish

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/redis/go-redis/v9"
	"github.com/vmihailenco/msgpack/v5"
)

// RedisPublisher fans events out through Redis in the exact format
// Node's @socket.io/redis-emitter v5.1.0 writes, so the Node gateway's
// @socket.io/redis-adapter picks them up:
//
//	channel: "socket.io#/inbox#" (+ "<room>#" when exactly one room)
//	payload: msgpack(["emitter",
//	  {"type": 2, "data": [eventName, payload], "nsp": "/inbox"},
//	  {"rooms": [...], "flags": {}, "except": []}])
//
// Packet type 2 is Socket.IO EVENT. The event payload is the same JSON
// object Node emits (map form, so key order matches Node's insertion
// order on decode — msgpack maps are unordered, the adapter decodes to
// a JS object regardless).
//
// It also publishes the versioned durable envelope as JSON on
// "inbox.events.v1" for non-Socket.IO consumers.
type RedisPublisher struct {
	client redis.Cmdable
}

// NewRedisPublisher wraps an already-configured go-redis client.
func NewRedisPublisher(client redis.Cmdable) *RedisPublisher {
	return &RedisPublisher{client: client}
}

// emitterChannel is the base broadcast channel for the /inbox namespace.
const emitterChannel = "socket.io#/inbox#"

func (p *RedisPublisher) Publish(ctx context.Context, ev events.Event) error {
	rooms := events.RoomsFor(ev)
	if len(rooms) == 0 {
		return nil
	}
	// Socket.IO room fan-out (msgpack, emitter protocol).
	payload, err := encodeEmitterPacket(ev)
	if err != nil {
		return fmt.Errorf("publish: encode emitter packet: %w", err)
	}
	channel := emitterChannel
	if len(rooms) == 1 {
		channel += rooms[0] + "#"
	}
	if err := p.client.Publish(ctx, channel, payload).Err(); err != nil {
		return fmt.Errorf("publish: redis publish %s: %w", channel, err)
	}
	// Versioned durable envelope for non-Socket.IO consumers.
	env, err := json.Marshal(events.Envelope{Version: events.EnvelopeVersion, Event: ev})
	if err != nil {
		return fmt.Errorf("publish: encode envelope: %w", err)
	}
	if err := p.client.Publish(ctx, events.EnvelopeChannel, env).Err(); err != nil {
		return fmt.Errorf("publish: redis publish %s: %w", events.EnvelopeChannel, err)
	}
	return nil
}

// encodeEmitterPacket builds the msgpack payload the redis-emitter
// writes. Exported for tests (cross-checked against Node's notepack).
func encodeEmitterPacket(ev events.Event) ([]byte, error) {
	packet := map[string]any{
		"type": 2, // socket.io-parser PacketType.EVENT
		"data": []any{ev.Type, eventToMap(ev)},
		"nsp":  events.Namespace,
	}
	opts := map[string]any{
		"rooms":  events.RoomsFor(ev),
		"flags":  map[string]any{},
		"except": []string{},
	}
	return msgpack.Marshal([]any{"emitter", packet, opts})
}

// eventToMap renders the event as a plain map so msgpack encodes it as
// a map (like notepack's encoding of the JS object), omitting empty
// optional fields exactly like the JSON tags do.
func eventToMap(ev events.Event) map[string]any {
	m := map[string]any{
		"id":   ev.ID,
		"type": ev.Type,
		"at":   ev.At,
	}
	if ev.TenantID != "" {
		m["tenantId"] = ev.TenantID
	}
	if ev.ConversationID != "" {
		m["conversationId"] = ev.ConversationID
	}
	if ev.Channel != "" {
		m["channel"] = ev.Channel
	}
	if ev.Message != nil {
		m["message"] = ev.Message
	}
	if ev.Actor != "" {
		m["actor"] = ev.Actor
	}
	if ev.Typing != nil {
		m["typing"] = *ev.Typing
	}
	if ev.Presence != nil {
		m["presence"] = map[string]any{"admins": ev.Presence.Admins, "visitors": ev.Presence.Visitors}
	}
	if ev.ReadThrough != "" {
		m["readThrough"] = ev.ReadThrough
	}
	if ev.Internal {
		m["internal"] = true
	}
	if ev.MessageID != "" {
		m["messageId"] = ev.MessageID
	}
	if ev.Reaction != nil {
		m["reaction"] = ev.Reaction
	}
	if ev.Reactions != nil {
		m["reactions"] = ev.Reactions
	}
	// inbox.viewer always carries the viewer key — explicit null
	// when the lock was released/pruned (Node broadcastViewer(...,
	// null)); omitting it leaves a stale viewer badge on clients.
	if ev.Type == events.TypeViewer {
		if ev.Viewer != nil {
			m["viewer"] = map[string]any{"userId": ev.Viewer.UserID, "name": ev.Viewer.Name, "since": ev.Viewer.Since}
		} else {
			m["viewer"] = nil
		}
	} else if ev.Viewer != nil {
		m["viewer"] = map[string]any{"userId": ev.Viewer.UserID, "name": ev.Viewer.Name, "since": ev.Viewer.Since}
	}
	if ev.From != nil {
		m["from"] = map[string]any{"userId": ev.From.UserID, "name": ev.From.Name}
	}
	if ev.By != nil {
		m["by"] = map[string]any{"userId": ev.By.UserID, "name": ev.By.Name}
	}
	return m
}
