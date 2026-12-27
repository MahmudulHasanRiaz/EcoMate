package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PostgresStore is the durable Store: pgx v5 + pgxpool against the
// Prisma-owned inbox tables ("InboxConversation", "InboxMessage",
// "InboxWebhookEvent", "User" for UserProfile display names). No
// schema fork — column names/types are read from
// apps/backend/prisma/schema.prisma (camelCase columns, tenant_id
// uuid, id text, TIMESTAMP(3), metadata/payload jsonb).
//
// Tenant isolation (plan §2.4, highest-risk invariant):
//   - Connects ONLY via TENANT_DATABASE_URL as ecomate_app
//     (NOSUPERUSER, NOBYPASSRLS). OpenPostgres verifies the login
//     role cannot bypass RLS and refuses to start otherwise — an
//     owner/superuser DSN would silently defeat FORCE RLS.
//   - Every transaction's first statement is
//     SELECT set_config('app.tenant_id', $1, true) (SET LOCAL
//     semantics). No pool-level SET, no acquire hooks: those leak
//     across pooled connections.
//   - Tenant id is validated as a UUID before any query; missing or
//     invalid fails closed with no query issued.
//   - Explicit tenant_id predicates on every statement as defence
//     in depth on top of the RLS policy + guard trigger.
type PostgresStore struct {
	pool *pgxpool.Pool
	log  *slog.Logger
}

// OpenPostgres connects the pool and verifies the role is
// RLS-bound. maxConns <= 0 uses the default (16: bounded webhook
// concurrency is 12, plus realtime reads).
func OpenPostgres(ctx context.Context, dsn string, maxConns int, log *slog.Logger) (*PostgresStore, error) {
	if log == nil {
		log = slog.Default()
	}
	if strings.TrimSpace(dsn) == "" {
		return nil, errors.New("TENANT_DATABASE_URL is not configured")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse TENANT_DATABASE_URL: %w", err)
	}
	if maxConns <= 0 {
		maxConns = 16
	}
	cfg.MaxConns = int32(maxConns)
	cfg.MinConns = 0
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.HealthCheckPeriod = 30 * time.Second
	if cfg.ConnConfig.RuntimeParams == nil {
		cfg.ConnConfig.RuntimeParams = map[string]string{}
	}
	cfg.ConnConfig.RuntimeParams["application_name"] = "inbox-intake"
	// Ingest/status transactions are short; a statement running
	// longer than this is stuck, and failing it (5xx -> provider
	// retry) beats holding a pool connection hostage.
	cfg.ConnConfig.RuntimeParams["statement_timeout"] = "15000"

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("connect tenant database: %w", err)
	}
	s := &PostgresStore{pool: pool, log: log}
	if err := s.verifyRole(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return s, nil
}

// verifyRole refuses a superuser/BYPASSRLS login (owner DSN trap).
func (s *PostgresStore) verifyRole(ctx context.Context) error {
	var user string
	var super, bypass bool
	err := s.pool.QueryRow(ctx, `
		SELECT current_user, rolsuper, rolbypassrls
		FROM pg_roles WHERE rolname = current_user`).Scan(&user, &super, &bypass)
	if err != nil {
		return fmt.Errorf("verify tenant database role: %w", err)
	}
	if super || bypass {
		return fmt.Errorf("tenant database role %q can bypass row-level security (superuser=%v bypassrls=%v); TENANT_DATABASE_URL must use the NOBYPASSRLS ecomate_app role", user, super, bypass)
	}
	if user != "ecomate_app" {
		s.log.Warn("tenant database role is not ecomate_app (RLS-bound, continuing)", "role", user)
	} else {
		s.log.Info("tenant database connected", "role", user)
	}
	return nil
}

func (s *PostgresStore) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }
func (s *PostgresStore) Close() error {
	s.pool.Close()
	return nil
}

// beginTenantTx validates the tenant and opens a transaction whose
// first statement binds app.tenant_id for the transaction only.
func (s *PostgresStore) beginTenantTx(ctx context.Context, tenantID string) (pgx.Tx, error) {
	if err := requireTenant(tenantID); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(tenantID); err != nil {
		return nil, fmt.Errorf("%w: tenant id is not a uuid", ErrTenantRequired)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

// retryTx retries a whole transaction on deadlock/serialization
// failures (40P01/40001) — safe because every operation here is
// idempotent by unique key or rank guard.
func retryTx[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		var out T
		out, err = fn()
		if err == nil {
			return out, nil
		}
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || (pgErr.Code != "40P01" && pgErr.Code != "40001") {
			return zero, err
		}
		select {
		case <-ctx.Done():
			return zero, ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 25 * time.Millisecond):
		}
	}
	return zero, err
}

// ---------------------------------------------------------------------------
// Column lists + scanning
// ---------------------------------------------------------------------------

const conversationCols = `tenant_id::text, id, "connectionId", channel, "externalThreadId",
	"customerId", "customerName", "customerPhone", status, "assignedToUserId",
	"unreadCount", "lastMessageAt", "lastMessagePreview", "firstResponseAt",
	"resolvedAt", "createdAt", "updatedAt", "customerReadThroughAt", "staffReadThroughAt"`

// messageCols selects a message (alias m) plus the two display-name
// sources Node's attachSenderNames joins: the conversation's
// customerName and the staff author's UserProfile name.
const messageCols = `m.tenant_id::text, m.id, m."conversationId", m.direction, m.body,
	m."senderUserId", m."replyToMessageId", m."quotedBody", m."quotedDirection",
	m."quotedSenderLabel", m."externalMessageId", m.status, m.attempts, m."lastError",
	m.metadata, m."mediaStatus", m."mediaExpiredAt", m."createdAt", m."updatedAt",
	m."editedAt", m."deletedAt",
	c."customerName", u."firstName", u."lastName"`

const messageJoins = `
	LEFT JOIN "InboxConversation" c
		ON c.tenant_id = m.tenant_id AND c.id = m."conversationId"
	LEFT JOIN "User" u
		ON u.tenant_id = m.tenant_id AND u.id = m."senderUserId"`

type rowScanner interface{ Scan(dest ...any) error }

func scanConversation(row rowScanner) (*domain.Conversation, error) {
	var c domain.Conversation
	err := row.Scan(
		&c.TenantID, &c.ID, &c.ConnectionID, &c.Channel, &c.ExternalThreadID,
		&c.CustomerID, &c.CustomerName, &c.CustomerPhone, &c.Status, &c.AssignedToUserID,
		&c.UnreadCount, &c.LastMessageAt, &c.LastMessagePreview, &c.FirstResponseAt,
		&c.ResolvedAt, &c.CreatedAt, &c.UpdatedAt,
		&c.CustomerReadThroughAt, &c.StaffReadThroughAt,
	)
	if err != nil {
		return nil, err
	}
	c.CreatedAt = c.CreatedAt.UTC()
	c.UpdatedAt = c.UpdatedAt.UTC()
	return &c, nil
}

func scanMessage(row rowScanner) (*domain.Message, error) {
	var m domain.Message
	var metadata []byte
	var customerName, firstName, lastName *string
	err := row.Scan(
		&m.TenantID, &m.ID, &m.ConversationID, &m.Direction, &m.Body,
		&m.SenderUserID, &m.ReplyToMessageID, &m.QuotedBody, &m.QuotedDirection,
		&m.QuotedSenderLabel, &m.ExternalMessageID, &m.Status, &m.Attempts, &m.LastError,
		&metadata, &m.MediaStatus, &m.MediaExpiredAt, &m.CreatedAt, &m.UpdatedAt,
		&m.EditedAt, &m.DeletedAt,
		&customerName, &firstName, &lastName,
	)
	if err != nil {
		return nil, err
	}
	m.CreatedAt = m.CreatedAt.UTC()
	if m.UpdatedAt != nil {
		u := m.UpdatedAt.UTC()
		m.UpdatedAt = &u
	}
	if err := applyMetadata(&m, metadata); err != nil {
		return nil, fmt.Errorf("decode message metadata: %w", err)
	}
	applySenderName(&m, customerName, firstName, lastName)
	return &m, nil
}

// applySenderName mirrors Node's attachSenderNames (see
// MemoryStore.namedLocked for the role-column note).
func applySenderName(m *domain.Message, customerName, firstName, lastName *string) {
	if m.Direction == domain.DirectionInbound {
		name := "Customer"
		if customerName != nil && *customerName != "" {
			name = *customerName
		}
		role := "customer"
		m.SenderName = &name
		m.SenderRole = &role
		return
	}
	name := "Staff"
	if firstName != nil || lastName != nil {
		joined := strings.TrimSpace(strVal(firstName) + " " + strVal(lastName))
		if joined != "" {
			name = joined
		}
	}
	m.SenderName = &name
	m.SenderRole = nil
}

func strVal(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// ---------------------------------------------------------------------------
// Transactional ingest
// ---------------------------------------------------------------------------

func (s *PostgresStore) IngestInbound(ctx context.Context, in IngestParams) (IngestResult, error) {
	return retryTx(ctx, func() (IngestResult, error) {
		return s.ingestOnce(ctx, in)
	})
}

func (s *PostgresStore) ingestOnce(ctx context.Context, in IngestParams) (IngestResult, error) {
	tx, err := s.beginTenantTx(ctx, in.TenantID)
	if err != nil {
		return IngestResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	now := nowMS()
	payload, err := json.Marshal(map[string]string{"externalMessageId": in.ExternalMessageID})
	if err != nil {
		return IngestResult{}, err
	}

	// 1. Ledger. ON CONFLICT DO NOTHING waits for a concurrent
	//    identical ingest to commit/roll back, then reports no row.
	var ledgerID string
	err = tx.QueryRow(ctx, `
		INSERT INTO "InboxWebhookEvent" (tenant_id, id, provider, "eventId", payload, "processedAt", "createdAt")
		VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6, $6)
		ON CONFLICT (tenant_id, provider, "eventId") DO NOTHING
		RETURNING id`,
		in.TenantID, uuid.NewString(), in.Channel, in.ProviderEventID, payload, now,
	).Scan(&ledgerID)
	ledgerInserted := true
	if errors.Is(err, pgx.ErrNoRows) {
		ledgerInserted = false
	} else if err != nil {
		return IngestResult{}, fmt.Errorf("insert webhook ledger: %w", err)
	}

	// 2. Message already stored? Then this delivery is a duplicate
	//    and nothing from this transaction may persist (rollback).
	//    The one exception is healing Node's crash window: ledger
	//    row present (payload naming this message) but no message —
	//    fall through and store it now.
	var existingID string
	err = tx.QueryRow(ctx, `
		SELECT id FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND "externalMessageId" = $2`,
		in.TenantID, in.ExternalMessageID,
	).Scan(&existingID)
	switch {
	case err == nil:
		return IngestResult{Duplicate: true}, nil // deferred rollback
	case errors.Is(err, pgx.ErrNoRows):
		// not stored yet
	default:
		return IngestResult{}, fmt.Errorf("check existing message: %w", err)
	}
	if !ledgerInserted {
		var payloadExt *string
		err = tx.QueryRow(ctx, `
			SELECT payload->>'externalMessageId' FROM "InboxWebhookEvent"
			WHERE tenant_id = $1::uuid AND provider = $2 AND "eventId" = $3`,
			in.TenantID, in.Channel, in.ProviderEventID,
		).Scan(&payloadExt)
		if err != nil {
			return IngestResult{}, fmt.Errorf("read webhook ledger: %w", err)
		}
		if payloadExt == nil || *payloadExt != in.ExternalMessageID {
			return IngestResult{Duplicate: true}, nil
		}
		s.log.Warn("healing ledger row without message (Node crash window)",
			"tenantId", in.TenantID, "provider", in.Channel, "eventId", in.ProviderEventID)
	}

	// 2b. The connection must belong to this tenant. The binding
	//     layer already guarantees the pair, but a mismatched pair
	//     must never write a conversation under the wrong tenant
	//     (the FK alone would allow it — FK checks ignore RLS).
	var connID string
	err = tx.QueryRow(ctx, `
		SELECT id FROM "InboxChannelConnection"
		WHERE tenant_id = $1::uuid AND id = $2`,
		in.TenantID, in.ConnectionID).Scan(&connID)
	if errors.Is(err, pgx.ErrNoRows) {
		return IngestResult{}, fmt.Errorf("inbox connection %q not found for tenant", in.ConnectionID)
	}
	if err != nil {
		return IngestResult{}, fmt.Errorf("verify inbox connection: %w", err)
	}

	// 3. Conversation upsert — Node ingestInbound semantics exactly:
	//    create unread=1; conflict reopen + unread increment;
	//    customer name/phone only when supplied.
	preview := domain.RichPreview(in.Body, in.Attachment, nil)
	if preview == "" {
		preview = domain.Preview(in.Body)
	}
	direction := in.Direction
	if direction == "" {
		direction = domain.DirectionInbound
	}
	isEcho := direction == domain.DirectionOutbound
	conv, err := scanConversation(tx.QueryRow(ctx, `
		INSERT INTO "InboxConversation" (
			tenant_id, id, "connectionId", channel, "externalThreadId",
			"customerName", "customerPhone", status, "unreadCount",
			"lastMessageAt", "lastMessagePreview", "createdAt", "updatedAt")
		VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, 'OPEN', CASE WHEN $10 THEN 0 ELSE 1 END, $8, $9, $8, $8)
		ON CONFLICT (tenant_id, "connectionId", "externalThreadId") DO UPDATE SET
			status = CASE WHEN $10 THEN "InboxConversation".status ELSE 'OPEN' END,
			"resolvedAt" = CASE WHEN $10 THEN "InboxConversation"."resolvedAt" ELSE NULL END,
			"unreadCount" = "InboxConversation"."unreadCount" + CASE WHEN $10 THEN 0 ELSE 1 END,
			"lastMessageAt" = EXCLUDED."lastMessageAt",
			"lastMessagePreview" = EXCLUDED."lastMessagePreview",
			"customerName" = CASE WHEN EXCLUDED."customerName" IS NOT NULL
				THEN EXCLUDED."customerName" ELSE "InboxConversation"."customerName" END,
			"customerPhone" = CASE WHEN EXCLUDED."customerPhone" IS NOT NULL
				THEN EXCLUDED."customerPhone" ELSE "InboxConversation"."customerPhone" END,
			"updatedAt" = EXCLUDED."updatedAt"
		RETURNING `+conversationCols,
		in.TenantID, uuid.NewString(), in.ConnectionID, in.Channel, in.ExternalThreadID,
		normalizePtr(in.CustomerName), normalizePtr(in.CustomerPhone), now, preview, isEcho,
	))
	if err != nil {
		return IngestResult{}, fmt.Errorf("upsert conversation: %w", err)
	}

	// 3b. Quote resolve by provider id in this conversation (Node
	// ingestInbound): snapshot copied; unknown target keeps only
	// metadata.quoteExternalMessageId.
	var replyToID, quotedBody, quotedDirection, quotedLabel *string
	if in.ReplyToExternalID != "" {
		var targetID, targetBody, targetDirection string
		err := tx.QueryRow(ctx, `
			SELECT id, body, direction FROM "InboxMessage"
			WHERE tenant_id = $1::uuid AND "conversationId" = $2
				AND "externalMessageId" = $3`,
			in.TenantID, conv.ID, in.ReplyToExternalID).Scan(&targetID, &targetBody, &targetDirection)
		switch {
		case err == nil:
			replyToID = &targetID
			qb := targetBody
			if r := []rune(qb); len(r) > 2000 {
				qb = string(r[:2000])
			}
			quotedBody = &qb
			quotedDirection = &targetDirection
			label := "Store"
			if targetDirection == domain.DirectionInbound {
				label = "Customer"
				if conv.CustomerName != nil && *conv.CustomerName != "" {
					label = *conv.CustomerName
				}
			}
			quotedLabel = &label
		case errors.Is(err, pgx.ErrNoRows):
		default:
			return IngestResult{}, fmt.Errorf("resolve quote: %w", err)
		}
	}
	metadata, err := metadataJSON(&domain.Message{
		Attachment: in.Attachment, ExtraMetadata: in.ExtraMetadata,
	})
	if err != nil {
		return IngestResult{}, fmt.Errorf("pack ingest metadata: %w", err)
	}
	msgStatus := domain.StatusReceived
	if isEcho {
		msgStatus = domain.StatusSent
	}

	// 4. Message. A concurrent ingest of the same externalMessageId
	//    under a different provider event id loses here; rolling
	//    back also undoes its ledger row and unread increment.
	msg, err := scanMessage(tx.QueryRow(ctx, `
		INSERT INTO "InboxMessage" (
			tenant_id, id, "conversationId", direction, body,
			"replyToMessageId", "quotedBody", "quotedDirection", "quotedSenderLabel",
			"externalMessageId", status, attempts, metadata, "mediaStatus",
			"createdAt", "updatedAt")
		VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12::jsonb, 'ACTIVE', $13, $13)
		ON CONFLICT (tenant_id, "externalMessageId") DO NOTHING
		RETURNING tenant_id::text, id, "conversationId", direction, body,
			"senderUserId", "replyToMessageId", "quotedBody", "quotedDirection",
			"quotedSenderLabel", "externalMessageId", status, attempts, "lastError",
			metadata, "mediaStatus", "mediaExpiredAt", "createdAt", "updatedAt",
			"editedAt", "deletedAt",
			$14::text, NULL::text, NULL::text`,
		in.TenantID, uuid.NewString(), conv.ID, direction, in.Body,
		replyToID, quotedBody, quotedDirection, quotedLabel,
		in.ExternalMessageID, msgStatus, metadata, now,
		conv.CustomerName,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return IngestResult{Duplicate: true}, nil // deferred rollback
	}
	if err != nil {
		return IngestResult{}, fmt.Errorf("insert message: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return IngestResult{}, fmt.Errorf("commit ingest: %w", err)
	}
	return IngestResult{Conversation: conv, Message: msg}, nil
}

// ---------------------------------------------------------------------------
// Sends (message + conversation effects, one transaction)
// ---------------------------------------------------------------------------

type createResult struct {
	msg     *domain.Message
	created bool
}

func (s *PostgresStore) CreateMessage(ctx context.Context, m *domain.Message) (*domain.Message, bool, error) {
	out, err := retryTx(ctx, func() (createResult, error) {
		return s.createOnce(ctx, m)
	})
	return out.msg, out.created, err
}

func (s *PostgresStore) createOnce(ctx context.Context, m *domain.Message) (createResult, error) {
	tx, err := s.beginTenantTx(ctx, m.TenantID)
	if err != nil {
		return createResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Serialize idempotent resends of the same clientMessageId so
	// two concurrent sends cannot both insert (Node has no unique
	// index here and can double-store; this lock is the fix).
	if m.ClientMessageID != nil && *m.ClientMessageID != "" {
		key := m.TenantID + "|" + m.ConversationID + "|" + *m.ClientMessageID
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, key); err != nil {
			return createResult{}, err
		}
		existing, err := scanMessage(tx.QueryRow(ctx, `
			SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
			WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
				AND m.metadata->>'clientMessageId' = $3
			ORDER BY m."createdAt", m.id LIMIT 1`,
			m.TenantID, m.ConversationID, *m.ClientMessageID))
		switch {
		case err == nil:
			return createResult{msg: existing, created: false}, nil
		case errors.Is(err, pgx.ErrNoRows):
		default:
			return createResult{}, fmt.Errorf("check clientMessageId: %w", err)
		}
	}

	// Lock the conversation row: serializes firstResponseAt /
	// auto-assign / unread effects against concurrent sends and
	// ingests, and proves the conversation is this tenant's.
	conv, err := scanConversation(tx.QueryRow(ctx, `
		SELECT `+conversationCols+` FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE`,
		m.TenantID, m.ConversationID))
	if errors.Is(err, pgx.ErrNoRows) {
		return createResult{}, ErrNotFound
	}
	if err != nil {
		return createResult{}, fmt.Errorf("lock conversation: %w", err)
	}

	cp := *m
	if cp.ID == "" {
		cp.ID = uuid.NewString()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = nowMS()
	} else {
		cp.CreatedAt = cp.CreatedAt.UTC().Truncate(time.Millisecond)
	}
	if cp.MediaStatus == "" {
		cp.MediaStatus = "ACTIVE"
	}
	if cp.Status == "" {
		cp.Status = domain.StatusRecorded
	}
	metadata, err := metadataJSON(&cp)
	if err != nil {
		return createResult{}, fmt.Errorf("pack message metadata: %w", err)
	}

	msg, err := scanMessage(tx.QueryRow(ctx, `
		INSERT INTO "InboxMessage" (
			tenant_id, id, "conversationId", direction, body, "senderUserId",
			"replyToMessageId", "quotedBody", "quotedDirection", "quotedSenderLabel",
			"externalMessageId", status, attempts, "lastError", metadata,
			"mediaStatus", "createdAt", "updatedAt")
		VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
			$15::jsonb, $16, $17, $17)
		ON CONFLICT (tenant_id, "externalMessageId") DO NOTHING
		RETURNING tenant_id::text, id, "conversationId", direction, body,
			"senderUserId", "replyToMessageId", "quotedBody", "quotedDirection",
			"quotedSenderLabel", "externalMessageId", status, attempts, "lastError",
			metadata, "mediaStatus", "mediaExpiredAt", "createdAt", "updatedAt",
			"editedAt", "deletedAt",
			$18::text, NULL::text, NULL::text`,
		cp.TenantID, cp.ID, cp.ConversationID, cp.Direction, cp.Body, cp.SenderUserID,
		cp.ReplyToMessageID, cp.QuotedBody, cp.QuotedDirection, cp.QuotedSenderLabel,
		cp.ExternalMessageID, cp.Status, cp.Attempts, cp.LastError, metadata,
		cp.MediaStatus, cp.CreatedAt, conv.CustomerName,
	))
	if errors.Is(err, pgx.ErrNoRows) {
		return createResult{}, domain.ErrDuplicate
	}
	if err != nil {
		return createResult{}, fmt.Errorf("insert message: %w", err)
	}

	// Conversation side effects (Node parity — see Store doc).
	preview := domain.RichPreview(cp.Body, cp.Attachment, cp.Catalog)
	switch cp.Direction {
	case domain.DirectionInbound:
		_, err = tx.Exec(ctx, `
			UPDATE "InboxConversation" SET status = 'OPEN',
				"unreadCount" = "unreadCount" + 1,
				"lastMessageAt" = $3, "lastMessagePreview" = $4, "updatedAt" = $3
			WHERE tenant_id = $1::uuid AND id = $2`,
			cp.TenantID, cp.ConversationID, cp.CreatedAt, preview)
	case domain.DirectionOutbound:
		_, err = tx.Exec(ctx, `
			UPDATE "InboxConversation" SET
				"lastMessageAt" = $3, "lastMessagePreview" = $4,
				"firstResponseAt" = COALESCE("firstResponseAt", $3),
				"assignedToUserId" = COALESCE("assignedToUserId", $5),
				"updatedAt" = $3
			WHERE tenant_id = $1::uuid AND id = $2`,
			cp.TenantID, cp.ConversationID, cp.CreatedAt, preview, normalizePtr(cp.SenderUserID))
	case domain.DirectionInternalNote:
		// Notes touch nothing.
	}
	if err != nil {
		return createResult{}, fmt.Errorf("update conversation effects: %w", err)
	}

	// Staff display name for the wire payload, same transaction.
	if cp.Direction != domain.DirectionInbound && cp.SenderUserID != nil {
		var first, last *string
		err = tx.QueryRow(ctx, `
			SELECT "firstName", "lastName" FROM "User"
			WHERE tenant_id = $1::uuid AND id = $2`,
			cp.TenantID, *cp.SenderUserID).Scan(&first, &last)
		switch {
		case err == nil:
			applySenderName(msg, conv.CustomerName, first, last)
		case errors.Is(err, pgx.ErrNoRows):
			// fallback "Staff" already applied by scanMessage
		default:
			return createResult{}, fmt.Errorf("resolve staff name: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return createResult{}, fmt.Errorf("commit create message: %w", err)
	}
	return createResult{msg: msg, created: true}, nil
}

// ---------------------------------------------------------------------------
// Status / read / resume / lookups
// ---------------------------------------------------------------------------

// rankSQL is Node's monotonic status rank as a SQL CASE over expr.
func rankSQL(expr string) string {
	return fmt.Sprintf(`CASE %s
		WHEN 'SENT' THEN 1 WHEN 'DELIVERED' THEN 2
		WHEN 'READ' THEN 3 WHEN 'FAILED' THEN 4 ELSE 0 END`, expr)
}

type statusResult struct {
	msg     *domain.Message
	applied bool
}

func (s *PostgresStore) UpdateMessageStatus(ctx context.Context, tenantID, externalMessageID, status string, lastError *string) (*domain.Message, bool, error) {
	if _, ok := domain.StatusRank[status]; !ok {
		return nil, false, fmt.Errorf("unknown message status %q", status)
	}
	out, err := retryTx(ctx, func() (statusResult, error) {
		tx, err := s.beginTenantTx(ctx, tenantID)
		if err != nil {
			return statusResult{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		msg, err := scanMessage(tx.QueryRow(ctx, `
			WITH upd AS (
				UPDATE "InboxMessage" SET status = $3,
					"lastError" = CASE WHEN $4::text IS NOT NULL AND $4 <> ''
						THEN $4 ELSE "lastError" END,
					"updatedAt" = $5
				WHERE tenant_id = $1::uuid AND "externalMessageId" = $2
					AND (`+rankSQL("$3")+` >= `+rankSQL("status")+` OR status = 'FAILED')
				RETURNING *
			)
			SELECT `+messageCols+` FROM upd m`+messageJoins,
			tenantID, externalMessageID, status, lastError, nowMS()))
		if errors.Is(err, pgx.ErrNoRows) {
			return statusResult{applied: false}, nil // unknown or stale
		}
		if err != nil {
			return statusResult{}, fmt.Errorf("update message status: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return statusResult{}, err
		}
		return statusResult{msg: msg, applied: true}, nil
	})
	return out.msg, out.applied, err
}

func (s *PostgresStore) GetConversation(ctx context.Context, tenantID, conversationID string) (*domain.Conversation, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	conv, err := scanConversation(tx.QueryRow(ctx, `
		SELECT `+conversationCols+` FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, conversationID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return conv, err
}

func (s *PostgresStore) GetMessage(ctx context.Context, tenantID, conversationID, messageID string) (*domain.Message, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	msg, err := scanMessage(tx.QueryRow(ctx, `
		SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
		WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2 AND m.id = $3`,
		tenantID, conversationID, messageID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return msg, err
}

func (s *PostgresStore) FindByClientMessageID(ctx context.Context, tenantID, conversationID, clientMessageID string) (*domain.Message, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	msg, err := scanMessage(tx.QueryRow(ctx, `
		SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
		WHERE m.tenant_id = $1::uuid AND m."conversationId" = $2
			AND m.metadata->>'clientMessageId' = $3
		ORDER BY m."createdAt", m.id LIMIT 1`,
		tenantID, conversationID, clientMessageID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return msg, err
}

func (s *PostgresStore) MarkOutboundRead(ctx context.Context, tenantID, conversationID string) (*domain.Message, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Node visitorMarkRead 404s when the conversation does not
	// exist, but succeeds (readThrough undefined) when it exists
	// with no outbound message yet.
	var channel string
	err = tx.QueryRow(ctx, `
		SELECT channel FROM "InboxConversation"
		WHERE tenant_id = $1::uuid AND id = $2`,
		tenantID, conversationID).Scan(&channel)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var latestID string
	err = tx.QueryRow(ctx, `
		SELECT id FROM "InboxMessage"
		WHERE tenant_id = $1::uuid AND "conversationId" = $2 AND direction = 'OUTBOUND'
		ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
		tenantID, conversationID).Scan(&latestID)
	if errors.Is(err, pgx.ErrNoRows) {
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE "InboxMessage" SET status = 'READ', "updatedAt" = $3
		WHERE tenant_id = $1::uuid AND "conversationId" = $2
			AND direction = 'OUTBOUND' AND status IN ('SENT', 'DELIVERED')`,
		tenantID, conversationID, nowMS()); err != nil {
		return nil, fmt.Errorf("mark outbound read: %w", err)
	}
	// Visitor read stamps customerReadThroughAt at the latest
	// outbound message (Node visitorMarkRead), monotonic.
	if _, err := tx.Exec(ctx, `
		UPDATE "InboxConversation"
		SET "customerReadThroughAt" = GREATEST(
			COALESCE("customerReadThroughAt", '-infinity'::timestamptz),
			(SELECT "createdAt" FROM "InboxMessage" WHERE tenant_id = $1::uuid AND id = $2)),
			"updatedAt" = $3
		WHERE tenant_id = $1::uuid AND id = $4`,
		tenantID, latestID, nowMS(), conversationID); err != nil {
		return nil, fmt.Errorf("stamp customer read-through: %w", err)
	}
	msg, err := scanMessage(tx.QueryRow(ctx, `
		SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
		WHERE m.tenant_id = $1::uuid AND m.id = $2`, tenantID, latestID))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return msg, nil
}

func (s *PostgresStore) MessagesAfter(ctx context.Context, tenantID, conversationID, cursor string, publicOnly bool, limit int) ([]*domain.Message, string, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 200 {
		limit = 200
	}
	cursorAt, cursorID, err := parseCursor(cursor)
	if err != nil {
		return nil, "", err
	}
	if conversationID == "" && publicOnly {
		// Tenant-wide resume is an admin scope; a public (visitor)
		// resume without its conversation must return nothing.
		if err := requireTenant(tenantID); err != nil {
			return nil, "", err
		}
		return nil, "", nil
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	args := []any{tenantID}
	where := []string{`m.tenant_id = $1::uuid`}
	if conversationID != "" {
		args = append(args, conversationID)
		where = append(where, fmt.Sprintf(`m."conversationId" = $%d`, len(args)))
	}
	if publicOnly {
		where = append(where, `m.direction IN ('INBOUND', 'OUTBOUND')`)
	}
	if cursor != "" {
		args = append(args, cursorAt, cursorID)
		where = append(where, fmt.Sprintf(`(m."createdAt", m.id) > ($%d, $%d)`, len(args)-1, len(args)))
	}
	args = append(args, limit+1)
	rows, err := tx.Query(ctx, `
		SELECT `+messageCols+` FROM "InboxMessage" m`+messageJoins+`
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY m."createdAt" ASC, m.id ASC
		LIMIT $`+fmt.Sprint(len(args)), args...)
	if err != nil {
		return nil, "", fmt.Errorf("messages after cursor: %w", err)
	}
	var out []*domain.Message
	for rows.Next() {
		msg, err := scanMessage(rows)
		if err != nil {
			rows.Close()
			return nil, "", err
		}
		out = append(out, msg)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	var nextCursor string
	if len(out) > limit {
		nextCursor = formatCursor(out[limit-1])
		out = out[:limit]
	}
	s.stampAttachments(ctx, tx, tenantID, out)
	if err := attachReactionsPG(ctx, tx, tenantID, out); err != nil {
		return nil, "", err
	}
	return out, nextCursor, nil
}

// stampAttachments mirrors Node's stampAttachmentStatus: an
// attachment whose Media row is gone stamps "expired". Best-effort
// exactly like Node — a lookup failure logs and leaves attachments
// as-is, never hides the thread.
func (s *PostgresStore) stampAttachments(ctx context.Context, tx pgx.Tx, tenantID string, msgs []*domain.Message) {
	seen := map[string]bool{}
	var ids []string
	for _, m := range msgs {
		if m.Attachment == nil || m.Attachment.MediaID == nil || *m.Attachment.MediaID == "" {
			continue
		}
		if m.Attachment.Status != nil && *m.Attachment.Status == "blocked" {
			continue
		}
		if id := *m.Attachment.MediaID; !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return
	}
	rows, err := tx.Query(ctx, `
		SELECT id FROM "Media"
		WHERE tenant_id = $1::uuid AND id = ANY($2)`, tenantID, ids)
	if err != nil {
		s.log.Warn("attachment availability lookup failed", "tenantId", tenantID, "error", err)
		return
	}
	existing := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			s.log.Warn("attachment availability lookup failed", "tenantId", tenantID, "error", err)
			return
		}
		existing[id] = true
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		s.log.Warn("attachment availability lookup failed", "tenantId", tenantID, "error", err)
		return
	}
	for _, m := range msgs {
		m.Attachment = domain.StampAttachmentStatus(m.Attachment, existing)
	}
}

func (s *PostgresStore) StaffName(ctx context.Context, tenantID, userID string) (string, error) {
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var first, last *string
	err = tx.QueryRow(ctx, `
		SELECT "firstName", "lastName" FROM "User"
		WHERE tenant_id = $1::uuid AND id = $2`, tenantID, userID).Scan(&first, &last)
	if errors.Is(err, pgx.ErrNoRows) {
		return "Staff", nil
	}
	if err != nil {
		return "", err
	}
	if name := strings.TrimSpace(strVal(first) + " " + strVal(last)); name != "" {
		return name, nil
	}
	return "Staff", nil
}

var _ Store = (*PostgresStore)(nil)
var _ Store = (*MemoryStore)(nil)
