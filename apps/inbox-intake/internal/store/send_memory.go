package store

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// MemoryStore send-path implementation (Step 4). Same semantics as
// PostgresStore under one mutex: atomic claim with lease, owner-
// guarded progress/finalize, single-flight token refresh. The
// refresh callback runs WITHOUT the store mutex held (it makes a
// provider HTTP call) but under a per-connection refresh lock, so
// concurrent sends still cause exactly one refresh.

// SeedConnection registers a channel connection (tests/dev;
// Postgres reads the real InboxChannelConnection row).
func (s *MemoryStore) SeedConnection(conn *Connection) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := *conn
	s.connections[conn.TenantID+"|"+conn.ID] = &cp
}

// ConnectionSnapshot returns a copy of a seeded connection (tests).
func (s *MemoryStore) ConnectionSnapshot(tenantID, connectionID string) *Connection {
	s.mu.Lock()
	defer s.mu.Unlock()
	conn := s.connections[tenantID+"|"+connectionID]
	if conn == nil {
		return nil
	}
	cp := *conn
	return &cp
}

func cloneSendStamp(st *domain.SendStamp) *domain.SendStamp {
	if st == nil {
		return nil
	}
	cp := *st
	cp.Parts = append([]domain.SendPartRecord(nil), st.Parts...)
	if st.Extra != nil {
		cp.Extra = make(map[string]json.RawMessage, len(st.Extra))
		for k, v := range st.Extra {
			cp.Extra[k] = v
		}
	}
	return &cp
}

func (s *MemoryStore) ClaimSend(_ context.Context, tenantID, messageID string, stamp ClaimStamp) (SendContext, ClaimOutcome, error) {
	if err := requireTenant(tenantID); err != nil {
		return SendContext{}, "", err
	}
	// Packet54-D non-live claim stamp fence (PG/Node parity).
	if stamp.Owner == "" {
		return SendContext{}, "", errEmptyClaimOwner
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.messages[messageID]
	if !ok || m.TenantID != tenantID {
		return SendContext{}, ClaimNotFound, nil
	}
	// Packet60-D soft-deleted fence (PG/Node parity).
	if m.Status != domain.StatusQueued || m.Direction != domain.DirectionOutbound ||
		m.DeletedAt != nil {
		return SendContext{}, ClaimNotQueued, nil
	}
	// Packet49-D stamp-approval gate (PG/Node parity).
	stampApproval := ""
	if m.Send != nil {
		stampApproval = m.Send.ApprovalState
	}
	if approvalHeld(stampApproval, stamp.ApprovalState) {
		return SendContext{}, ClaimHeldApproval, nil
	}
	// Packet50-D exhausted-budget gate (PG/Node parity).
	if attemptsExhausted(m.Attempts) { // Packet58-D: negative = exhausted
		return SendContext{}, ClaimExhausted, nil
	}
	now := nowMS()
	// Packet53-D same-owner live-lease fence (PG/Node
	// parity): a live lease refuses every claim, same
	// owner included (process-wide worker owner — a
	// duplicate job copy must not double-send).
	// Packet57-D horizon (PG/Node parity): beyond-
	// horizon claimUntil is not a live lease.
	if m.Send != nil && m.Send.ClaimOwner != "" &&
		stampTimeWithinHorizon(m.Send.ClaimUntil, now) {
		return SendContext{}, ClaimAlreadyClaimed, nil
	}
	// Packet51-D deferred-backoff gate (PG/Node parity);
	// Packet57-D horizon: beyond-horizon nextAttemptAt
	// is not a deferral.
	if m.Send != nil &&
		stampTimeWithinHorizon(m.Send.NextAttemptAt, now) {
		return SendContext{}, ClaimDeferred, nil
	}
	conv := s.conversations[m.ConversationID]
	if conv == nil || conv.TenantID != tenantID {
		return SendContext{}, ClaimNotFound, nil
	}
	// Packet61-D malformed-channel + Packet62/63-D
	// thread + Packet65-D connectionId + Packet64-D
	// content fence (PG/Node parity).
	if !validSendConversation(conv) ||
		!deliverableSendContent(m) {
		return SendContext{}, ClaimNotQueued, nil
	}
	// Stamp/refresh the claim, preserving delivered-part progress.
	// Packet54-D: non-positive lease clamps to D1 default.
	leaseUntil := effectiveLeaseUntil(now, stamp.LeaseUntil)
	prev := m.Send
	next := &domain.SendStamp{
		Version:        1,
		IdempotencyKey: domain.IdempotencyKeyFor(m.ID),
		Actor:          stamp.Actor,
		ApprovalState:  stamp.ApprovalState,
		ClaimOwner:     stamp.Owner,
		ClaimUntil:     &leaseUntil,
		UpdatedAt:      &now,
	}
	if prev != nil {
		next.Parts = prev.Parts
		next.Extra = prev.Extra
		if next.Actor.Kind == "" {
			next.Actor = prev.Actor
		}
		if next.ApprovalState == "" {
			next.ApprovalState = prev.ApprovalState
		}
	}
	// Node claim parity (see PostgresStore.ClaimSend).
	if next.Actor.Kind == "" {
		next.Actor = domain.SendActor{Kind: domain.ActorStaff, UserID: m.SenderUserID}
	}
	if next.ApprovalState == "" {
		next.ApprovalState = domain.ApprovalApproved
	}
	m.Send = next
	m.UpdatedAt = &now

	ctx := SendContext{
		Message:      s.namedLocked(cloneMessage(m)),
		Conversation: cloneConversation(conv),
	}
	if m.ReplyToMessageID != nil {
		if target := s.messages[*m.ReplyToMessageID]; target != nil &&
			target.TenantID == tenantID && target.ExternalMessageID != nil {
			ctx.QuotedExternalID = *target.ExternalMessageID
		}
	}
	ctx.Message.Send = cloneSendStamp(next)
	if conn := s.connections[tenantID+"|"+conv.ConnectionID]; conn != nil {
		cp := *conn
		ctx.Connection = &cp
	}
	for _, id := range s.order {
		other := s.messages[id]
		if other.TenantID != tenantID || other.ConversationID != conv.ID {
			continue
		}
		if other.Direction == domain.DirectionInbound {
			if ctx.LastInboundAt == nil || other.CreatedAt.After(*ctx.LastInboundAt) {
				at := other.CreatedAt
				ctx.LastInboundAt = &at
			}
		}
	}
	if ctx.LastInboundAt != nil {
		for _, id := range s.order {
			other := s.messages[id]
			if other.TenantID != tenantID || other.ConversationID != conv.ID || other.ID == m.ID {
				continue
			}
			if other.Direction == domain.DirectionOutbound &&
				(other.Status == domain.StatusSent || other.Status == domain.StatusDelivered || other.Status == domain.StatusRead) &&
				other.CreatedAt.After(*ctx.LastInboundAt) {
				ctx.OutboundSinceInbound++
			}
		}
	}
	return ctx, ClaimWon, nil
}

func (s *MemoryStore) ownedQueuedLocked(tenantID, messageID, owner string) (*domain.Message, bool) {
	// Packet54-D: empty owner never owns a row.
	if owner == "" {
		return nil, false
	}
	m, ok := s.messages[messageID]
	if !ok || m.TenantID != tenantID || m.Status != domain.StatusQueued {
		return nil, false
	}
	if m.Send == nil || m.Send.ClaimOwner != owner {
		return nil, false
	}
	return m, true
}

func (s *MemoryStore) RecordSendPart(_ context.Context, tenantID, messageID, owner string, partIndex int, externalID string, leaseUntil time.Time) error {
	if err := requireTenant(tenantID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.ownedQueuedLocked(tenantID, messageID, owner)
	if !ok {
		return errors.New("send claim lost")
	}
	found := false
	for i, p := range m.Send.Parts {
		if p.Index == partIndex {
			m.Send.Parts[i].ExternalID = externalID
			found = true
		}
	}
	if !found {
		m.Send.Parts = append(m.Send.Parts, domain.SendPartRecord{Index: partIndex, ExternalID: externalID})
	}
	if externalID != "" {
		m.ExternalMessageID = &externalID
		s.msgByExternal[tenantID+"|"+externalID] = m.ID
	}
	now := nowMS()
	// Packet54-D: extension clamps like the claim stamp.
	until := effectiveLeaseUntil(now, leaseUntil)
	m.Send.ClaimUntil = &until
	m.Send.UpdatedAt = &now
	m.UpdatedAt = &now
	return nil
}

func (s *MemoryStore) CompleteSend(_ context.Context, tenantID, messageID, owner, externalID string) (*domain.Message, bool, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.ownedQueuedLocked(tenantID, messageID, owner)
	if !ok {
		return nil, false, nil
	}
	now := nowMS()
	m.Status = domain.StatusSent
	if externalID != "" {
		m.ExternalMessageID = &externalID
		s.msgByExternal[tenantID+"|"+externalID] = m.ID
	}
	m.Attempts++
	m.LastError = nil
	m.Send.ClaimOwner = ""
	m.Send.ClaimUntil = nil
	m.Send.Outcome = "sent"
	m.Send.Reason = ""
	m.Send.NextAttemptAt = nil
	m.Send.UpdatedAt = &now
	m.UpdatedAt = &now
	out := s.namedLocked(cloneMessage(m))
	out.Send = cloneSendStamp(m.Send)
	return out, true, nil
}

func (s *MemoryStore) FailSend(_ context.Context, tenantID, messageID, owner, reason string, countAttempt bool) (*domain.Message, bool, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.ownedQueuedLocked(tenantID, messageID, owner)
	if !ok {
		return nil, false, nil
	}
	now := nowMS()
	m.Status = domain.StatusFailed
	m.LastError = &reason
	if countAttempt {
		m.Attempts++
	}
	m.Send.ClaimOwner = ""
	m.Send.ClaimUntil = nil
	m.Send.Outcome = "failed"
	m.Send.Reason = reason
	m.Send.NextAttemptAt = nil
	m.Send.UpdatedAt = &now
	m.UpdatedAt = &now
	out := s.namedLocked(cloneMessage(m))
	out.Send = cloneSendStamp(m.Send)
	return out, true, nil
}

func (s *MemoryStore) ReleaseSendForRetry(_ context.Context, tenantID, messageID, owner, reason string, nextAttemptAt time.Time) error {
	if err := requireTenant(tenantID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.ownedQueuedLocked(tenantID, messageID, owner)
	if !ok {
		return errors.New("send claim lost")
	}
	now := nowMS()
	m.Attempts++
	m.LastError = &reason
	m.Send.ClaimOwner = ""
	m.Send.ClaimUntil = nil
	m.Send.Reason = reason
	m.Send.NextAttemptAt = &nextAttemptAt
	m.Send.UpdatedAt = &now
	m.UpdatedAt = &now
	return nil
}

func (s *MemoryStore) RefreshConnectionToken(ctx context.Context, tenantID, connectionID string, refreshBefore time.Time, refresh TokenRefreshFunc) (*Connection, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	// Per-connection single-flight via a dedicated mutex map would
	// need its own lock; the refresh lock is a second mutex field
	// guarded by s.mu. Simpler and correct for tests/dev: serialize
	// refreshes on one mutex (production Postgres locks per row).
	s.refreshMu.Lock()
	defer s.refreshMu.Unlock()

	s.mu.Lock()
	conn := s.connections[tenantID+"|"+connectionID]
	if conn == nil {
		s.mu.Unlock()
		return nil, ErrNotFound
	}
	current := *conn
	s.mu.Unlock()

	if current.TokenExpiresAt != nil && !current.TokenExpiresAt.Before(refreshBefore) {
		return &current, nil // another worker already refreshed
	}
	accessEnc, refreshEnc, expiresAt, err := refresh(ctx, &current)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stored := s.connections[tenantID+"|"+connectionID]
	if stored == nil {
		return nil, ErrNotFound
	}
	stored.AccessTokenEnc = &accessEnc
	if refreshEnc != nil {
		stored.RefreshTokenEnc = refreshEnc
	}
	stored.TokenExpiresAt = expiresAt
	cp := *stored
	return &cp, nil
}

// Packet42-D sweep parity (see send_sweep.go): same
// predicates as the Postgres/Node legs under the store mutex.
func liveClaimed(m *domain.Message, now time.Time) bool {
	// Packet57-D horizon (PG/Node parity).
	return m.Send != nil && m.Send.ClaimOwner != "" &&
		stampTimeWithinHorizon(m.Send.ClaimUntil, now)
}

// deferredStamp is the Packet46/51-D backoff deferral
// with the Packet57-D horizon bound (PG/Node parity).
func deferredStamp(m *domain.Message, now time.Time) bool {
	return m.Send != nil &&
		stampTimeWithinHorizon(m.Send.NextAttemptAt, now)
}

// stuckClass is the Packet46-D eligibility split, identical
// to the Postgres/Node predicates: recoverable (relay batch),
// heldApproval (alert-only count), exhausted (alert-only
// count). A future nextAttemptAt defers recoverable only.
type stuckClass int

const (
	stuckRecoverable stuckClass = iota
	stuckHeldApproval
	stuckExhausted
)

// stuckAge is the Packet59-D malformed-createdAt
// predicate (PG stuckAgeSQL / Node STUCK_AGE parity):
// older than the D4 threshold, or createdAt beyond
// the same horizon in the future (malformed in
// effect; in-horizon skew stays in-flight).
func stuckAge(createdAt, now time.Time, olderThanSeconds int) bool {
	horizon := time.Duration(olderThanSeconds) * time.Second
	return createdAt.Before(now.Add(-horizon)) ||
		createdAt.After(now.Add(horizon))
}

// stuckAgeSeconds saturates AgeSeconds to [0, 2^31-1]
// (Packet59-D PG/Node parity): an ancient createdAt
// must not overflow the projection, a far-future one
// floors at 0.
func stuckAgeSeconds(createdAt, now time.Time) int {
	age := now.Sub(createdAt).Seconds()
	if age < 0 {
		return 0
	}
	if age > maxStuckAgeSeconds {
		return maxStuckAgeSeconds
	}
	return int(age)
}

func approvalEligible(m *domain.Message) bool {
	return m.Send == nil || m.Send.ApprovalState == "" ||
		m.Send.ApprovalState == domain.ApprovalApproved
}

func (s *MemoryStore) stuckLocked(tenantID string, olderThanSeconds int, class stuckClass) []*domain.Message {
	now := nowMS()
	var out []*domain.Message
	for _, id := range s.order {
		m := s.messages[id]
		if m.TenantID != tenantID || m.Direction != domain.DirectionOutbound ||
			m.Status != domain.StatusQueued || m.DeletedAt != nil ||
			!stuckAge(m.CreatedAt, now, olderThanSeconds) ||
			liveClaimed(m, now) {
			continue
		}
		// Packet61/62/63-D malformed-channel/empty/whitespace-thread
		// fence (PG/Node parity): conversation must
		// exist in-tenant, canonical channel, recipient.
		if conv := s.conversations[m.ConversationID]; conv == nil ||
			conv.TenantID != tenantID || !validSendConversation(conv) ||
			!deliverableSendContent(m) {
			continue
		}
		switch class {
		case stuckExhausted:
			if !attemptsExhausted(m.Attempts) {
				continue
			}
		case stuckHeldApproval:
			if attemptsExhausted(m.Attempts) || approvalEligible(m) {
				continue
			}
		default: // recoverable
			if attemptsExhausted(m.Attempts) || !approvalEligible(m) ||
				deferredStamp(m, now) {
				continue
			}
		}
		out = append(out, m)
	}
	// Packet59-D: far-future malformed first (PG/Node
	// ORDER BY parity), then oldest-first.
	horizon := now.Add(time.Duration(olderThanSeconds) * time.Second)
	sort.Slice(out, func(i, j int) bool {
		fi, fj := out[i].CreatedAt.After(horizon), out[j].CreatedAt.After(horizon)
		if fi != fj {
			return fi
		}
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *MemoryStore) StuckQueued(_ context.Context, tenantID string, olderThanSeconds, limit int) ([]StuckQueuedRow, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	olderThanSeconds, limit = stuckDefaults(olderThanSeconds, limit)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := nowMS()
	var out []StuckQueuedRow
	for _, m := range s.stuckLocked(tenantID, olderThanSeconds, stuckRecoverable) {
		if len(out) >= limit {
			break
		}
		row := StuckQueuedRow{
			ID: m.ID, SenderUserID: m.SenderUserID, Attempts: m.Attempts,
			AgeSeconds: stuckAgeSeconds(m.CreatedAt, now),
		}
		if m.Send != nil { // Packet44-D stamp parity (PG leg)
			row.ActorKind = m.Send.Actor.Kind
			row.ActorUserID = m.Send.Actor.UserID
			row.ApprovalState = m.Send.ApprovalState
		}
		out = append(out, row)
	}
	return out, nil
}

func (s *MemoryStore) StuckExhaustedCount(_ context.Context, tenantID string, olderThanSeconds int) (int, error) {
	if err := requireTenant(tenantID); err != nil {
		return 0, err
	}
	olderThanSeconds, _ = stuckDefaults(olderThanSeconds, 0)
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.stuckLocked(tenantID, olderThanSeconds, stuckExhausted)), nil
}

func (s *MemoryStore) StuckHeldApprovalCount(_ context.Context, tenantID string, olderThanSeconds int) (int, error) {
	if err := requireTenant(tenantID); err != nil {
		return 0, err
	}
	olderThanSeconds, _ = stuckDefaults(olderThanSeconds, 0)
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.stuckLocked(tenantID, olderThanSeconds, stuckHeldApproval)), nil
}

func (s *MemoryStore) MarkSendFailed(_ context.Context, tenantID, messageID, reason string, countAttempt bool) (bool, error) {
	if err := requireTenant(tenantID); err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.messages[messageID]
	now := nowMS()
	// Packet52-D ownerless-markFailed gate (PG/Node parity):
	// OUTBOUND only, not held for approval, not deferred
	// by a future nextAttemptAt; exhausted still flips.
	// Packet60-D: a soft-deleted row flips even when
	// held/deferred (terminal cleanup), still refused
	// under a live claim. Packet61/62-D: same for a
	// malformed-channel / empty/whitespace-thread / cross-tenant row.
	conv := (*domain.Conversation)(nil)
	if ok {
		conv = s.conversations[m.ConversationID]
	}
	terminal := ok && (m.DeletedAt != nil || conv == nil ||
		conv.TenantID != tenantID || !validSendConversation(conv) ||
		!deliverableSendContent(m))
	if !ok || m.TenantID != tenantID || m.Status != domain.StatusQueued ||
		m.Direction != domain.DirectionOutbound ||
		liveClaimed(m, now) ||
		(!terminal && (!approvalEligible(m) ||
			deferredStamp(m, now))) {
		return false, nil
	}
	m.Status = domain.StatusFailed
	m.LastError = &reason
	if countAttempt {
		m.Attempts++
	}
	if m.Send == nil {
		m.Send = &domain.SendStamp{}
	}
	m.Send.ClaimOwner = ""
	m.Send.ClaimUntil = nil
	m.Send.Outcome = "failed"
	m.Send.Reason = reason
	m.Send.NextAttemptAt = nil
	m.Send.UpdatedAt = &now
	m.UpdatedAt = &now
	return true, nil
}

var _ SendStore = (*MemoryStore)(nil)
var _ SweepStore = (*MemoryStore)(nil)
