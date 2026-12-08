package presence

import (
	"context"
	"sync"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
)

// ---------------------------------------------------------------------------
// Memory implementations (single-replica/dev; identical semantics)
// ---------------------------------------------------------------------------

type memoryViewerEntry struct {
	userID     string
	name       string
	since      time.Time
	lastSeenAt time.Time
}

// MemoryViewerLocks mirrors Node's in-memory registry, with the
// check-then-set race fixed (one mutex across check + write).
type MemoryViewerLocks struct {
	mu      sync.Mutex
	entries map[string]memoryViewerEntry
}

func NewMemoryViewerLocks() *MemoryViewerLocks {
	return &MemoryViewerLocks{entries: map[string]memoryViewerEntry{}}
}

func (v *MemoryViewerLocks) fresh(e memoryViewerEntry, now time.Time) bool {
	return now.Sub(e.lastSeenAt) < ViewerLockTTL
}

func (v *MemoryViewerLocks) viewerLocked(key string, now time.Time) *events.Viewer {
	e, ok := v.entries[key]
	if !ok || !v.fresh(e, now) {
		delete(v.entries, key)
		return nil
	}
	return &events.Viewer{UserID: e.userID, Name: e.name, Since: e.since.UTC().Format(time.RFC3339Nano)}
}

func (v *MemoryViewerLocks) ViewerFor(_ context.Context, tenantID, conversationID string) (*events.Viewer, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.viewerLocked(viewerKey(tenantID, conversationID), time.Now()), nil
}

func (v *MemoryViewerLocks) TryAcquire(_ context.Context, tenantID, conversationID, userID, name string) (bool, *events.Viewer, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	key := viewerKey(tenantID, conversationID)
	now := time.Now()
	if existing := v.viewerLocked(key, now); existing != nil && existing.UserID != userID {
		return false, existing, nil
	}
	since := now
	if prev, ok := v.entries[key]; ok && prev.userID == userID {
		since = prev.since
	}
	v.entries[key] = memoryViewerEntry{userID: userID, name: name, since: since, lastSeenAt: now}
	return true, nil, nil
}

func (v *MemoryViewerLocks) ForceAcquire(_ context.Context, tenantID, conversationID, userID, name string) (*events.Viewer, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	key := viewerKey(tenantID, conversationID)
	now := time.Now()
	existing := v.viewerLocked(key, now)
	v.entries[key] = memoryViewerEntry{userID: userID, name: name, since: now, lastSeenAt: now}
	if existing != nil && existing.UserID != userID {
		return existing, nil
	}
	return nil, nil
}

func (v *MemoryViewerLocks) Heartbeat(_ context.Context, tenantID, conversationID, userID string) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	key := viewerKey(tenantID, conversationID)
	e, ok := v.entries[key]
	if !ok || e.userID != userID || !v.fresh(e, time.Now()) {
		return false
	}
	e.lastSeenAt = time.Now()
	v.entries[key] = e
	return true
}

func (v *MemoryViewerLocks) Release(_ context.Context, tenantID, conversationID, userID string) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	key := viewerKey(tenantID, conversationID)
	e, ok := v.entries[key]
	if !ok {
		return false
	}
	if userID != "" && e.userID != userID {
		return false
	}
	delete(v.entries, key)
	return true
}

// Pruned is a tenant/conversation pair whose lock expired.
type Pruned struct {
	TenantID       string
	ConversationID string
}

// Prune drops stale locks (memory only; Redis TTL expires its own).
func (v *MemoryViewerLocks) Prune() []Pruned {
	now := time.Now()
	v.mu.Lock()
	defer v.mu.Unlock()
	var out []Pruned
	for key, e := range v.entries {
		if !v.fresh(e, now) {
			delete(v.entries, key)
			// key = inbox:viewer:{tenant}:{conversation}
			rest := key[len("inbox:viewer:"):]
			for i := 0; i < len(rest); i++ {
				if rest[i] == ':' {
					out = append(out, Pruned{TenantID: rest[:i], ConversationID: rest[i+1:]})
					break
				}
			}
		}
	}
	return out
}

// MemoryPresence counts this process's sockets with the same
// entry-TTL reconciliation as the Redis hash.
type MemoryPresence struct {
	mu      sync.Mutex
	entries map[string]map[string]presenceEntry // presenceKey -> socketID -> entry
}

type presenceEntry struct {
	actor     string
	expiresAt time.Time
}

func NewMemoryPresence() *MemoryPresence {
	return &MemoryPresence{entries: map[string]map[string]presenceEntry{}}
}

func (p *MemoryPresence) Join(_ context.Context, tenantID, conversationID, socketID, actor string) error {
	return p.upsert(tenantID, conversationID, socketID, actor)
}

func (p *MemoryPresence) Refresh(_ context.Context, tenantID, conversationID, socketID, actor string) error {
	return p.upsert(tenantID, conversationID, socketID, actor)
}

func (p *MemoryPresence) upsert(tenantID, conversationID, socketID, actor string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := presenceKey(tenantID, conversationID)
	m := p.entries[key]
	if m == nil {
		m = map[string]presenceEntry{}
		p.entries[key] = m
	}
	m[socketID] = presenceEntry{actor: actor, expiresAt: time.Now().Add(PresenceEntryTTL)}
	return nil
}

func (p *MemoryPresence) Leave(_ context.Context, tenantID, conversationID, socketID string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := presenceKey(tenantID, conversationID)
	if m := p.entries[key]; m != nil {
		delete(m, socketID)
		if len(m) == 0 {
			delete(p.entries, key)
		}
	}
	return nil
}

func (p *MemoryPresence) Counts(_ context.Context, tenantID, conversationID string) (events.Presence, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := presenceKey(tenantID, conversationID)
	now := time.Now()
	var out events.Presence
	for socketID, e := range p.entries[key] {
		if !now.Before(e.expiresAt) {
			delete(p.entries[key], socketID)
			continue
		}
		switch e.actor {
		case "admin":
			out.Admins++
		case "visitor":
			out.Visitors++
		}
	}
	if len(p.entries[key]) == 0 {
		delete(p.entries, key)
	}
	return out, nil
}
