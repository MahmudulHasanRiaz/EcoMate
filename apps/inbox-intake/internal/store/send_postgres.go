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

// writeSendStamp merges metadata.send into the row's metadata jsonb
// (preserving clientMessageId/attachment/catalog keys Node wrote).
func writeSendStamp(ctx context.Context, tx pgx.Tx, tenantID, messageID string, stamp *domain.SendStamp) error {
	raw, err := json.Marshal(stamp)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE "InboxMessage"
		SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('send', $3::jsonb),
		    "updatedAt" = $4
		WHERE tenant_id = $1::uuid AND id = $2`,
		tenantID, messageID, raw, nowMS())
	return err
}

func (s *PostgresStore) ClaimSend(ctx context.Context, tenantID, messageID string, stamp ClaimStamp) (SendContext, ClaimOutcome, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return SendContext{}, "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	msg, _, err := lockMessageTx(ctx, tx, tenantID, messageID)
	if errors.Is(err, ErrNotFound) {
		return SendContext{}, ClaimNotFound, nil
	}
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send lock: %w", err)
	}
	if msg.Status != domain.StatusQueued || msg.Direction != domain.DirectionOutbound {
		return SendContext{}, ClaimNotQueued, nil
	}
	now := nowMS()
	if msg.Send != nil && msg.Send.ClaimOwner != "" && msg.Send.ClaimOwner != stamp.Owner &&
		msg.Send.ClaimUntil != nil && msg.Send.ClaimUntil.After(now) {
		return SendContext{}, ClaimAlreadyClaimed, nil
	}
	next := &domain.SendStamp{
		Version:        1,
		IdempotencyKey: domain.IdempotencyKeyFor(msg.ID),
		Actor:          stamp.Actor,
		ApprovalState:  stamp.ApprovalState,
		ClaimOwner:     stamp.Owner,
		ClaimUntil:     &stamp.LeaseUntil,
		UpdatedAt:      &now,
	}
	if msg.Send != nil {
		next.Parts = msg.Send.Parts
		if next.Actor.Kind == "" {
			next.Actor = msg.Send.Actor
		}
		if next.ApprovalState == "" {
			next.ApprovalState = msg.Send.ApprovalState
		}
	}
	if err := writeSendStamp(ctx, tx, tenantID, messageID, next); err != nil {
		return SendContext{}, "", fmt.Errorf("claim send stamp: %w", err)
	}
	msg.Send = next

	conv, err := scanConversation(tx.QueryRow(ctx, `
		SELECT `+conversationCols+` FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, msg.ConversationID))
	if errors.Is(err, pgx.ErrNoRows) {
		return SendContext{}, ClaimNotFound, nil
	}
	if err != nil {
		return SendContext{}, "", fmt.Errorf("claim send conversation: %w", err)
	}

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
	if err := writeSendStamp(ctx, tx, tenantID, messageID, msg.Send); err != nil {
		return nil, false, err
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
		func(_ context.Context, _ pgx.Tx, msg *domain.Message) error {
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
			msg.Send.ClaimUntil = &leaseUntil
			now := nowMS()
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
			now := nowMS()
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage"
				SET status = 'SENT',
				    "externalMessageId" = CASE WHEN $3 <> '' THEN $3 ELSE "externalMessageId" END,
				    attempts = attempts + 1, "lastError" = NULL, "updatedAt" = $4
				WHERE tenant_id = $1::uuid AND id = $2 AND status = 'QUEUED'`,
				tenantID, messageID, externalID, now); err != nil {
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
			now := nowMS()
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage"
				SET status = 'FAILED', "lastError" = $3,
				    attempts = attempts + CASE WHEN $4 THEN 1 ELSE 0 END,
				    "updatedAt" = $5
				WHERE tenant_id = $1::uuid AND id = $2 AND status = 'QUEUED'`,
				tenantID, messageID, reason, countAttempt, now); err != nil {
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
			now := nowMS()
			if _, err := tx.Exec(ctx, `
				UPDATE "InboxMessage"
				SET attempts = attempts + 1, "lastError" = $3, "updatedAt" = $4
				WHERE tenant_id = $1::uuid AND id = $2 AND status = 'QUEUED'`,
				tenantID, messageID, reason, now); err != nil {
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
