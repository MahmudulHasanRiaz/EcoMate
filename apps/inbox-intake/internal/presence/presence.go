// Package presence is the cross-replica presence + viewer-lock
// registry for the realtime gateway (Round 2 Step 3).
//
// Node keeps viewer locks in a per-process Map
// (inbox-events.service.ts) and counts presence via the Redis
// adapter's fetchSockets() — both break or cost a round-trip at
// replica 2. Here both live in Redis when configured:
//
//   - Viewer lock: key inbox:viewer:{tenant}:{conversation}, value
//     "userId\x1fname\x1fsinceRFC3339", PX 45000. Acquire / heartbeat
//     / force / release are single Lua scripts (atomic CAS), so two
//     replicas can never both hold the lock and a heartbeat after
//     expiry can never resurrect a stolen lock (extend-if-owner
//     only, never create). Semantics are Node's exactly: same-user
//     rejoin OK (since preserved), other-user refused with the
//     viewer, owner/admin force-acquire returns the evicted viewer.
//   - Presence: hash inbox:presence:{tenant}:{conversation}, field =
//     socket id, value = "actor|expiryUnixMs". Join/leave/refresh
//     maintain it; Counts reconciles (expired fields pruned) before
//     counting, so a crashed replica's sockets age out within the
//     entry TTL instead of counting forever.
//
// Without Redis, memory implementations with identical semantics
// serve single-replica/dev runs (main logs that loudly). Counts
// then cover this process only — and even with Redis they cover
// Go-gateway sockets only: Node-connected sockets are not in the
// registry (Node counts via fetchSockets, equally blind to Go
// sockets). Per-tenant realtime cutover (plan §3 Step 6) is what
// makes the counts exact; a mixed tenant undercounts on both sides.
package presence

import (
	"context"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
)

// ViewerLockTTL mirrors Node's VIEWER_LOCK_TTL_MS (45s; the client
// heartbeats every ~15s).
const ViewerLockTTL = 45 * time.Second

// PresenceEntryTTL bounds how long a socket counts as present
// without a refresh (gateway refreshes on its 25s ping tick).
const PresenceEntryTTL = 60 * time.Second

// ViewerLocks is the one-staff-viewer-per-conversation registry.
type ViewerLocks interface {
	// TryAcquire: same-user rejoin OK; other-user refused with the
	// current viewer (ok=false). An error means the registry is
	// unavailable — callers fail closed, never silently double-view.
	TryAcquire(ctx context.Context, tenantID, conversationID, userID, name string) (ok bool, viewer *events.Viewer, err error)
	// ForceAcquire takes the lock unconditionally (owner/admin
	// override) and returns the evicted viewer, if any.
	ForceAcquire(ctx context.Context, tenantID, conversationID, userID, name string) (evicted *events.Viewer, err error)
	// Heartbeat extends the lock iff userID still owns it. It never
	// creates a lock: after expiry/steal it returns false.
	Heartbeat(ctx context.Context, tenantID, conversationID, userID string) bool
	// Release drops the lock iff userID owns it (empty userID =
	// unconditional, Node parity). True when a lock was removed.
	Release(ctx context.Context, tenantID, conversationID, userID string) bool
	// ViewerFor returns the current viewer or nil when free/expired.
	ViewerFor(ctx context.Context, tenantID, conversationID string) (*events.Viewer, error)
}

// Presence counts admins/visitors present in a conversation room.
type Presence interface {
	Join(ctx context.Context, tenantID, conversationID, socketID, actor string) error
	Leave(ctx context.Context, tenantID, conversationID, socketID string) error
	Refresh(ctx context.Context, tenantID, conversationID, socketID, actor string) error
	Counts(ctx context.Context, tenantID, conversationID string) (events.Presence, error)
}

func viewerKey(tenantID, conversationID string) string {
	return "inbox:viewer:" + tenantID + ":" + conversationID
}

func presenceKey(tenantID, conversationID string) string {
	return "inbox:presence:" + tenantID + ":" + conversationID
}

// Lock value encoding: unit-separator joined, sanitised on write so
// a display name can never break parsing.
const fieldSep = "\x1f"

func encodeViewer(userID, name, since string) string {
	return sanitize(userID) + fieldSep + sanitize(name) + fieldSep + since
}

func sanitize(s string) string {
	return strings.NewReplacer(fieldSep, " ", "\n", " ", "\r", " ").Replace(s)
}

func decodeViewer(raw string) *events.Viewer {
	parts := strings.SplitN(raw, fieldSep, 3)
	if len(parts) != 3 || parts[0] == "" {
		return nil
	}
	return &events.Viewer{UserID: parts[0], Name: parts[1], Since: parts[2]}
}
