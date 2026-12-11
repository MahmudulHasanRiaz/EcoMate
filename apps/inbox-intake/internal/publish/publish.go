// Package publish delivers realtime events to connected clients.
//
// Two channels, one event:
//  1. Socket.IO rooms, via the @socket.io/redis-emitter v5 wire format
//     (the same format Node's InboxEventsService uses): MessagePack
//     ["emitter", {type:2, data:[eventName, payload], nsp:"/inbox"},
//     {rooms:[...], flags:{}, except:[]}] published to
//     "socket.io#/inbox#" (+ "<room>#" when exactly one room). The
//     Node gateway's Redis adapter decodes this and fans it out to its
//     sockets, so clients connected to Node see Go-published events
//     with zero client change.
//  2. The versioned durable envelope (events.Envelope, version 1) as
//     JSON on Redis channel "inbox.events.v1" for consumers that do
//     not speak Socket.IO (Node backend consumer, future AI service).
//
// Publisher is an interface: MemoryPublisher records deliveries for
// tests and for running without Redis; RedisPublisher does the real
// fan-out. Room routing (which rooms an event goes to) lives in
// events.RoomsFor and is shared by both.
package publish

import (
	"context"
	"sync"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
)

// Publisher delivers one event to its rooms.
type Publisher interface {
	Publish(ctx context.Context, ev events.Event) error
}

// MemoryPublisher records every publish in memory. Tests assert on
// Events (Socket.IO payloads) and Envelopes (versioned durable form).
type MemoryPublisher struct {
	mu        sync.Mutex
	Events    []events.Event
	Envelopes []events.Envelope
	// Deliveries records (eventID, room) pairs, mirroring what the
	// Redis emitter would publish per room.
	Deliveries []Delivery
}

// Delivery is one (event, room) fan-out.
type Delivery struct {
	EventID string
	Room    string
}

func NewMemoryPublisher() *MemoryPublisher { return &MemoryPublisher{} }

func (p *MemoryPublisher) Publish(_ context.Context, ev events.Event) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.Events = append(p.Events, ev)
	p.Envelopes = append(p.Envelopes, events.Envelope{Version: events.EnvelopeVersion, Event: ev})
	for _, room := range events.RoomsFor(ev) {
		p.Deliveries = append(p.Deliveries, Delivery{EventID: ev.ID, Room: room})
	}
	return nil
}

// DiscardPublisher drops events. Production no-Redis mode uses it
// instead of MemoryPublisher: recording every event forever is an
// unbounded memory leak in a long-lived process (local sockets still
// receive events through the Fanout's LocalPublisher).
type DiscardPublisher struct{}

func (DiscardPublisher) Publish(_ context.Context, _ events.Event) error { return nil }

// PublishAll publishes each event in order, stopping at the first error.
func PublishAll(ctx context.Context, pub Publisher, evs []events.Event) error {
	for _, ev := range evs {
		if err := pub.Publish(ctx, ev); err != nil {
			return err
		}
	}
	return nil
}

// Snapshot returns copies of the recorded events/envelopes/deliveries.
func (p *MemoryPublisher) Snapshot() ([]events.Event, []events.Envelope, []Delivery) {
	p.mu.Lock()
	defer p.mu.Unlock()
	evs := append([]events.Event(nil), p.Events...)
	env := append([]events.Envelope(nil), p.Envelopes...)
	del := append([]Delivery(nil), p.Deliveries...)
	return evs, env, del
}

// Reset clears recorded state (test helper).
func (p *MemoryPublisher) Reset() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.Events = nil
	p.Envelopes = nil
	p.Deliveries = nil
}
