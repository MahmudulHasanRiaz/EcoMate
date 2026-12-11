package store

// Courier webhook intake persistence (go-api front door; see
// internal/courier and COURIER.md). Same pool, same tenant-GUC
// transaction discipline as inbox ingest: tenant id validated as a
// UUID before any query, set_config('app.tenant_id', ..., true) as
// the first statement, explicit tenant_id predicates on top of
// FORCE RLS + the guard trigger.
//
// Tables are Prisma-owned (apps/backend/prisma/schema.prisma):
// "CourierCredentials", "CourierCredentialSet", "Dispatch",
// "WebhookAttempt", and "CourierWebhookEvent" (design §3.4 — the
// backend slice creates it; column names below are the contract).
// The dedupe authority is UNIQUE(tenant_id, courier, "dedupeKey")
// on CourierWebhookEvent: only the sender's Idempotency-Key
// dedupes, keyless deliveries (NULL dedupeKey) never conflict.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/jackc/pgx/v5"
)

// LoadSecrets reads the verification secrets for one courier under
// the tenant GUC. Steadfast additionally loads every credential
// set's encrypted webhook secret plus the booking dispatch's set id
// (preferred candidate). Pathao/RedX/Carrybee read the legacy row
// only, exactly like Node today.
func (s *PostgresStore) LoadSecrets(ctx context.Context, tenantID string, name courier.Name, consignmentID string) (courier.Secrets, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return courier.Secrets{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var secrets courier.Secrets
	err = tx.QueryRow(ctx, `
		SELECT "webhookSecret", "pathaoIntegrationSecret"
		FROM "CourierCredentials"
		WHERE tenant_id = $1::uuid AND courier = $2`,
		tenantID, string(name),
	).Scan(&secrets.LegacyWebhookSecret, &secrets.PathaoIntegrationSecret)
	switch {
	case err == nil:
	case errors.Is(err, pgx.ErrNoRows):
		// No legacy row: unconfigured (or Steadfast sets only).
	default:
		return courier.Secrets{}, fmt.Errorf("load courier credentials: %w", err)
	}

	if name == courier.Steadfast {
		rows, err := tx.Query(ctx, `
			SELECT id, "webhookSecretEnc"
			FROM "CourierCredentialSet"
			WHERE tenant_id = $1::uuid AND courier = 'steadfast'
			ORDER BY "isDefault" DESC, "createdAt" ASC, id ASC`,
			tenantID)
		if err != nil {
			return courier.Secrets{}, fmt.Errorf("load steadfast credential sets: %w", err)
		}
		for rows.Next() {
			var set courier.SetSecret
			if err := rows.Scan(&set.ID, &set.WebhookSecretEnc); err != nil {
				rows.Close()
				return courier.Secrets{}, fmt.Errorf("scan steadfast credential set: %w", err)
			}
			secrets.Sets = append(secrets.Sets, set)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return courier.Secrets{}, fmt.Errorf("load steadfast credential sets: %w", err)
		}

		if consignmentID != "" {
			// Node findSetForConsignment: dispatch lookup by
			// consignment id (no courier filter — candidate order
			// only, every set is still tried, so this cannot change
			// the auth outcome). Deterministic order added.
			var preferred *string
			err = tx.QueryRow(ctx, `
				SELECT "credentialSetId"
				FROM "Dispatch"
				WHERE tenant_id = $1::uuid AND "consignmentId" = $2
				ORDER BY "createdAt" ASC, id ASC
				LIMIT 1`,
				tenantID, consignmentID,
			).Scan(&preferred)
			switch {
			case err == nil:
				secrets.PreferredSetID = preferred
			case errors.Is(err, pgx.ErrNoRows):
			default:
				return courier.Secrets{}, fmt.Errorf("load preferred steadfast set: %w", err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return courier.Secrets{}, fmt.Errorf("commit load courier secrets: %w", err)
	}
	return secrets, nil
}

// InsertEvent atomically inserts the open WebhookAttempt row and
// the PENDING CourierWebhookEvent. On a dedupe-key conflict the
// attempt row is completed as a duplicate (SUCCESS, isDuplicate)
// in the same transaction and no second event exists — the ack
// that follows is therefore durable-before-ack in both outcomes.
// Concurrent duplicates block on the unique index until the first
// transaction commits, then take the duplicate path.
func (s *PostgresStore) InsertEvent(ctx context.Context, ev courier.Event, attempt courier.Attempt) (bool, error) {
	return retryTx(ctx, func() (bool, error) {
		return s.insertCourierEventOnce(ctx, ev, attempt)
	})
}

func (s *PostgresStore) insertCourierEventOnce(ctx context.Context, ev courier.Event, attempt courier.Attempt) (bool, error) {
	tx, err := s.beginTenantTx(ctx, ev.TenantID)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := insertCourierAttempt(ctx, tx, attempt); err != nil {
		return false, err
	}

	receivedAt := ev.ReceivedAt
	if receivedAt.IsZero() {
		receivedAt = time.Now()
	}
	var eventID string
	err = tx.QueryRow(ctx, `
		INSERT INTO "CourierWebhookEvent" (
			tenant_id, id, courier, status, "dedupeKey", "rawBody", payload,
			"authResult", "credentialSetId", "correlationId", "sourceIp",
			"consignmentId", invoice, "notificationType", "attemptId",
			attempts, "nextAttemptAt", "receivedAt")
		VALUES ($1::uuid, $2, $3, 'PENDING', $4, $5, $6::jsonb,
			$7, $8, $9, $10, $11, $12, $13, $14, 0, $15, $15)
		ON CONFLICT (tenant_id, courier, "dedupeKey") DO NOTHING
		RETURNING id`,
		ev.TenantID, ev.ID, string(ev.Courier), ev.DedupeKey,
		string(ev.RawBody), ev.RawBody,
		ev.AuthResult, ev.CredentialSetID, ev.CorrelationID,
		nilIfEmpty(ev.SourceIP), nilIfEmpty(ev.ConsignmentID),
		nilIfEmpty(ev.Invoice), nilIfEmpty(ev.NotificationType),
		ev.AttemptID, receivedAt.UTC().Truncate(time.Millisecond),
	).Scan(&eventID)
	if errors.Is(err, pgx.ErrNoRows) {
		// Duplicate Idempotency-Key: complete this delivery's
		// attempt row as a duplicate (Node logAttempt parity) and
		// commit — no second event, no reprocess.
		status := ev.Courier.SuccessStatus()
		if _, err := tx.Exec(ctx, `
			UPDATE "WebhookAttempt" SET
				outcome = 'SUCCESS'::"WebhookAttemptOutcome",
				"isDuplicate" = true,
				message = 'Duplicate Idempotency-Key — replay ignored, original processing kept',
				"responseStatus" = $3,
				"completedAt" = $4,
				"durationMs" = $5
			WHERE tenant_id = $1::uuid AND id = $2`,
			ev.TenantID, attempt.ID, status,
			time.Now().UTC().Truncate(time.Millisecond), attempt.DurationMs,
		); err != nil {
			return false, fmt.Errorf("complete duplicate courier attempt: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return false, fmt.Errorf("commit duplicate courier webhook: %w", err)
		}
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("insert courier webhook event: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("commit courier webhook event: %w", err)
	}
	return false, nil
}

// RecordAttempt inserts one completed attempt row (auth failure,
// rate limit, invalid payload). Diagnostics only — callers log and
// still answer the courier if this fails, like Node's safe*Attempt.
func (s *PostgresStore) RecordAttempt(ctx context.Context, attempt courier.Attempt) error {
	tx, err := s.beginTenantTx(ctx, attempt.TenantID)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := insertCourierAttempt(ctx, tx, attempt); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit courier attempt: %w", err)
	}
	return nil
}

// insertCourierAttempt writes one WebhookAttempt row inside tx.
// The idempotency key is always NULL here: it lives on the event
// row, so the event insert is the single atomic dedupe claim and
// the attempt table's own unique key is never double-claimed.
func insertCourierAttempt(ctx context.Context, tx pgx.Tx, a courier.Attempt) error {
	receivedAt := a.ReceivedAt
	if receivedAt.IsZero() {
		receivedAt = time.Now()
	}
	var completedAt *time.Time
	if a.CompletedAt != nil {
		t := a.CompletedAt.UTC().Truncate(time.Millisecond)
		completedAt = &t
	}
	outcome := a.Outcome
	if outcome == "" {
		outcome = courier.OutcomeUnknownError
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO "WebhookAttempt" (
			tenant_id, id, courier, "receivedAt", "completedAt", "durationMs",
			method, path, "responseStatus", outcome, "failureStage",
			"correlationId", "sourceIp", "authResult", "notificationType",
			"consignmentId", invoice, message, "isDuplicate", "idempotencyKey")
		VALUES ($1::uuid, $2, $3, $4, $5, $6, 'POST', $7, $8,
			$9::"WebhookAttemptOutcome", $10::"WebhookAttemptStage",
			$11, $12, $13, $14, $15, $16, $17, $18, NULL)`,
		a.TenantID, a.ID, string(a.Courier),
		receivedAt.UTC().Truncate(time.Millisecond), completedAt, a.DurationMs,
		a.Path, a.ResponseStatus, outcome, nilIfEmpty(a.FailureStage),
		nilIfEmpty(a.CorrelationID), nilIfEmpty(a.SourceIP),
		nilIfEmpty(a.AuthResult), nilIfEmpty(a.NotificationType),
		nilIfEmpty(a.ConsignmentID), nilIfEmpty(a.Invoice),
		nilIfEmpty(a.Message), a.IsDuplicate,
	)
	if err != nil {
		return fmt.Errorf("insert courier webhook attempt: %w", err)
	}
	return nil
}

func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

var _ courier.Store = (*PostgresStore)(nil)
