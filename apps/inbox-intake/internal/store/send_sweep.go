package store

import (
	"context"
	"encoding/json"
	"fmt"
)

// Packet42-D Go sweep parity (prep, flag OFF, Go still 0 live
// traffic, standalone service end state): the D4 stuck-QUEUED
// sweep legs and the exhausted markFailed leg existed only on
// the Node claim closure (inbox-claim-outbox-drizzle.
// repository.ts stuckQueued/stuckExhaustedCount/failSend
// owner=null, packet37-B). A standalone Go sender needs the
// identical legs or a lost enqueue / exhausted job on a
// Go-owned tenant has no recovery path once Node retires.
// Same SQL contract: row-as-outbox, 120s DB-clock lease,
// owner-fenced, NOT LIVE_CLAIM verbatim, age from createdAt
// (claim stamps bump updatedAt), attempts budget D8=5.
// Enqueue/alert stay the caller's (single target per tenant,
// never both queues); this is only the store boundary.

// StuckQueuedSeconds is D4=A: QUEUED older than this with no
// live claim is stuck (Node INBOX_STUCK_QUEUED_SECONDS).
const StuckQueuedSeconds = 300

// SendMaxAttempts is the D8 retry budget (Node
// INBOX_SEND_MAX_ATTEMPTS; sender MaxAttempts default).
// At/over it a stuck row is exhausted: alert-only, the sweep
// never grants a second provider budget.
const SendMaxAttempts = 5

// StuckQueuedRow mirrors Node InboxStuckQueuedRow, plus
// Packet44-D actor/approval stamp fields (below).
type StuckQueuedRow struct {
	ID           string
	SenderUserID *string
	Attempts     int
	// ActorKind/ActorUserID/ApprovalState are the row's
	// existing metadata.send stamp verbatim (empty when the
	// row was never claimed — lost enqueue at create).
	// Packet44-D: the sweep must re-enqueue under the
	// ORIGINAL actor/approval, never forge staff/approved:
	// a pending/rejected AI draft (actor=ai,
	// approvalState=pending, SENDS.md §2.5 seam) stuck >5m
	// would otherwise be swept as staff-approved and reach
	// a provider with no human approval, and a system
	// auto-reply would be misattributed to staff. Node's
	// sweep still forges staff/approved (buildGoSendJob) —
	// pinned divergence, Node leg owed the same fix before
	// any AI-pending row can exist on a swept tenant.
	ActorKind     string
	ActorUserID   *string
	ApprovalState string
	// AgeSeconds is seconds since createdAt (wall-as-UTC),
	// for alerting.
	AgeSeconds int
}

// SweepStore is the D4 recovery boundary, separate from
// SendStore so the sender path is untouched. Both
// PostgresStore and MemoryStore implement it.
type SweepStore interface {
	// StuckQueued lists recoverable stuck rows for one
	// tenant: OUTBOUND QUEUED, created over olderThanSeconds
	// ago (<=0 = StuckQueuedSeconds), no live claim, retry
	// budget remaining. Oldest first, bounded by limit
	// (<=0 = 100). The caller re-enqueues each to the
	// tenant's single target; the claim fence makes a
	// duplicate job a no-op.
	StuckQueued(ctx context.Context, tenantID string, olderThanSeconds, limit int) ([]StuckQueuedRow, error)

	// StuckExhaustedCount counts exhausted-but-QUEUED rows
	// (attempts at/over budget, stuck, no live claim): the
	// processor should have marked these FAILED, so the
	// sweep alerts and never re-enqueues them.
	StuckExhaustedCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error)

	// MarkSendFailed is Node failSend(owner=null): QUEUED ->
	// FAILED, tenant-scoped, refusing rows under a live
	// claim (a stale exhausted job must not flip a row a
	// new owner is sending). applied=false when fenced out,
	// not QUEUED, or cross-tenant. Stamp merge preserves
	// parts/actor/unknown keys exactly like Node.
	MarkSendFailed(ctx context.Context, tenantID, messageID, reason string, countAttempt bool) (applied bool, err error)
}

// liveClaimSQL is Node LIVE_CLAIM verbatim (alias m).
const liveClaimSQL = `(
	COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
	AND (m.metadata -> 'send' ->> 'claimUntil') IS NOT NULL
	AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz > now()
)`

func stuckDefaults(olderThanSeconds, limit int) (int, int) {
	if olderThanSeconds <= 0 {
		olderThanSeconds = StuckQueuedSeconds
	}
	if limit <= 0 {
		limit = 100
	}
	return olderThanSeconds, limit
}

func (s *PostgresStore) StuckQueued(ctx context.Context, tenantID string, olderThanSeconds, limit int) ([]StuckQueuedRow, error) {
	olderThanSeconds, limit = stuckDefaults(olderThanSeconds, limit)
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, `
		SELECT m.id, m."senderUserId", m.attempts,
			extract(epoch FROM ((now() AT TIME ZONE 'UTC') - m."createdAt"))::int
			AS "ageSeconds",
			COALESCE(m.metadata -> 'send' -> 'actor' ->> 'kind', ''),
			m.metadata -> 'send' -> 'actor' ->> 'userId',
			COALESCE(m.metadata -> 'send' ->> 'approvalState', '')
			FROM "InboxMessage" m
		WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
			AND m.status = 'QUEUED'
			AND m."createdAt" < ((now() AT TIME ZONE 'UTC') - make_interval(secs => $2))
			AND m.attempts < $3 AND NOT `+liveClaimSQL+`
		ORDER BY m."createdAt" ASC, m.id ASC LIMIT $4`,
		tenantID, olderThanSeconds, SendMaxAttempts, limit)
	if err != nil {
		return nil, fmt.Errorf("stuck queued: %w", err)
	}
	defer rows.Close()
	var out []StuckQueuedRow
	for rows.Next() {
		var r StuckQueuedRow
		if err := rows.Scan(&r.ID, &r.SenderUserID, &r.Attempts, &r.AgeSeconds,
			&r.ActorKind, &r.ActorUserID, &r.ApprovalState); err != nil {
			return nil, fmt.Errorf("stuck queued scan: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("stuck queued: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *PostgresStore) StuckExhaustedCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error) {
	olderThanSeconds, _ = stuckDefaults(olderThanSeconds, 0)
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var n int
	if err := tx.QueryRow(ctx, `
		SELECT count(*)::int AS n FROM "InboxMessage" m
		WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
			AND m.status = 'QUEUED'
			AND m."createdAt" < ((now() AT TIME ZONE 'UTC') - make_interval(secs => $2))
			AND m.attempts >= $3 AND NOT `+liveClaimSQL,
		tenantID, olderThanSeconds, SendMaxAttempts).Scan(&n); err != nil {
		return 0, fmt.Errorf("stuck exhausted count: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return n, nil
}

func (s *PostgresStore) MarkSendFailed(ctx context.Context, tenantID, messageID, reason string, countAttempt bool) (bool, error) {
	// Node stampPatch + MERGE_STAMP: explicit nulls, merged
	// into the existing send stamp (parts/actor/unknown keys
	// survive), updatedAt on the DB clock.
	patch, err := json.Marshal(map[string]any{
		"claimOwner":    nil,
		"claimUntil":    nil,
		"outcome":       "failed",
		"reason":        reason,
		"nextAttemptAt": nil,
	})
	if err != nil {
		return false, err
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tag, err := tx.Exec(ctx, `
		UPDATE "InboxMessage" m SET status = 'FAILED',
			"lastError" = $3,
			attempts = m.attempts + CASE WHEN $4 THEN 1 ELSE 0 END,
			metadata = jsonb_set(
				COALESCE(m.metadata, '{}'::jsonb) ||
				jsonb_build_object('send',
					COALESCE(m.metadata -> 'send', '{}'::jsonb) || $5::jsonb),
				'{send,updatedAt}', to_jsonb(now())),
			"updatedAt" = (now() AT TIME ZONE 'UTC')
		WHERE m.tenant_id = $1::uuid AND m.id = $2
			AND m.status = 'QUEUED' AND NOT `+liveClaimSQL,
		tenantID, messageID, reason, countAttempt, patch)
	if err != nil {
		return false, fmt.Errorf("mark send failed: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

var _ SweepStore = (*PostgresStore)(nil)
