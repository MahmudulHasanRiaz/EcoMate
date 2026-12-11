package publish

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/redis/go-redis/v9"
	"github.com/vmihailenco/msgpack/v5"
)

// RemoteEvent is one emitter frame received from Redis: an event
// published by Node (or another Go replica) that must reach sockets
// connected to THIS gateway. PayloadJSON is the event payload
// re-encoded as JSON verbatim from the decoded frame — fields Go's
// Event struct does not model (e.g. viewer-evicted's `by` from a
// Node gateway) survive untouched.
type RemoteEvent struct {
	Name        string
	PayloadJSON []byte
	// EventID is payload.id when present (echo dedupe).
	EventID string
	Rooms   []string
	Except  []string
}

// RemoteHandler delivers a RemoteEvent to local sockets.
type RemoteHandler func(ev RemoteEvent)

// Subscriber is the Node→Go half of cross-delivery: it PSUBSCRIBEs
// the Socket.IO emitter channels (socket.io#/inbox#*) and hands
// decoded frames to the gateway. Together with RedisPublisher
// (Go→Node) both directions are covered, so a tenant's staff and
// visitors see each other whichever gateway they connected to.
//
// Echo: this replica's own publishes also arrive here. The gateway
// dedupes by event id (it marks every locally-delivered id), so
// local sockets get each event exactly once while the local fast
// path keeps working when Redis is briefly unavailable.
type Subscriber struct {
	client  *redis.Client
	handler RemoteHandler
	log     *slog.Logger
	metrics *metrics.Registry
}

func NewSubscriber(client *redis.Client, handler RemoteHandler, log *slog.Logger) *Subscriber {
	if log == nil {
		log = slog.Default()
	}
	return &Subscriber{client: client, handler: handler, log: log, metrics: metrics.Default}
}

// SetMetrics replaces the metrics registry (tests).
func (s *Subscriber) SetMetrics(r *metrics.Registry) {
	if r != nil {
		s.metrics = r
	}
}

// Run subscribes and delivers until ctx is cancelled. go-redis
// reconnects the subscription internally on connection loss; a
// terminal error is returned for the caller to log/restart.
func (s *Subscriber) Run(ctx context.Context) error {
	pubsub := s.client.PSubscribe(ctx, emitterChannel+"*")
	defer func() { _ = pubsub.Close() }()
	// Confirm the subscription is live before returning control to
	// the message loop, so startup logs mean "actually subscribed".
	if _, err := pubsub.Receive(ctx); err != nil {
		return fmt.Errorf("publish: subscribe emitter channel: %w", err)
	}
	s.log.Info("inbox-intake emitter subscriber live", "pattern", emitterChannel+"*")
	ch := pubsub.Channel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case msg, ok := <-ch:
			if !ok {
				return fmt.Errorf("publish: emitter subscription closed")
			}
			ev, err := DecodeEmitterFrame([]byte(msg.Payload))
			if err != nil {
				// A malformed/foreign frame must never kill the
				// subscription or reach sockets.
				s.log.Warn("inbox emitter frame undecodable; dropped", "channel", msg.Channel, "error", err)
				continue
			}
			if ev == nil {
				continue // not an /inbox EVENT packet (e.g. adapter housekeeping)
			}
			s.metrics.Inc("inbox_events_received_total", map[string]string{"type": ev.Name})
			s.handler(*ev)
		}
	}
}

// DecodeEmitterFrame decodes one @socket.io/redis-emitter msgpack
// frame: ["emitter", {type:2, data:[eventName, payload],
// nsp:"/inbox"}, {rooms:[...], flags:{}, except:[...]}]. Returns
// (nil, nil) for frames that are not /inbox EVENT packets.
func DecodeEmitterFrame(raw []byte) (*RemoteEvent, error) {
	var frame []any
	if err := msgpack.Unmarshal(raw, &frame); err != nil {
		return nil, fmt.Errorf("msgpack: %w", err)
	}
	if len(frame) != 3 || frame[0] != "emitter" {
		return nil, nil
	}
	packet, ok := frame[1].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("packet is %T, want map", frame[1])
	}
	if nsp, _ := packet["nsp"].(string); nsp != events.Namespace {
		return nil, nil
	}
	if !isEventPacketType(packet["type"]) {
		return nil, nil
	}
	data, ok := packet["data"].([]any)
	if !ok || len(data) < 2 {
		return nil, fmt.Errorf("packet data is not [name, payload]")
	}
	name, ok := data[0].(string)
	if !ok || name == "" {
		return nil, fmt.Errorf("packet data[0] is not an event name")
	}
	payloadJSON, err := json.Marshal(data[1])
	if err != nil {
		return nil, fmt.Errorf("re-encode payload: %w", err)
	}
	ev := &RemoteEvent{Name: name, PayloadJSON: payloadJSON}
	if payload, ok := data[1].(map[string]any); ok {
		ev.EventID, _ = payload["id"].(string)
	}
	if opts, ok := frame[2].(map[string]any); ok {
		ev.Rooms = stringSlice(opts["rooms"])
		ev.Except = stringSlice(opts["except"])
	}
	return ev, nil
}

// isEventPacketType accepts Socket.IO PacketType.EVENT (2) in any
// msgpack integer width.
func isEventPacketType(v any) bool {
	switch n := v.(type) {
	case int:
		return n == 2
	case int8:
		return n == 2
	case int16:
		return n == 2
	case int32:
		return n == 2
	case int64:
		return n == 2
	case uint:
		return n == 2
	case uint8:
		return n == 2
	case uint16:
		return n == 2
	case uint32:
		return n == 2
	case uint64:
		return n == 2
	case float32:
		return n == 2
	case float64:
		return n == 2
	}
	return false
}

func stringSlice(v any) []string {
	list, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(list))
	for _, item := range list {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}
