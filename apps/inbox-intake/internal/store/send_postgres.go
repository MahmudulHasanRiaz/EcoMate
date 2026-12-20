package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/jackc/pgx/v5"
)

// PostgresStore send-path implementation (Step 4). Every operation
// is one tenant transaction (set_config first, RLS + explicit
// tenant_id predicates) and locks the message row, so claim /
// progress / finalize are atomic against other Go workers and
// against Node writes to the same row. metadata.send is merged into
// the existing metadata jsonb — no schema fork.
//
// Packet38-D Go parity with the Node claim closure: lease and
// stamp times are DB-clock (now() in the claim tx; the caller
// passes an app-clock LeaseUntil, only its duration is used),
// claim stamp write is conditional (QUEUED + OUTBOUND + no
// live foreign lease) and every ledger write is owner-fenced
// in SQL (not row-lock-reliant alone), part progress also
// stamps externalMessageId like Node, and legacy Node string
// parts / Node part keys survive decode+rewrite (domain).

const connectionCols = `tenant_id::text, id, channel, status, "externalAccountId",
	"accessTokenEnc", "refreshTokenEnc", "tokenExpiresAt", metadata, "lastError"`

func scanConnection(row rowScanner) (*Connection, error) {
	var c Connection
	var metadata []byte
	if err := row.Scan(&c.TenantID, &c.ID, &c.Channel, &c.Status, &c.ExternalAccountID,
		&c.AccessTokenEnc, &c.RefreshTokenEnc, &c.TokenExpiresAt, &metadata, &c.LastError); err != nil {
		return nil, err
	}
	if len(metadata) > 0 {
		_ = json.Unmarshal(metadata, &c.Metadata)
	}
	return &c, nil
}

// lockMessageTx locks one message row inside tx and returns it with
// its raw metadata. ErrNotFound when absent/cross-tenant.
func lockMessageTx(ctx context.Context, tx pgx.Tx, tenantID, messageID string) (*domain.Message, []byte, error) {
	row := tx.QueryRow(ctx, `
		SELECT `+messageCols+`, m.metadata
		FROM "InboxMessage" m`+messageJoins+`
		WHERE m.tenant_id = $1::uuid AND m.id = $2
		FOR UPDATE OF m`, tenantID, messageID)
	// scanMessage consumes messageCols; metadata is selected twice
	// (once inside messageCols, once appended) — scan via a shim.
	var m domain.Message
	var metadata, metadataAgain []byte
	var customerName, firstName, lastName *string
	err := row.Scan(
		&m.TenantID, &m.ID, &m.ConversationID, &m.Direction, &m.Body,
		&m.SenderUserID, &m.ReplyToMessageID, &m.QuotedBody, &m.QuotedDirection,
		&m.QuotedSenderLabel, &m.ExternalMessageID, &m.Status, &m.Attempts, &m.LastError,
		&metadata, &m.MediaStatus, &m.MediaExpiredAt, &m.CreatedAt, &m.UpdatedAt,
		&m.EditedAt, &m.DeletedAt,
		&customerName, &firstName, &lastName, &metadataAgain,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, ErrNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	m.CreatedAt = m.CreatedAt.UTC()
	if m.UpdatedAt != nil {
		u := m.UpdatedAt.UTC()
		m.UpdatedAt = &u
	}
	if err := applyMetadata(&m, metadata); err != nil {
		return nil, nil, fmt.Errorf("decode message metadata: %w", err)
	}
	applySenderName(&m, customerName, firstName, lastName)
	return &m, metadata, nil
}

// dbNowTx is the DB clock, the lease authority (Node
// packet37-A parity): app/DB skew must not reclaim a live
// lease or stamp a born-expired one. Truncated to ms like
// nowMS (TIMESTAMP(3) / Prisma wall-time shape).
func dbNowTx(ctx context.Context, tx pgx.Tx) (time.Time, error) {
	var now time.Time
	if err := tx.QueryRow(ctx, `SELECT now()`).Scan(&now); err != nil {
		return time.Time{}, err
	}
	return now.UTC().Truncate(time.Millisecond), nil
}

// leaseUntilDB stamps exactly the D1 lease on the DB
// clock. Packet54-D: a non-positive duration (past/zero
// LeaseUntil) clamped to the D1 default instead of a
// born-expired lease liveClaimSQL cannot see. Packet55-D:
// the duration is bounded to D1 exactly — a tiny lease
// expires before the provider call (parallel copy
// reclaims, double-send) and a huge lease wedges a
// crashed owner's row beyond claim/sweep/markFailed
// recovery. Caller duration ignored (claim + part-
// progress extension, Node parity).
func leaseUntilDB(dbNow, appLeaseUntil time.Time) time.Time {
	return dbNow.Add(DefaultClaimLease)
}

// writeSendStamp merges metadata.send into the row's metadata jsonb
// (preserving clientMessageId/attachment/catalog keys Node wrote).
// fence is an extra WHERE predicate (claim-conditional or
// owner-fenced, packet38-D); applied=false means 0 rows matched.
func writeSendStamp(ctx context.Context, tx pgx.Tx, tenantID, messageID string, stamp *domain.SendStamp, fence string, fenceArgs ...any) (bool, error) {
	raw, err := json.Marshal(stamp)
	if err != nil {
		return false, err
	}
	args := []any{tenantID, messageID, raw}
	args = append(args, fenceArgs...)
	tag, err := tx.Exec(ctx, `
		UPDATE "InboxMessage" m
		SET metadata = `+metadataBaseSQL+` || jsonb_build_object('send', $3::jsonb),
		    "updatedAt" = (now() AT TIME ZONE 'UTC')
		WHERE m.tenant_id = $1::uuid AND m.id = $2`+fence,
		args...)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// Packet54-D: the stored owner must be non-empty — an
// empty caller owner otherwise matches a seeded/corrupt
// claimOwner=” stamp and finalizes a row it never
// claimed (Node OWNER_FENCE parity).
const ownerFence = ` AND m.status = 'QUEUED'
		AND COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
		AND m.metadata -> 'send' ->> 'claimOwner' = $4`

// stampFence fences the stamp rewrite by owner only: fn may
// already have flipped status SENT/FAILED in this tx (the
// column UPDATE itself carried ownerFence), while the stored
// stamp still names the owner until this rewrite clears it.
const stampFence = ` AND COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
		AND m.metadata -> 'send' ->> 'claimOwner' = $4`

func (s *PostgresStore) ClaimSend(ctx context.Context, tenantID, messageID string, stamp ClaimStamp) (SendContext, ClaimOutcome, error) {
	// Packet54-D non-live claim stamp fence (Node parity):
	// an empty owner stamps a lease liveClaimSQL cannot
	// see — every parallel copy would also win and send.
	if stamp.Owner == "" {
		return SendContext{}, "", errEmptyClaimOwner
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return SendContext{}, "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	msg, rawMetadata, err := lockMessageTx(ctx, tx, tenantID, messageID)
	if errors.Is(err, ErrNotFound) {
		return SendContext{}, ClaimNotFound, nil
	}
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send lock: %w", err)
	}
	// Packet60-D soft-deleted fence (Node parity): a
	// revoked/deleted QUEUED row is terminal intent,
	// never claimed or re-sent.
	if msg.Status != domain.StatusQueued || msg.Direction != domain.DirectionOutbound ||
		msg.DeletedAt != nil {
		return SendContext{}, ClaimNotQueued, nil
	}
	// Packet49-D stamp-approval gate (Node parity): held
	// stamp or held caller job -> no claim stamp, no send.
	// Pre-fix a job stamped approved overwrote a pending
	// stamp here and reached a provider unapproved.
	stampApproval := ""
	if msg.Send != nil {
		stampApproval = msg.Send.ApprovalState
	}
	if approvalHeld(stampApproval, stamp.ApprovalState) {
		return SendContext{}, ClaimHeldApproval, nil
	}
	// Packet50-D exhausted-budget gate (Node parity): the
	// sweep is alert-only at attempts >= SendMaxAttempts;
	// a stray job must not claim a second budget. The 5th
	// send runs at attempts=4 (increment on release).
	if attemptsExhausted(msg.Attempts) { // Packet58-D: negative = exhausted
		return SendContext{}, ClaimExhausted, nil
	}
	now, err := dbNowTx(ctx, tx)
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send db clock: %w", err)
	}
	// Packet53-D same-owner live-lease fence (Node parity):
	// a live lease refuses every claim, same owner
	// included. The worker owner is process-wide, so a
	// duplicate job copy on this process (sweep force
	// re-enqueue racing the original, queue redelivery)
	// previously re-claimed its own lease and both copies
	// sent to the provider. Lease renewal is
	// RecordSendPart, never re-claim.
	// Packet57-D horizon (liveClaimSQL parity): a
	// claimUntil beyond StampTimeHorizon is malformed in
	// effect, not a live lease — reclaimable, healed by
	// the stamp below.
	if msg.Send != nil && msg.Send.ClaimOwner != "" &&
		stampTimeWithinHorizon(msg.Send.ClaimUntil, now) {
		return SendContext{}, ClaimAlreadyClaimed, nil
	}
	// Packet51-D deferred-backoff gate (Node parity): the
	// sweep does not relay a row before its nextAttemptAt
	// backoff expires (Packet46-D); an early/duplicate job
	// must not claim it either and burn an attempt early.
	// Malformed stamps decode as absent (Packet47/48-D), so
	// only a real future time defers. DB clock (now).
	// Packet57-D horizon (notDeferredSQL parity): a
	// nextAttemptAt beyond StampTimeHorizon is no D8
	// backoff — not a deferral.
	if msg.Send != nil &&
		stampTimeWithinHorizon(msg.Send.NextAttemptAt, now) {
		return SendContext{}, ClaimDeferred, nil
	}
	// Packet61-D malformed-channel fence (Node parity):
	// the conversation must exist in this tenant with a
	// canonical channel, read BEFORE the stamp write —
	// a non-canonical channel has no provider dispatch
	// (Node fell through to its TikTok send, Go failed
	// unsupported after claiming). Terminal: refuse
	// ClaimNotQueued, no stamp, no attempt burn.
	conv, err := scanConversation(tx.QueryRow(ctx, `
		SELECT `+conversationCols+` FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, msg.ConversationID))
	if errors.Is(err, pgx.ErrNoRows) {
		return SendContext{}, ClaimNotFound, nil
	}
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send conversation: %w", err)
	}
	if !validSendChannel(conv.Channel) ||
		// Packet62/63-D empty/whitespace-thread fence (Node parity):
		// no recipient — RecipientID '' burns attempts,
		// Node WEBSITE marks SENT to no visitor.
		!validExternalThreadID(conv.ExternalThreadID) ||
		// Packet65-D malformed-connectionId fence (Node
		// parity): no usable connection reference — the
		// post-claim lookup by a padded/empty id misses.
		!validConnectionID(conv.ConnectionID) ||
		// Packet64-D no-deliverable-content fence (Node
		// parity): zero parts — Plan fails after claim,
		// Node WEBSITE marks SENT empty.
		!deliverableSendContentRaw(msg.Body, rawMetadata) {
		return SendContext{}, ClaimNotQueued, nil
	}
	leaseUntil := leaseUntilDB(now, stamp.LeaseUntil)
	next := &domain.SendStamp{
		Version:        1,
		IdempotencyKey: domain.IdempotencyKeyFor(msg.ID),
		Actor:          stamp.Actor,
		ApprovalState:  stamp.ApprovalState,
		ClaimOwner:     stamp.Owner,
		ClaimUntil:     &leaseUntil,
		UpdatedAt:      &now,
	}
	if msg.Send != nil {
		next.Parts = msg.Send.Parts
		next.Extra = msg.Send.Extra
		if next.Actor.Kind == "" {
			next.Actor = msg.Send.Actor
		}
		if next.ApprovalState == "" {
			next.ApprovalState = msg.Send.ApprovalState
		}
	}
	// Node claim parity: actor falls back to the staff sender,
	// approval to approved — never stamp {"kind":""}/"".
	if next.Actor.Kind == "" {
		next.Actor = domain.SendActor{Kind: domain.ActorStaff, UserID: msg.SenderUserID}
	}
	if next.ApprovalState == "" {
		next.ApprovalState = domain.ApprovalApproved
	}
	// Packet53-D: NOT liveClaimSQL with no same-owner
	// exemption (Node conditional claim UPDATE verbatim).
	applied, err := writeSendStamp(ctx, tx, tenantID, messageID, next,
		` AND m.status = 'QUEUED' AND m.direction = 'OUTBOUND'
		 AND m."deletedAt" IS NULL
		 AND `+validSendConversationSQL+`
		 AND `+deliverableSendContentSQL+`
		 AND m.attempts >= 0 AND m.attempts < $4
		 AND `+approvalEligibleSQL+` AND `+notDeferredSQL+`
		 AND NOT `+liveClaimSQL,
		SendMaxAttempts)
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send stamp: %w", err)
	}
	if !applied {
		return SendContext{}, ClaimAlreadyClaimed, nil
	}
	msg.Send = next

	out := SendContext{Message: msg, Conversation: conv}
	if msg.ReplyToMessageID != nil {
		var quotedExternal *string
		err := tx.QueryRow(ctx, `
			SELECT "externalMessageId" FROM "InboxMessage"
			WHERE tenant_id = $1::uuid AND id = $2`,
			tenantID, *msg.ReplyToMessageID).Scan(&quotedExternal)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return SendContext{}, "", fmt.Errorf("claim send quoted id: %w", err)
		}
		if quotedExternal != nil {
			out.QuotedExternalID = *quotedExternal
		}
	}
	conn, err := scanConnection(tx.QueryRow(ctx, `
		SELECT `+connectionCols+` FROM "InboxChannelConnection"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, conv.ConnectionID))
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return SendContext{}, "", fmt.Errorf("claim send connection: %w", err)
	}
	if err == nil {
		out.Connection = conn
	}

	var lastInbound *time.Time
	if err := tx.QueryRow(ctx, `
		SELECT max("createdAt") FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND direction = 'INBOUND'`,
		tenantID, conv.ID).Scan(&lastInbound); err != nil {
		return SendContext{}, "", fmt.Errorf("claim send window anchor: %w", err)
	}
	out.LastInboundAt = lastInbound
	if lastInbound != nil {
		if err := tx.QueryRow(ctx, `
			SELECT count(*) FROM "InboxMessage"
			WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND id <> $3
			  AND direction = 'OUTBOUND' AND status IN ('SENT','DELIVERED','READ')
			  AND "createdAt" > $4`,
			tenantID, conv.ID, msg.ID, *lastInbound).Scan(&out.OutboundSinceInbound); err != nil {
			return SendContext{}, "", fmt.Errorf("claim send outbound count: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return SendContext{}, "", err
	}
	return out, ClaimWon, nil
}

// mutateOwnedSend locks the row, verifies QUEUED + claim owner, and
// applies fn to the stamp. Returns the message after fn's column
// updates (fn issues them) — shared by progress/finalize paths.
func (s *PostgresStore) mutateOwnedSend(ctx context.Context, tenantID, messageID, owner string,
	fn func(ctx context.Context, tx pgx.Tx, msg *domain.Message) error) (*domain.Message, bool, error) {
	// Packet54-D: empty owner never owns a row (it would
	// match a seeded/corrupt claimOwner='' stamp).
	if owner == "" {
		return nil, false, nil
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	msg, _, err := lockMessageTx(ctx, tx, tenantID, messageID)
	if errors.Is(err, ErrNotFound) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if msg.Status != domain.StatusQueued || msg.Send == nil || msg.Send.ClaimOwner != owner {
		return nil, false, nil
	}
	if err := fn(ctx, tx, msg); err != nil {
		return nil, false, err
	}
	applied, err := writeSendStamp(ctx, tx, tenantID, messageID, msg.Send, stampFence, owner)
	if err != nil {
		return nil, false, err
	}
	if !applied {
		return nil, false, nil
	}
	// Re-read the finalized row (status/external id/attempts) under
	// the same lock for the publish payload.
	final, _, err := lockMessageTx(ctx, tx, tenantID, messageID)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, err
	}
	return final, true, nil
}

func (s *PostgresStore) RecordSendPart(ctx context.Context, tenantID, messageID, owner string, partIndex int, externalID string, leaseUntil time.Time) error {
	_, applied, err := s.mutateOwnedSend(ctx, tenantID, messageID, owner,
		func(ctx context.Context, tx pgx.Tx, msg *domain.Message) error {
			found := false
			for i, p := range msg.Send.Parts {
				if p.Index == partIndex {
					msg.Send.Parts[i].ExternalID = externalID
					found = true
				}
			}
			if !found {
				msg.Send.Parts = append(msg.Send.Parts, domain.SendPartRecord{Index: partIndex, ExternalID: externalID})
			}
			// Node parity: progress also stamps the row's
			// externalMessageId (echo dedupe / quote target).
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage" m
				SET "externalMessageId" = COALESCE(NULLIF($3, ''), m."externalMessageId")
				WHERE m.tenant_id = $1::uuid AND m.id = $2`+ownerFence,
				tenantID, messageID, externalID, owner); err != nil {
				return err
			}
			now, err := dbNowTx(ctx, tx)
			if err != nil {
				return err
			}
			until := leaseUntilDB(now, leaseUntil)
			msg.Send.ClaimUntil = &until
			msg.Send.UpdatedAt = &now
			return nil
		})
	if err != nil {
		return err
	}
	if !applied {
		return errors.New("send claim lost")
	}
	return nil
}

func (s *PostgresStore) CompleteSend(ctx context.Context, tenantID, messageID, owner, externalID string) (*domain.Message, bool, error) {
	return s.mutateOwnedSend(ctx, tenantID, messageID, owner,
		func(ctx context.Context, tx pgx.Tx, msg *domain.Message) error {
			now, err := dbNowTx(ctx, tx)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage" m
				SET status = 'SENT',
				    "externalMessageId" = CASE WHEN $3 <> '' THEN $3 ELSE m."externalMessageId" END,
				    attempts = m.attempts + 1, "lastError" = NULL,
				    "updatedAt" = (now() AT TIME ZONE 'UTC')
				WHERE m.tenant_id = $1::uuid AND m.id = $2`+ownerFence,
				tenantID, messageID, externalID, owner); err != nil {
				return err
			}
			msg.Send.ClaimOwner = ""
			msg.Send.ClaimUntil = nil
			msg.Send.Outcome = "sent"
			msg.Send.Reason = ""
			msg.Send.NextAttemptAt = nil
			msg.Send.UpdatedAt = &now
			return nil
		})
}

func (s *PostgresStore) FailSend(ctx context.Context, tenantID, messageID, owner, reason string, countAttempt bool) (*domain.Message, bool, error) {
	return s.mutateOwnedSend(ctx, tenantID, messageID, owner,
		func(ctx context.Context, tx pgx.Tx, msg *domain.Message) error {
			now, err := dbNowTx(ctx, tx)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage" m
				SET status = 'FAILED', "lastError" = $3,
				    attempts = m.attempts + CASE WHEN $4 THEN 1 ELSE 0 END,
				    "updatedAt" = (now() AT TIME ZONE 'UTC')
				WHERE m.tenant_id = $1::uuid AND m.id = $2
				  AND m.status = 'QUEUED'
				  AND COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
				  AND m.metadata -> 'send' ->> 'claimOwner' = $5`,
				tenantID, messageID, reason, countAttempt, owner); err != nil {
				return err
			}
			msg.Send.ClaimOwner = ""
			msg.Send.ClaimUntil = nil
			msg.Send.Outcome = "failed"
			msg.Send.Reason = reason
			msg.Send.NextAttemptAt = nil
			msg.Send.UpdatedAt = &now
			return nil
		})
}

func (s *PostgresStore) ReleaseSendForRetry(ctx context.Context, tenantID, messageID, owner, reason string, nextAttemptAt time.Time) error {
	_, applied, err := s.mutateOwnedSend(ctx, tenantID, messageID, owner,
		func(ctx context.Context, tx pgx.Tx, msg *domain.Message) error {
			now, err := dbNowTx(ctx, tx)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage" m
				SET attempts = m.attempts + 1, "lastError" = $3,
				    "updatedAt" = (now() AT TIME ZONE 'UTC')
				WHERE m.tenant_id = $1::uuid AND m.id = $2`+ownerFence,
				tenantID, messageID, reason, owner); err != nil {
				return err
			}
			msg.Send.ClaimOwner = ""
			msg.Send.ClaimUntil = nil
			msg.Send.Reason = reason
			msg.Send.NextAttemptAt = &nextAttemptAt
			msg.Send.UpdatedAt = &now
			return nil
		})
	if err != nil {
		return err
	}
	if !applied {
		return errors.New("send claim lost")
	}
	return nil
}

// RefreshConnectionToken runs SELECT ... FOR UPDATE on the connection
// row is the single-flight. The refresh HTTP call runs while the
// row lock is held (caller bounds it with the provider timeout);
// waiters re-check expiry after acquiring the lock and skip their
// own refresh. Write-back is in the same transaction, so a crash
// cannot leave a half-rotated pair.
func (s *PostgresStore) RefreshConnectionToken(ctx context.Context, tenantID, connectionID string, refreshBefore time.Time, refresh TokenRefreshFunc) (*Connection, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	conn, err := scanConnection(tx.QueryRow(ctx, `
		SELECT `+connectionCols+` FROM "InboxChannelConnection"
		WHERE tenant_id = $1::uuid AND id = $2
		FOR UPDATE`, tenantID, connectionID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("lock connection for token refresh: %w", err)
	}
	if conn.TokenExpiresAt != nil && !conn.TokenExpiresAt.Before(refreshBefore) {
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return conn, nil // another worker already refreshed
	}
	accessEnc, refreshEnc, expiresAt, err := refresh(ctx, conn)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE "InboxChannelConnection"
		SET "accessTokenEnc" = $3,
		    "refreshTokenEnc" = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE "refreshTokenEnc" END,
		    "tokenExpiresAt" = $5, "updatedAt" = $6
		WHERE tenant_id = $1::uuid AND id = $2`,
		tenantID, connectionID, accessEnc, refreshEnc, expiresAt, nowMS()); err != nil {
		return nil, fmt.Errorf("write refreshed token: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	conn.AccessTokenEnc = &accessEnc
	if refreshEnc != nil {
		conn.RefreshTokenEnc = refreshEnc
	}
	conn.TokenExpiresAt = expiresAt
	return conn, nil
}

var _ SendStore = (*PostgresStore)(nil)
