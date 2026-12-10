package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Postgres reaction / edit / customer-read paths — Node parity with
// ingestReaction, ingestMessageEdit, ingestReadWatermark and
// ingestDeliveryWatermark (inbox-channels.service.ts). Reaction rows
// live in InboxMessageReaction (schema slice); unique per
// (tenant_id, messageId, actorKey).

// attachReactionsPG batch-loads reaction rows for a page of messages
// (one query, Node attachReactions). Order is creation order.
func attachReactionsPG(ctx context.Context, tx pgx.Tx, tenantID string, msgs []*domain.Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids := make([]string, len(msgs))
	byID := make(map[string]*domain.Message, len(msgs))
	for i, m := range msgs {
		ids[i] = m.ID
		m.Reactions = nil
		byID[m.ID] = m
	}
	rows, err := tx.Query(ctx, `
		SELECT "messageId", emoji, "actorType", "actorKey", "actorUserId"
		FROM "InboxMessageReaction"
		WHERE tenant_id = $1::uuid AND "messageId" = ANY($2)
		ORDER BY "createdAt" ASC, id ASC`, tenantID, ids)
	if err != nil {
		return fmt.Errorf("load reactions: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var messageID string
		var r domain.Reaction
		if err := rows.Scan(&messageID, &r.Emoji, &r.ActorType, &r.ActorKey, &r.ActorUserID); err != nil {
			return fmt.Errorf("scan reaction: %w", err)
		}
		if m := byID[messageID]; m != nil {
			m.Reactions = append(m.Reactions, r)
		}
	}
	return rows.Err()
}

func (s *PostgresStore) RecordReaction(ctx context.Context, in ReactionParams) (*domain.Message, bool, error) {
	if err := requireTenant(in.TenantID); err != nil {
		return nil, false, err
	}
	if in.TargetExternalID == "" {
		return nil, false, nil
	}
	tx, err := s.beginTenantTx(ctx, in.TenantID)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var messageID string
	err = tx.QueryRow(ctx, `
		SELECT id FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND "externalMessageId" = $2`,
		in.TenantID, in.TargetExternalID).Scan(&messageID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil // unknown target: ack, never fabricate
	}
	if err != nil {
		return nil, false, fmt.Errorf("reaction target lookup: %w", err)
	}
	actorKey := in.ActorKey
	if actorKey == "" {
		actorKey = in.ExternalThreadID
	}
	now := nowMS()
	if in.Emoji == "" {
		if _, err := tx.Exec(ctx, `
			DELETE FROM "InboxMessageReaction"
			WHERE tenant_id = $1::uuid AND "messageId" = $2
				AND "actorType" = 'CUSTOMER' AND "actorKey" = $3`,
			in.TenantID, messageID, actorKey); err != nil {
			return nil, false, fmt.Errorf("delete reaction: %w", err)
		}
	} else {
		if _, err := tx.Exec(ctx, `
			INSERT INTO "InboxMessageReaction" (
				tenant_id, id, "messageId", "actorType", "actorKey",
				"actorUserId", emoji, "createdAt", "updatedAt")
			VALUES ($1::uuid, $2, $3, 'CUSTOMER', $4, NULL, $5, $6, $6)
			ON CONFLICT (tenant_id, "messageId", "actorKey") DO UPDATE SET
				emoji = EXCLUDED.emoji,
				"actorType" = EXCLUDED."actorType",
				"actorUserId" = EXCLUDED."actorUserId",
				"updatedAt" = EXCLUDED."updatedAt"`,
			in.TenantID, uuid.NewString(), messageID, actorKey, in.Emoji, now); err != nil {
			return nil, false, fmt.Errorf("upsert reaction: %w", err)
		}
	}
	msg, err := scanMessage(tx.QueryRow(ctx, `
		SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
		WHERE m.tenant_id = $1::uuid AND m.id = $2`, in.TenantID, messageID))
	if err != nil {
		return nil, false, err
	}
	if err := attachReactionsPG(ctx, tx, in.TenantID, []*domain.Message{msg}); err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, err
	}
	return msg, true, nil
}

func (s *PostgresStore) ApplyMessageEdit(ctx context.Context, tenantID, externalMessageID string, body *string, deleted bool) (*domain.Message, bool, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, false, err
	}
	if externalMessageID == "" {
		return nil, false, nil
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	now := nowMS()
	// Only INBOUND (customer) messages: a provider edit/delete event
	// must never mutate a staff message. Body nil on edit stamps
	// editedAt only (WhatsApp edit notifications may carry no text).
	var msg *domain.Message
	if deleted {
		msg, err = scanMessage(tx.QueryRow(ctx, `
			WITH upd AS (
				UPDATE "InboxMessage" SET
					body = '', "deletedAt" = $3, "updatedAt" = $3,
					metadata = COALESCE(metadata, '{}'::jsonb) || '{"deleted":true}'::jsonb
				WHERE tenant_id = $1::uuid AND "externalMessageId" = $2
					AND direction = 'INBOUND'
				RETURNING *
			)
			SELECT `+messageCols+` FROM upd m`+messageJoins,
			tenantID, externalMessageID, now))
	} else {
		msg, err = scanMessage(tx.QueryRow(ctx, `
			WITH upd AS (
				UPDATE "InboxMessage" SET
					body = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE body END,
					"editedAt" = $3, "updatedAt" = $3,
					metadata = COALESCE(metadata, '{}'::jsonb) || '{"edited":true}'::jsonb
				WHERE tenant_id = $1::uuid AND "externalMessageId" = $2
					AND direction = 'INBOUND'
				RETURNING *
			)
			SELECT `+messageCols+` FROM upd m`+messageJoins,
			tenantID, externalMessageID, now, body))
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("apply message edit: %w", err)
	}
	if err := attachReactionsPG(ctx, tx, tenantID, []*domain.Message{msg}); err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, err
	}
	return msg, true, nil
}

func (s *PostgresStore) MarkCustomerReadThrough(ctx context.Context, in ReadWatermarkParams) (ReadWatermarkResult, error) {
	if err := requireTenant(in.TenantID); err != nil {
		return ReadWatermarkResult{}, err
	}
	tx, err := s.beginTenantTx(ctx, in.TenantID)
	if err != nil {
		return ReadWatermarkResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var conversationID string
	var current *time.Time
	err = tx.QueryRow(ctx, `
		SELECT id, "customerReadThroughAt" FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND "connectionId" = $2 AND "externalThreadId" = $3`,
		in.TenantID, in.ConnectionID, in.ExternalThreadID).Scan(&conversationID, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReadWatermarkResult{}, nil
	}
	if err != nil {
		return ReadWatermarkResult{}, fmt.Errorf("read watermark conversation: %w", err)
	}

	var through time.Time
	if in.Watermark != nil {
		through = in.Watermark.UTC()
	} else if in.SeenExternalID != "" {
		var seenAt time.Time
		err := tx.QueryRow(ctx, `
			SELECT "createdAt" FROM "InboxMessage"
			WHERE tenant_id = $1::uuid AND "externalMessageId" = $2`,
			in.TenantID, in.SeenExternalID).Scan(&seenAt)
		if err == nil {
			through = seenAt.UTC()
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return ReadWatermarkResult{}, fmt.Errorf("seen message lookup: %w", err)
		}
	}
	if through.IsZero() {
		through = nowMS()
	}

	if in.DeliveryOnly {
		if _, err := tx.Exec(ctx, `
			UPDATE "InboxMessage" SET status = 'DELIVERED', "updatedAt" = $4
			WHERE tenant_id = $1::uuid AND "conversationId" = $2
				AND direction = 'OUTBOUND' AND status = 'SENT'
				AND "createdAt" <= $3`,
			in.TenantID, conversationID, through, nowMS()); err != nil {
			return ReadWatermarkResult{}, fmt.Errorf("delivery watermark: %w", err)
		}
	} else {
		if _, err := tx.Exec(ctx, `
			UPDATE "InboxMessage" SET status = 'READ', "updatedAt" = $4
			WHERE tenant_id = $1::uuid AND "conversationId" = $2
				AND direction = 'OUTBOUND' AND status IN ('SENT', 'DELIVERED')
				AND "createdAt" <= $3`,
			in.TenantID, conversationID, through, nowMS()); err != nil {
			return ReadWatermarkResult{}, fmt.Errorf("read watermark statuses: %w", err)
		}
		if current != nil && current.After(through) {
			through = current.UTC()
		} else if _, err := tx.Exec(ctx, `
			UPDATE "InboxConversation"
			SET "customerReadThroughAt" = $3, "updatedAt" = $4
			WHERE tenant_id = $1::uuid AND id = $2`,
			in.TenantID, conversationID, through, nowMS()); err != nil {
			return ReadWatermarkResult{}, fmt.Errorf("stamp customerReadThroughAt: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return ReadWatermarkResult{}, err
	}
	return ReadWatermarkResult{ConversationID: conversationID, ReadThrough: through, Applied: true}, nil
}
